import { expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { fitObservations } from "../../src/author/current-observations.js";
import { digest, mediaAdapter, runAuthorLease } from "../../src/author/index.js";
import { BuildDiagnosticsError, RepairExhausted, type IsolatedLauncher, type LaunchRequest } from "../../src/launcher.js";
import { harness, play, stream, write } from "./support.js";

function failure(request: LaunchRequest) {
  return new BuildDiagnosticsError({
    code: "BUILD_DIAGNOSTICS", ...request, detail: {
      kind: "tsc", diagnostics: [{ file: "src/main.ts", line: 1, col: 15, code: "TS2339",
        message: "Property 'jump' does not exist. /private/path?access=abc" }],
    },
  });
}

function fixture(tolerate = 0) {
  const h = harness(undefined, 1);
  const launch = vi.fn<IsolatedLauncher["launch"]>(async (task, request, signal) => {
    if (launch.mock.calls.length <= tolerate) throw failure(request);
    return h.launcher.launch(task, request, signal);
  });
  return { ...h, launch, run: (lease = h.snapshot()) => runAuthorLease({ launch }, h.runtime(), lease) };
}

const fix = (speed: number) => ({ ...write, content: "export const jump = " + speed + ";" });

it("repairs inside one job, persists a redacted observation and never reserves paid media", async () => {
  const h = fixture(1);
  const enqueue = vi.fn(async () => ({ externalJobId: "media1" }));
  h.adapters.push(mediaAdapter({ provider: "gemini", model: "image-1", kinds: ["image"],
    contextTokens: 8192, estimate: () => 1, billingUnit: "images" }, { enqueue }));
  h.commands.push(write, play, { name: "request_media", path: "assets/test.png", parentRevision: 1,
    media: { kind: "image", prompt: "Research" } }, { name: "read_file", path: write.path }, fix(42), play);
  const phase = await h.run();
  expect(phase.stage).toBe("waiting_playtest");
  expect(h.launch.mock.calls.map(call => call[1].jobId)).toEqual(["job1", "job1"]);
  const checkpoint = h.lease.checkpoint!;
  expect(checkpoint).toMatchObject({ repairCycles: 1, repairTextTurns: 4,
    failedManifest: h.launch.mock.calls[0]![1].manifestDigest });
  expect(digest(checkpoint.manifest)).not.toBe(checkpoint.failedManifest);
  const observation = checkpoint.history.find(entry => entry.tool === "build_diagnostics")!.result;
  expect(observation).toMatchObject({ code: "BUILD_DIAGNOSTICS", attempt: 1, kind: "tsc",
    diagnostics: [{ code: "TS2339", file: "src/main.ts", line: 1, col: 15 }] });
  expect(checkpoint.lastDiagnosticHash).toBe(digest({
    kind: "tsc", diagnostics: (observation as { diagnostics: unknown }).diagnostics,
  }));
  for (const req of h.requests.slice(2)) {
    expect(req.body).toContain("Inspect the reported lines first");
    expect(req.body).toContain(h.lease.start.prompt);
    expect(req.body).not.toContain("/private");
  }
  expect(enqueue).not.toHaveBeenCalled();
  expect(h.commits.filter(c => c.reserve)).toHaveLength(6);
  expect(h.commits.filter(c => c.settle).map(c => c.settle!.usage)).toEqual(Array(6).fill(57));
  expect(h.commits.every(c => !c.adopt && (!c.seal || c.seal.parentRevision === 1))).toBe(true);
});

it("limits each job to three changed re-builds even across lease recovery", async () => {
  const h = fixture(4);
  h.commands.push(write, play, fix(2), play, fix(3), play, fix(4), play, fix(5), play);
  h.state.crashAfter = "building";
  await expect(h.run()).rejects.toThrow("SIMULATED_CRASH");
  h.state.crashAfter = "editing";
  await expect(h.run(h.reclaim())).rejects.toThrow("SIMULATED_CRASH");
  expect(h.lease.checkpoint?.repairCycles).toBe(1);
  await expect(h.run(h.reclaim())).rejects.toBeInstanceOf(RepairExhausted);
  expect(h.launch).toHaveBeenCalledTimes(4);
  expect(new Set(h.launch.mock.calls.map(call => call[1].manifestDigest)).size).toBe(4);
  expect(h.lease.checkpoint).toMatchObject({ repairCycles: 3, repairTextTurns: 6 });
  expect(h.requests).toHaveLength(8);
  expect(h.lease.project).toMatchObject({ currentRevision: 1, bestRevision: 1 });
});

it("refuses identical manifests before a second build or another paid turn", async () => {
  const h = fixture(1);
  h.commands.push(write, play, play, fix(99));
  await expect(h.run()).rejects.toMatchObject({ message: "REPAIR_EXHAUSTED",
    detail: { diagnostics: [{ code: "TS2339" }] } });
  expect(h.launch).toHaveBeenCalledTimes(1);
  expect(h.requests).toHaveLength(3);
  expect(h.commits.filter(c => c.seal)).toHaveLength(1);
});

it("persists all nine text turns in the reservation and fences the tenth", async () => {
  const h = fixture(1);
  h.commands.push(write, play, ...Array.from({ length: 11 }, (_, i) => fix(i + 20)));
  await expect(h.run()).rejects.toBeInstanceOf(RepairExhausted);
  await expect(h.run(h.reclaim())).rejects.toBeInstanceOf(RepairExhausted);
  expect(h.requests).toHaveLength(11);
  expect(h.commits.filter(c => c.reserve).slice(2).map(c => c.checkpoint.repairTextTurns))
    .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(h.commits.filter(c => c.settle)).toHaveLength(11);
});

it("does not repeat a paid repair submission or lose the counter on reconciliation", async () => {
  const h = fixture(1);
  h.commands.push(write, play);
  h.state.crashAfter = "building";
  await expect(h.run()).rejects.toThrow("SIMULATED_CRASH");
  const ambiguous = vi.fn(async () => stream("deepseek", fix(22), true));
  const phase = await runAuthorLease({ launch: h.launch }, h.runtime(ambiguous), h.reclaim());
  if (phase.stage !== "pending_reconciliation") throw Error("Expected reconciliation");
  expect((await h.run(h.reclaim())).stage).toBe("pending_reconciliation");
  const { operationId, requestDigest } = phase.submission.operation.route;
  h.commands.push(play);
  expect((await h.run(h.reclaim({ kind: "reconciled", operationId, requestDigest,
    result: { tool: fix(22), usage: 57 } }))).stage).toBe("waiting_playtest");
  expect(ambiguous).toHaveBeenCalledTimes(1);
  expect(h.requests).toHaveLength(3);
  expect(h.lease.checkpoint).toMatchObject({ repairCycles: 1, repairTextTurns: 2 });
});

it.each(["OOM", "TIMEOUT", "LOCK_MISMATCH", "ISOLATION_UNAVAILABLE", "CRASH", "INVALID_OUTPUT",
  "OFFICIAL_BUILD_FAILED", "CANCELLED", "BUILD_DIAGNOSTICS", "MISSING_IMAGE", "LAUNCHER_FAILED", "INVALID_SUPERVISOR"])("does not pay to repair %s", async code => {
  const h = fixture();
  h.commands.push(write, play, fix(42));
  h.launch.mockRejectedValueOnce(Error(code));
  await expect(h.run()).rejects.toThrow(code);
  expect(h.requests).toHaveLength(2);
  expect(h.lease.checkpoint?.repairCycles).toBeUndefined();
});

it("gives cancellation precedence over diagnostics and rejects stale bindings", async () => {
  for (const abort of [true, false]) {
    const h = fixture();
    const controller = new AbortController();
    h.commands.push(write, play);
    h.launch.mockImplementationOnce(async (_, request) => {
      if (abort) controller.abort(Error("CANCELLED"));
      throw failure({ ...request, manifestDigest: digest("other") });
    });
    await expect(h.run({ ...h.snapshot(), signal: controller.signal })).rejects.toThrow(abort ? "CANCELLED" : "INVALID_OUTPUT");
    expect(h.requests).toHaveLength(2);
  }
});

it("refuses invented schema errors on a valid config, even in a correctly bound envelope", async () => {
  const h = fixture();
  h.commands.push(write, play);
  h.launch.mockImplementationOnce(async (_, request) => {
    throw new BuildDiagnosticsError({ code: "BUILD_DIAGNOSTICS", ...request, detail: {
      kind: "schema", diagnostics: [{ file: "src/config.json", line: 1, col: 1, code: "SCHEMA_INVALID",
        message: "schemaVersion: Expected 1 (invalid_literal)" }],
    } });
  });
  await expect(h.run()).rejects.toThrow("INVALID_OUTPUT");
  expect(h.requests).toHaveLength(2);
  expect(h.lease.checkpoint?.repairCycles).toBeUndefined();
});

it("focuses a long written module on verified errors without opening an unread diagnostic target", async () => {
  const h = fixture();
  const unseen = Buffer.from("export const privateExample = 47;");
  const hash = sha256Hex(unseen);
  h.blobs.set(hash, unseen);
  h.lease.source.files.push({ path: "src/other.ts", usage: "code", digest: hash, bytes: unseen.length });
  h.lease.sourceManifestDigest = digest(h.lease.source);
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 200_000;
  const access = h.control.access;
  const reads: string[] = [];
  h.control.access = fence => ({ read: (digest, signal) => {
    reads.push(digest);
    return access(fence).read(digest, signal);
  } });
  const padding = "// \u{1F303} sky\n".repeat(2400);
  const broken = "const result = unknownSkill;";
  const repaired = "const result = 3;";
  const diagnostics = [
    { file: write.path, line: 2401, col: 16, code: "TS2304", message: "Cannot find name." },
    { file: "src/other.ts", line: 1, col: 1, code: "TS2304", message: "Cannot find name." },
  ];
  h.launch.mockImplementationOnce(async (_, request) => {
    throw new BuildDiagnosticsError({ ...request, code: "BUILD_DIAGNOSTICS", detail: { kind: "tsc", diagnostics } });
  });
  h.commands.push({ ...write, content: padding + broken + "\n" + padding }, play,
    { name: "edit_file", path: write.path, parentRevision: 1, find: broken, replace: repaired }, play);
  expect((await h.run()).stage).toBe("waiting_playtest");
  expect(reads).not.toContain(hash);
  expect(h.requests[1]!.body).not.toContain(broken);
  const recent = JSON.parse(JSON.parse(h.requests[2]!.body).messages[1].content).recent;
  for (const projected of [recent, fitObservations(recent, 3200, diagnostics)]) {
    expect(JSON.stringify(projected)).toContain(broken);
    expect(JSON.stringify(projected)).not.toContain("privateExample");
    expect(projected.at(-1).result.diagnostics).toEqual(diagnostics);
  }
  expect(h.requests[3]!.body).toContain(repaired);
  expect(h.requests[3]!.body).not.toContain(broken);
});
