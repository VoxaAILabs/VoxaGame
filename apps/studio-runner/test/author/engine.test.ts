import { describe, expect, it, vi } from "vitest";
import { SourceManifestSchema, StudioRevisionSchema } from "@pressmake/cloud-contract";
import { failureFixtures, studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { sha256Hex } from "@pressmake/protocol/node";
import * as protocol from "@pressmake/protocol";
import { encodePngRgba } from "@pressmake/core";
import { digest, mediaAdapter, runAuthor, runAuthorLease } from "../../src/author/index.js";
import { deployment, harness, patch, pin, play, secret, stream, write } from "./support.js";

describe("one author loop", () => {
  it.runIf("boundGameplayContrast" in protocol)("keeps the prior rule separate from creator intent and pauses for clarification", async () => {
    const h = harness();
    const quote = "Buy only once";
    const current = "Make the purchase limit more flexible";
    const bytes = Buffer.from(JSON.stringify({schemaVersion: 1, gameTitle: "Shop", engineId: "phaser-2d",
      creatorRequest: quote, coreFantasy: "Run a shop", coreLoop: "Buy once", keyChoices: ["Buy"], lockedRules: [],
      visualDirection: {palette: [], camera: "fixed", readabilityHierarchy: ["coins"], uiSafeZones: "edges"},
      audioDirection: {mood: "quiet"}, gameplayRule: {kind: "contrast", quote, path: "repeat",
        expected: "Denied", metric: {name: "denied", equals: true}}}));
    const hash = sha256Hex(bytes);
    h.blobs.set(hash, bytes);
    h.lease.source.files.push({path: "design-constraints.json", digest: hash, usage: "config", bytes: bytes.length});
    h.lease.sourceManifestDigest = digest(h.lease.source);
    h.lease.priorEdits = [current];
    h.lease.edit = {commandId: h.lease.job.commandId, prompt: "Check this version"};
    h.lease.deviceChecks = [{purpose: "play", profile: "desktop_pointer", result: "passed", reason: null}];
    h.lease.ruleChecks = [{profile: "desktop_pointer", result: "mismatch", phase: "contrast"}];
    h.commands.push({name: "request_decision", question: "Remove the limit or raise it?"});
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_decision");
    expect(h.requests).toHaveLength(1);
    const prompt = JSON.parse(JSON.parse(h.requests[0]!.body).messages.at(-1).content);
    expect(prompt.recent[0].result.previousDeclaration).toEqual({quote, expected: "Denied"});
    expect(prompt.context).toContain(current);
    expect(prompt.context).not.toContain(quote);
    expect(h.commits.some(c => c.change || c.seal)).toBe(false);
  });

  it("keeps current-version device failures in the observation layer through a lease reclaim", async () => {
    const h = harness();
    h.lease.edit = {commandId: h.lease.job.commandId, prompt: "Keep the blue sky"};
    h.lease.deviceChecks = [{purpose: "play", profile: "touch_portrait", result: "failed", reason: "NO_INPUT_DELTA"}];
    h.lease.ruleChecks = [{profile: "desktop_pointer", result: "mismatch", phase: "contrast"}];
    h.commands.push(write, play);
    h.state.crashAfter = "reply";
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
    delete h.lease.deviceChecks;
    delete h.lease.ruleChecks;
    await runAuthorLease(h.launcher, h.runtime(), h.reclaim());
    expect(h.requests).toHaveLength(2);
    for (const {body} of h.requests) {
      expect(body).toContain("NO_INPUT_DELTA");
      expect(body).toContain("contrast");
      expect(body).toContain("Keep the blue sky");
    }
  });

  it("resumes v1 checkpoints without adding defaults before hash verification", async () => {
    const h = harness();
    h.commands.push(write, play);
    h.state.crashAfter = "building";
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
    const resume = h.reclaim();
    const cp = resume.checkpoint!;
    for (const key of ["repairCycles", "repairTextTurns", "lastDiagnosticHash", "failedManifest"]) {
      expect(cp).not.toHaveProperty(key);
    }
    expect(digest(cp)).toEqual(resume.job.checkpointDigest);
    expect((await runAuthorLease(h.launcher, h.runtime(), resume)).stage).toBe("waiting_playtest");
    expect(h.requests).toHaveLength(2);
  });

  for (const start of studioStarts) it("seals a private " + start.kind + " revision and waits for the client", async () => {
    const h = harness(start);
    h.commands.push(patch, write, play);
    h.state.take = true;
    await runAuthor(h.launcher, h.runtime());
    const saved = h.commits.find(c => c.seal)!;
    const revision = StudioRevisionSchema.parse(saved.seal);
    const source = SourceManifestSchema.parse(saved.checkpoint.manifest);
    expect(revision).toMatchObject({ parentRevision: 1, revision: 2, sourceManifestDigest: digest(source),
      briefDigest: digest(start.prompt), constraintsDigest: digest(start.constraints) });
    expect(h.commits.find(c => c.change?.preview)?.change?.preview).toEqual(patch);
    expect(h.previews).toEqual([patch]);
    expect(source.files.every(f => sha256Hex(h.blobs.get(f.digest)!) === f.digest)).toBe(true);
    expect(h.lease.source.files[0]!.digest).not.toBe(source.files[0]!.digest);
    expect(h.state.launches).toBe(1);
    expect(h.commits.at(-1)).toMatchObject({ status: "waiting", checkpoint: { phase: { stage: "waiting_playtest" } } });
    expect(h.requests).toHaveLength(3);
    expect(new Set(h.requests.map(r => r.operationId)).size).toBe(3);
    expect(h.commits.filter(c => c.settle).map(c => c.settle!.usage)).toEqual([57, 57, 57]);
    for (const req of h.requests) {
      expect(req.body).toContain("viewportMode");
      expect(req.body).toContain("inputCapabilities");
      expect(req.body).toContain("SET_MUTED");
      expect(req.body).toContain("REQUEST_REPLAY");
    }
    expect(JSON.stringify([h.requests, h.commits])).not.toContain(secret);
    const result = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "review" }));
    expect(result).toEqual({ stage: "done", decision: "private", bestRevisionId: null });
  });

  it("never counts the raw starter and retains the complete brief across decisions and restarts", async () => {
    const prompt = "Full brief " + "a".repeat(80_000) + " Keep the blue fox.";
    const h = harness({ ...studioStarts[1], prompt, constraints: ["Keep the title."] });
    h.commands.push(play, { name: "request_decision", question: "Change the speed?" }, patch, play);
    expect(await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).toMatchObject({ stage: "waiting_decision" });
    expect(h.state.launches).toBe(0);
    const next = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "decision", answer: "Make it faster" }));
    expect(next.stage).toBe("waiting_playtest");
    expect(h.requests.at(-1)!.body).toContain("Make it faster");
    for (const request of h.requests) {
      expect(request.body).toContain(prompt);
      expect(request.body).toContain("Keep the title.");
    }
    expect(h.commits.filter(c => c.seal)).toHaveLength(1);
  });

  it("restores the paid reply after a crash, fences an old owner and cannot seal twice", async () => {
    const h = harness();
    h.commands.push(write, play);
    h.state.crashAfter = "reply";
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
    const stale = h.snapshot();
    const restored = h.reclaim();
    await expect(runAuthorLease(h.launcher, h.runtime(), stale)).rejects.toThrow("STALE_LEASE");
    h.state.crashAfter = "building";
    await expect(runAuthorLease(h.launcher, h.runtime(), restored)).rejects.toThrow("SIMULATED_CRASH");
    expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim())).stage).toBe("waiting_playtest");
    expect(h.requests).toHaveLength(2);
    expect(h.commits.filter(c => c.seal)).toHaveLength(1);
    expect(h.commits.filter(c => c.change)).toHaveLength(1);
  });

  it("rejects stale and cancelled leases before paid work and fences a late response", async () => {
    const h = harness();
    h.lease.job.cancelledAt = h.lease.job.claimableAt;
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("CANCELLED");
    h.lease.job.cancelledAt = null;
    h.lease.job.leaseExpiresAt = h.lease.job.claimableAt;
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("STALE_LEASE");
    expect(h.commits).toHaveLength(0);
    h.lease.job.leaseExpiresAt = "2026-12-21T00:00:00.000Z";
    const runtime = h.runtime(async () => { h.reclaim(); return stream("deepseek", write); });
    await expect(runAuthorLease(h.launcher, runtime, h.snapshot())).rejects.toThrow("STALE_LEASE");
    expect(h.commits.map(c => c.checkpoint.phase.stage)).toEqual(["submitted"]);
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("pending_reconciliation");
  });

  it("rejects unlicensed forks, conflicting parents and changed checkpoint bytes", async () => {
    const h = harness(studioStarts[2]);
    if (h.lease.origin.kind !== "remix") throw Error();
    h.lease.origin.authorized = false;
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("REMIX_REVOKED");
    h.lease.origin.authorized = true;
    h.lease.project.currentRevision = null;
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("REVISION_CONFLICT");
    h.lease.project.currentRevision = 1;
    h.commands.push({ name: "request_decision", question: "Speed?" });
    await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
    h.lease.checkpoint!.history.push({ tool: "forged", result: "skip" });
    await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim())).rejects.toThrow("OPERATION_CONFLICT");
  });

  it("reconciles a lost response before a same-operation retry, including on auto route", async () => {
    const h = harness({ ...studioStarts[0], modelChoice: { mode: "auto", allowedProviders: ["deepseek", "gemini"], effort: "high" } });
    const other = vi.fn<typeof fetch>();
    h.adapters.push(deployment(other, "gemini"));
    const unknown = vi.fn(async () => stream("deepseek", write, true));
    const phase = await runAuthorLease(h.launcher, h.runtime(unknown), h.snapshot());
    if (phase.stage !== "pending_reconciliation") throw Error("Missing reconciliation");
    const { operationId, requestDigest } = phase.submission.operation.route;
    expect((await runAuthorLease(h.launcher, h.runtime(unknown), h.reclaim())).stage).toBe("pending_reconciliation");
    expect(unknown).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    const resume = { kind: "reconciled", operationId, requestDigest, result: "not_executed" } as const;
    await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim({ ...resume, operationId: "wrong" })))
      .rejects.toThrow("OPERATION_CONFLICT");
    h.commands.push({ name: "request_decision", question: "Choose?" });
    await runAuthorLease(h.launcher, h.runtime(), h.reclaim(resume));
    expect(h.requests.map(r => r.operationId)).toEqual([operationId]);
    expect(h.commits.filter(c => c.settle)).toHaveLength(failureFixtures.doubleCharge.expectedSettlements);
    expect(other).not.toHaveBeenCalled();
  });

  it("recovers a reconciled paid result without resubmission", async () => {
    const h = harness();
    const phase = await runAuthorLease(h.launcher, h.runtime(async () => { throw Error(secret); }), h.snapshot());
    if (phase.stage !== "pending_reconciliation") throw Error();
    const { operationId, requestDigest } = phase.submission.operation.route;
    const next = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "reconciled", operationId, requestDigest,
      result: { tool: { name: "request_decision", question: "Continue?" }, usage: 57 } }));
    expect(next.stage).toBe("waiting_decision");
    expect(h.requests).toHaveLength(0);
    expect(JSON.stringify(h.commits)).not.toContain(secret);
  });

  it("hands off media once, checks a scoped CAS result, then seals the combined source", async () => {
    const h = harness();
    const enqueue = vi.fn(async () => ({ externalJobId: "media1" }));
    h.adapters.push(mediaAdapter({ provider: "gemini", model: "image-1", kinds: ["image"],
      contextTokens: 8192, estimate: () => 1, billingUnit: "images" }, { enqueue }));
    h.commands.push({ name: "request_media", parentRevision: 1, path: "assets/hero.png",
      media: { kind: "image", prompt: "A running fox" } }, write, play);
    const waiting = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
    if (waiting.stage !== "waiting_media") throw Error("Missing media");
    expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim())).stage).toBe("waiting_media");
    const bytes = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).fill(175) });
    h.blobs.set(sha256Hex(bytes), bytes);
    const result = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({
      kind: "media", externalJobId: "media1", operationId: waiting.operation.route.operationId,
      digest: sha256Hex(bytes), bytes: bytes.length, usage: 1,
    }));
    expect(result.stage).toBe("waiting_playtest");
    expect(h.lease.checkpoint!.manifest.files.find(f => f.path === "assets/hero.png")?.digest).toBe(sha256Hex(bytes));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("honors a creator's media exclusion in a resumed answer before reserving an image", async () => {
    const h = harness();
    const enqueue = vi.fn(async () => ({ externalJobId: "media1" }));
    h.adapters.push(mediaAdapter({ provider: "gemini", model: "image-1", kinds: ["image"],
      contextTokens: 8192, estimate: () => 1, billingUnit: "images" }, { enqueue }));
    h.commands.push({ name: "request_decision", question: "Generate a portrait?" },
      { name: "request_media", parentRevision: 1, path: "assets/hero.png", media: { kind: "image", prompt: "A fox" } });
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_decision");
    await expect(runAuthorLease(h.launcher, h.runtime(),
      h.reclaim({kind: "decision", answer: "No AI images. Use local shapes."}))).rejects.toThrow("ROUTE_UNAVAILABLE");
    expect(enqueue).not.toHaveBeenCalled();
    expect(h.commits.flatMap(c => c.reserve ? [c.reserve.request.billingUnit] : [])).toEqual(["tokens", "tokens"]);
    const next = JSON.parse(JSON.parse(h.requests.at(-1)!.body).messages[1].content);
    expect(next.availableMedia).not.toContain("image");
  });

  it("does not infer auto routing when a model is omitted or pinned to an unavailable tier", async () => {
    for (const start of [studioStarts[0], { ...studioStarts[0], modelChoice: { ...pin, effort: "xhigh" } }]) {
      const h = harness(start);
      h.lease.policy.text.choice = { mode: "auto", allowedProviders: ["deepseek"], effort: "high" };
      await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("ROUTE_UNAVAILABLE");
      expect(h.commits).toHaveLength(0);
    }
  });
});

it("binds the injected policy and actual prompt into each reservation exactly once", async () => {
  const run = async (system: string) => {
    const h = harness();
    h.commands.push(write, play);
    const composeContext = vi.fn(() => ({system, context: {skill: "motion"}, policyDigest: digest("policy")}));
    await runAuthorLease(h.launcher, {...h.runtime(), composeContext}, h.snapshot());
    expect(composeContext).toHaveBeenCalledTimes(2);
    expect(JSON.parse(h.requests[0]!.body).messages[0].content).toBe(system);
    expect(h.lease.checkpoint?.policyDigest).toBe(digest("policy"));
    return h.commits[0]!.reserve!.request;
  };
  const short = await run("First");
  const long = await run("First plus details");
  expect(short.requestDigest).not.toBe(long.requestDigest);
  expect(long.contextTokens - short.contextTokens).toBe(13);
});

it("rejects an unknown pinned policy before using even a settled legacy reply", async () => {
  const h = harness();
  h.commands.push(write, play);
  h.state.crashAfter = "reply";
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
  h.lease.checkpoint!.policyDigest = digest("unknown policy");
  h.lease.job.checkpointDigest = digest(h.lease.checkpoint);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim())).rejects.toThrow("OPERATION_CONFLICT");
  expect(h.requests).toHaveLength(1);
  expect(h.commits.filter(c => c.change)).toHaveLength(0);
});
