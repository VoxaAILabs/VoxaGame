import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioCheckSchema, type PlayManifest, type StudioBuild } from "@pressmake/cloud-contract";
import {
  failureFixtures, lifecycleTrace, starterManifests,
} from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { checkPolicies, type CheckPolicy, type FeedEvidence } from "@pressmake/playtest/voxa-play";
import {
  attestationBytes, canReuseReceipt, runCheck, type AttestedOutput, type CheckJob, type CheckOptions,
  type CheckOutput, type CheckSupervisor, type CheckBinding,
} from "../../src/check/index.js";
import { browserRejection, rendererIsSandboxed } from "../../src/check/isolated.js";
import { errors } from "playwright-core";
import { ProbeFailure, Unverifiable } from "@pressmake/playtest/voxa-play";
import { CheckReasonSchema } from "@pressmake/cloud-contract";
import { sealedArtifact } from "../../src/check/contract.js";

const supervisorKeys = generateKeyPairSync("ed25519");
const receiptKeys = generateKeyPairSync("ed25519");
const toolchainDigest = "c".repeat(64);
const manifest = starterManifests[0];
const request = { jobId: "job", toolchainDigest, manifestDigest: sha256Hex(canonicalJson(manifest)) };
const build: StudioBuild = {
  buildId: "sealed", projectId: manifest.projectId!, revision: 1, sourceManifestDigest: "a".repeat(64),
  compilerDigest: toolchainDigest, dependencyLock: "b".repeat(64), runtimeVersion: manifest.runtimeVersion,
  overlayDigest: "f".repeat(64), publishConfigDigest: "a".repeat(64), policyVersion: "build1",
  artifactDigest: manifest.artifactDigest, kind: "formal", status: "sealed",
};
const trust = {
  supervisorPublicKey: supervisorKeys.publicKey, receiptPrivateKey: receiptKeys.privateKey,
  toolchainDigest, checkerIdentity: "checker1", validityMs: 60_000,
};
const binding: CheckBinding = {
  checkerId: trust.checkerIdentity, toolchainDigest, artifactDigest: manifest.artifactDigest,
  purpose: "play", policyVersion: "check1", deviceProfile: "touch_portrait",
};

function feed(): FeedEvidence {
  const audio = lifecycleTrace(manifest).find(event => event.type === "AUDIO_STATE")!;
  const step = {
    hitTarget: true, inputObserved: true, before: "a".repeat(64), controlBefore: "a".repeat(64),
    after: "b".repeat(64), controlAfter: "c".repeat(64), changedPixels: 500, baselinePixels: 0, motionPixels: 500,
  };
  return {
    start: { ...step }, action: { ...step }, audioState: audio.payload.state, hidden: true, audible: false,
    paused: { tick: 50, score: 2, dtMs: 16 }, held: { tick: 50, score: 2, dtMs: 16 },
    resumed: { tick: 54, score: 3, dtMs: 16 }, pauseFrame: "d".repeat(64), heldFrame: "d".repeat(64),
    pauseChangedPixels: 0, pauseSolidPatch: false,
    disposed: true,
  };
}

type Passed = Extract<CheckOutput, { result: "passed" }>;

function harness(change?: (output: Passed) => void, alterProof?: (proof: AttestedOutput) => void,
  policy: CheckPolicy = "feed_portrait") {
  let job: CheckJob;
  let result: AttestedOutput;
  const supervisor: CheckSupervisor = {
    async stageCheck(plan, bytes) {
      expect(plan).toMatchObject({
        task: "check", command: "/app/dist/check/index.js", browserSandboxRequired: true,
        network: "none", inheritEnv: false, secrets: false, freshNamespace: true,
      });
      expect(plan.request.manifestDigest).toBe(sha256Hex(bytes));
      job = JSON.parse(Buffer.from(bytes).toString());
      expect(job).not.toHaveProperty("trust");
    },
    async launch(task, request) {
      if (task !== "check") throw new Error("Expected a check launch");
      expect(Object.keys(request).sort()).toEqual(["jobId", "manifestDigest", "toolchainDigest"]);
      const { width, height } = checkPolicies[job.policy];
      const report: Passed = {
        request: { ...request }, policy: job.policy, policyVersion: job.policyVersion, checkerIdentity: job.checkerIdentity,
        challenge: job.challenge, artifactDigest: job.build.artifactDigest, result: "passed",
        environment: { browserSandboxActive: true, environmentClass: "headless_chromium", gpuBackend: "software" },
        evidence: {
          boot: { viewport: { width, height }, reported: { width, height }, frameDigest: "e".repeat(64), nonBlank: true },
          ...(job.policy === "publish_boot" ? {} : { feed: feed() }), pageErrors: 0, missingAssets: 0, blockedRequests: 0,
        },
      };
      change?.(report);
      const bytes = Buffer.from(JSON.stringify(report));
      const outputDigest = sha256Hex(bytes);
      const attestation = { task, request, outputDigest, checkerIdentity: job.checkerIdentity, browserSandboxActive: true } as const;
      result = {
        bytes, attestation, signature: sign(null, attestationBytes(attestation), supervisorKeys.privateKey).toString("base64url"),
      };
      alterProof?.(result);
      return { outputDigest };
    },
    async readAttestedOutput() { return result; },
  };
  const options: CheckOptions = {
    supervisor, trust, input: {
      build, manifest, policy, policyVersion: "check1",
      ...(policy === "feed_desktop" ? { action: { x: 0.5, y: 0.5, key: "Space" } } : {}),
    },
  };
  return options;
}

it.each(starterManifests.map(m => [m.projectId, m] as const))("matches the sealed build hash for %s", (_, m) => {
  expect(sealedArtifact(m).artifactDigestHex).toBe(m.artifactDigest);
});

it("binds supplemental rule observations to the exact inputs, source and device without changing feed eligibility", async () => {
  const path = {desktop: [{type: "key" as const, code: "Space"}],
    mobile: [{type: "tap" as const, at: {x: 0.5, y: 0.5}}]};
  const rule = {primary: {...path, metric: {name: "bought", equals: 1}},
    contrast: {desktop: [...path.desktop, ...path.desktop], mobile: [...path.mobile, ...path.mobile],
      metric: {name: "denied", equals: true}}};
  for (const change of ["none", "profile", "source", "plan", "absent"]) {
    const options = harness(report => {
      report.environment.rule = {
        result: "mismatch", phase: "contrast", profile: change === "profile" ? "desktop_pointer" : "touch_portrait",
        planDigest: change === "plan" ? "0".repeat(64) : sha256Hex(canonicalJson(rule)),
        sourceManifestDigest: change === "source" ? "0".repeat(64) : build.sourceManifestDigest,
      };
    });
    if (change !== "absent") options.input.rule = rule;
    if (change === "none") {
      const result = await runCheck(request, options);
      expect(result).toMatchObject({result: "passed", receipt: {environment: {rule: {result: "mismatch"}}}});
      expect(canReuseReceipt(result.receipt, binding, receiptKeys.publicKey)).toBe(true);
    } else await expect(runCheck(request, options)).rejects.toThrow("CHECK_BINDING_MISMATCH");
  }
});

it.each(Object.keys(checkPolicies) as CheckPolicy[])("issues a schema-compatible %s receipt", async policy => {
  const result = await runCheck(request, harness(undefined, undefined, policy));
  expect(result.result).toBe("passed");
  if (result.result !== "passed") throw Error(result.reason);
  const { purpose, deviceProfile } = checkPolicies[policy];
  expect(StudioCheckSchema.parse(result.receipt.check)).toMatchObject({
    authority: "trusted_checker", purpose, deviceProfile, result: "passed", buildId: "sealed",
  });
  expect(result.receipt.environment).toMatchObject({ environmentClass: "headless_chromium", gpuBackend: "software" });
  expect(canReuseReceipt(result.receipt, { ...binding, purpose, deviceProfile }, receiptKeys.publicKey)).toBe(true);
});

it("reuses only authentic, current receipts for the same bytes, device, policy and purpose", async () => {
  const result = await runCheck(request, harness());
  if (result.result !== "passed") throw Error(result.reason);
  const signed = result.receipt;
  expect(canReuseReceipt(signed, binding, receiptKeys.publicKey, new Date(signed.check.checkedAt))).toBe(true);
  for (const patch of [
    { artifactDigest: "0".repeat(64) }, { purpose: "boot" as const }, { deviceProfile: "desktop_pointer" },
    { policyVersion: "check2" }, { checkerId: "other" }, { buildId: "other" }, { toolchainDigest: "a".repeat(64) },
  ]) expect(canReuseReceipt(signed, { ...binding, ...patch }, receiptKeys.publicKey)).toBe(false);
  expect(canReuseReceipt(signed, binding, receiptKeys.publicKey, new Date(signed.check.expiresAt))).toBe(false);
  expect(canReuseReceipt(signed, binding, receiptKeys.publicKey, new Date(0))).toBe(false);
  expect(canReuseReceipt(signed, binding, supervisorKeys.publicKey)).toBe(false);
  for (const patch of [
    { check: { ...signed.check, expiresAt: "2090-01-01T00:00:00Z" } }, { signature: "a".repeat(86) },
    { environment: { ...signed.environment, browserSandboxActive: false } }, { outputDigest: "1".repeat(64) },
  ]) expect(canReuseReceipt({ ...signed, ...patch }, binding, receiptKeys.publicKey)).toBe(false);
  expect(canReuseReceipt(failureFixtures.hiddenAudio, binding, receiptKeys.publicKey)).toBe(false);
});

it("rejects a stale build or changed file graph before launching", async () => {
  const options = harness();
  const launch = vi.spyOn(options.supervisor, "launch");
  await expect(runCheck({ ...request, manifestDigest: "9".repeat(64) }, options)).rejects.toThrow("CHECK_INPUT_MISMATCH");
  const changed: PlayManifest = structuredClone(manifest);
  changed.files[0]!.digest = "0".repeat(64);
  await expect(runCheck({ ...request, manifestDigest: sha256Hex(canonicalJson(changed)) }, {
    ...options, input: { ...options.input, manifest: changed },
  })).rejects.toThrow("ARTIFACT_DIGEST_MISMATCH");
  for (const patch of [{ artifactDigest: "0".repeat(64) }, { kind: "preview" as const }, { status: "rejected" as const }]) {
    await expect(runCheck(request, { ...options, input: { ...options.input, build: { ...build, ...patch } } }))
      .rejects.toThrow("INVALID_SEALED_BUILD");
  }
  expect(launch).not.toHaveBeenCalled();
});

it("binds the isolated output to every launch field, independently of the browser", async () => {
  for (const patch of [
    { artifactDigest: "1".repeat(64) }, { policyVersion: "other" }, { policy: "feed_landscape" },
    { challenge: "x".repeat(32) }, { checkerIdentity: "impersonator" }, { request },
  ]) await expect(runCheck(request, harness(report => Object.assign(report, patch)))).rejects.toThrow("CHECK_BINDING_MISMATCH");
  for (const tamper of [
    (output: AttestedOutput) => { output.signature = "a".repeat(86); },
    (output: AttestedOutput) => { output.bytes = Buffer.from("{}"); },
    (output: AttestedOutput) => { output.attestation.checkerIdentity = "other"; },
  ]) await expect(runCheck(request, harness(undefined, tamper))).rejects.toThrow("INVALID_SUPERVISOR_PROOF");
  let previous: AttestedOutput | undefined;
  await runCheck(request, harness(undefined, output => { previous = output; }));
  const replay = harness();
  replay.supervisor.launch = async () => ({ outputDigest: previous!.attestation.outputDigest });
  replay.supervisor.readAttestedOutput = async () => previous!;
  await expect(runCheck(request, replay)).rejects.toThrow("INVALID_SUPERVISOR_PROOF");
});

it("requires both sandbox proofs and never equates a container filter with renderer isolation", async () => {
  const parent = "Seccomp_filters:\t1";
  const status = "NoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t2";
  expect(rendererIsSandboxed(status, parent)).toBe(true);
  expect(rendererIsSandboxed(status, status)).toBe(false);
  expect(rendererIsSandboxed("Seccomp:\t2", parent)).toBe(false);
  const inner = harness(report => { report.environment.browserSandboxActive = false; });
  const outer = harness(undefined, proof => {
    proof.attestation.browserSandboxActive = false;
    proof.signature = sign(null, attestationBytes(proof.attestation), supervisorKeys.privateKey).toString("base64url");
  });
  for (const options of [inner, outer]) {
    expect(await runCheck(request, options)).toMatchObject({ result: "unverifiable", reason: "BROWSER_SANDBOX_INACTIVE" });
  }
});

it("keeps unverified browser runs and cancelled jobs out of the receipt store", async () => {
  const options = harness(report => {
    Reflect.deleteProperty(report, "evidence");
    Object.assign(report, { result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" });
  });
  const unavailable = await runCheck(request, options);
  expect(unavailable).toMatchObject({ result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" });
  expect(unavailable).not.toHaveProperty("receipt");
  const abort = new AbortController();
  const cancelled = harness(() => abort.abort(new Error("Lease expired")));
  await expect(runCheck(request, cancelled, abort.signal)).rejects.toThrow("Lease expired");
});

it("refuses missing frames, blocked touch, hidden audio and fabricated activity despite a signed launch", async () => {
  const changes: ((r: Passed) => void)[] = [
    r => { r.evidence.feed!.start.hitTarget = failureFixtures.blockedTouch.hitTarget; },
    r => { r.evidence.feed!.action.inputObserved = failureFixtures.fakeAnimation.inputObserved; },
    r => { r.evidence.feed!.action.after = r.evidence.feed!.action.controlAfter; },
    r => { r.evidence.feed!.audible = failureFixtures.hiddenAudio.audible; },
    r => { r.evidence.boot.nonBlank = false; },
    r => { r.evidence.boot.reported.width = 980; },
    r => { r.evidence.boot.viewport.width = 980; },
    r => { r.evidence.feed!.held.score = 10; },
    r => { r.evidence.feed!.pauseChangedPixels = 823; r.evidence.feed!.heldFrame = "e".repeat(64); },
    r => { r.evidence.feed!.pauseSolidPatch = true; },
    r => { r.evidence.feed!.action.motionPixels = 0; },
    r => { r.evidence.feed!.action.changedPixels = 1; },
    r => { r.evidence.blockedRequests = 1; },
    r => { r.evidence.feed!.resumed.dtMs = 1056; },
    r => { r.evidence.feed!.disposed = false; },
    r => { r.evidence.missingAssets = 1; },
    r => { r.evidence.pageErrors = 1; },
  ];
  for (const change of changes) expect(await runCheck(request, harness(change))).toMatchObject({ result: "failed" });
  await expect(runCheck(request, harness(r => { r.evidence.boot.frameDigest = ""; }))).rejects.toThrow();
  await expect(runCheck(request, harness(r => { Reflect.deleteProperty(r.evidence.feed!, "pauseChangedPixels"); })))
    .rejects.toThrow();
  await expect(runCheck(request, harness(r => {
    r.evidence.feed!.action.controlBefore = "f".repeat(64);
    r.evidence.feed!.action.baselinePixels = 1646;
  }))).resolves.toEqual({ result: "unverifiable", reason: "UNMATCHED_CONTROL" });
  const landscape = failureFixtures.landscapeTrap.manifest;
  const options = harness();
  options.input.manifest = landscape;
  options.input.build = { ...build, projectId: landscape.projectId!, artifactDigest: landscape.artifactDigest };
  expect(await runCheck({ ...request, manifestDigest: sha256Hex(canonicalJson(landscape)) }, options))
    .toMatchObject({ result: "failed", reason: "INCOMPATIBLE_VIEWPORT" });
});

it("signs deterministic sandbox failures but never timeout verdicts",async ()=>{
  for (const reason of ["BLANK_FRAME","TIMEOUT_FIRST_FRAME"]) {
    const result = await runCheck(request,harness(report=>{
      Reflect.deleteProperty(report,"evidence");
      Object.assign(report,{result:"failed",reason});
    }));
    if (reason.startsWith("TIMEOUT")) expect(result).not.toHaveProperty("receipt");
    else expect(result).toMatchObject({result:"failed",receipt:{check:{result:"failed"},environment:{failureReason:reason}}});
  }
});

it("preserves bounded supervisor diagnostics without minting a receipt", async () => {
  for (const reason of ["TIMEOUT", "TIMEOUT_CONTAINER", "OOM", "CRASH", "INVALID_OUTPUT", "ISOLATION_UNAVAILABLE"]) {
    const options = harness();
    options.supervisor.launch = async () => { throw Error(reason); };
    expect(await runCheck(request, options)).toEqual({ result: "unverifiable", reason });
    expect(CheckReasonSchema.parse(reason)).toBe(reason);
  }
});

it("distinguishes Playwright timeouts and command deadlines without leaking exception text", () => {
  for (const [api, reason] of [
    ["page.screenshot", "TIMEOUT_CAPTURE"], ["browserType.launch", "TIMEOUT_LAUNCH"],
    ["frame.waitForLoadState", "TIMEOUT_ASSETS"], ["page.goto", "TIMEOUT_BROWSER"],
  ]) {
    expect(browserRejection(new errors.TimeoutError(api + ": private"))).toEqual({ result: "unverifiable", reason });
    expect(CheckReasonSchema.parse(reason)).toBe(reason);
  }
  for (const reason of ["TIMEOUT_TRANSITION", "TIMEOUT_START", "TIMEOUT_SET_MUTED", "TIMEOUT_PAUSE", "TIMEOUT_RESUME", "TIMEOUT_TEARDOWN"]) {
    expect(browserRejection(new ProbeFailure(reason))).toEqual({ result: "failed", reason });
    expect(CheckReasonSchema.parse(reason)).toBe(reason);
  }
  expect(browserRejection(new Unverifiable("TIMEOUT_HELLO")).reason).toBe("TIMEOUT_HELLO");
  expect(browserRejection(new Error("Target page, context or browser has been closed")).reason).toBe("BROWSER_CLOSED");
  expect(browserRejection(new Error("private"))).toEqual({ result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" });
});
