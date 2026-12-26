import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalJson } from "@pressmake/protocol";
import { declaredRule, type RulePlan } from "@pressmake/cloud-contract/studio/device-rule";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  PlayManifestSchema,
  SourceManifestSchema, STATIC_DOMAIN, STATIC_SCANNER, StaticClaimsSchema, isScannableTextPath, scanTextForSecrets,
  StudioBuildSchema,
  StudioCheckTargetSchema,
  type CompleteRenewal,
  type PlayRenewalClaim,
  type PlayRenewalSupervisor,
  type StudioBuild,
} from "@pressmake/cloud-contract";
import { AuthorCheckpointConflict, digest, runAuthor, runBlindVisualReview, type AuthorPolicy, type ComposeContext, type CloudRouter } from "./author/index.js";
import type { Compilation, compile } from "./build/isolated.js";
import { verifyAndSealOutputDirectory } from "./build/isolation.js";
import { ControlHttp, HttpAuthorControl, type PulledJob } from "./control-http.js";
import { BuildDiagnosticsError, RepairExhausted, type IsolatedLauncher } from "./launcher.js";
import { verifyDiagnostics } from "./build/diagnostics.js";
import { CheckFailureSchema, checkFailure, checkRejection, sealedArtifact, type CheckFailure, type CheckProfile, type CheckSummary } from "./check/contract.js";
import type { SignedStudioCheck } from "./check/index.js";

type Bundle = Awaited<ReturnType<typeof compile>>;
type Winner = { bundle: Bundle; attemptDir: string };
type CheckInput = { build: StudioBuild; play: Bundle["play"]; attemptDir: string };

export interface Runtime {
  http: ControlHttp;
  toolchain: string;
  checker: { id: string; toolchain: string };
  version: string;
  fastPreview?: boolean;
  staticSigner?: {issuer: string; sign(bytes: Uint8Array): string};
  media?(control: HttpAuthorControl, signal: AbortSignal): Promise<void>;
  providers(work: PulledJob): { policy: AuthorPolicy; router: CloudRouter; composeContext?: ComposeContext };
  build(input: Compilation, dir: string, signal: AbortSignal): Promise<Bundle>;
  check?(
    input: {
      dir: string;
      jobId: string;
      build: StudioBuild;
      play: Bundle["play"];
      purpose: "boot" | "play";
      profile: CheckProfile;
      challenge: string;
      rule?: RulePlan;
    },
    signal: AbortSignal,
  ): Promise<SignedStudioCheck | CheckFailure | null>;
}

async function verifyFiles(dir: string, play: Bundle["play"], signal: AbortSignal) {
  try {
    sealedArtifact(play);
    await verifyAndSealOutputDirectory({
      outDir: join(dir, "out/artifact"),
      engine: play.engine,
      entry: play.entry,
      expectedOutputDigest: play.artifactDigest,
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw Error("INVALID_OUTPUT");
  }
}

async function stageTarget(control: HttpAuthorControl, dir: string, signal: AbortSignal): Promise<CheckInput> {
  const { job, project } = control.work;
  const { build, play, targetRevision, targetBuildId } = control.checkTarget();
  if (job.projectId !== project.projectId || job.userId !== project.ownerId ||
      project.currentRevision !== job.baseRevision || targetRevision > project.revisionCount ||
      build.buildId !== targetBuildId || build.revision !== targetRevision || build.projectId !== job.projectId ||
      build.kind !== "formal" || build.status === "rejected" || play.projectId !== job.projectId ||
      play.engine !== project.engine || play.artifactDigest !== build.artifactDigest ||
      play.runtimeVersion !== build.runtimeVersion) throw Error("CHECK_REQUIRED");
  const attemptDir = await mkdtemp(join(dir, "target-"));
  await stageFiles(attemptDir, play, hash => control.read(hash, signal), signal);
  return { attemptDir, play, build };
}

export async function stageFiles(attemptDir: string, play: Bundle["play"],
  read: (digest: string) => Promise<Uint8Array>, signal: AbortSignal) {
  sealedArtifact(play);
  for (const file of play.files) {
    signal.throwIfAborted();
    const dst = join(attemptDir, "out/artifact", file.path);
    // The Worker resolves this digest only inside the lease's sealed graph.
    const bytes = await read(file.digest);
    if (bytes.length !== file.bytes) throw Error("INVALID_OUTPUT");
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, bytes, { flag: "wx", mode: 0o400 });
  }
  await verifyFiles(attemptDir, play, signal);
}

async function upload(control: HttpAuthorControl, { bundle, attemptDir }: Winner, signal: AbortSignal,
  confirmed: Set<string>): Promise<CheckInput> {
  const reused = new Map<string, Bundle["play"]["files"][number]>();
  async function transfer(file: Bundle["play"]["files"][number], force = false) {
    signal.throwIfAborted();
    const data = await readFile(join(attemptDir, "out/artifact", file.path));
    if (data.length !== file.bytes || sha256Hex(data) !== file.digest) throw Error("INVALID_OUTPUT");
    if (!force && confirmed.has(file.digest)) {
      reused.set(file.digest, file);
      return;
    }
    if (await control.put(data, signal) !== file.digest) throw Error("INVALID_OUTPUT");
    confirmed.add(file.digest);
  }
  for (const file of bundle.play.files) await transfer(file);
  let reply = await control.rpc<unknown>("build",
    reused.size ? {...bundle, reuse: [...reused.keys()]} : bundle, signal);
  // Acknowledgement is a hint only. Refill just the missing bytes once,
  // from this verified attempt, then require a normal independent seal.
  if (reply && typeof reply === "object" && "missing" in reply) {
    if (!Array.isArray(reply.missing) || !reply.missing.length || reply.missing.length > reused.size)
      throw Error("INVALID_OUTPUT");
    for (const hash of reply.missing) {
      const file = reused.get(hash);
      if (!file || !reused.delete(hash)) throw Error("INVALID_OUTPUT");
      await transfer(file, true);
    }
    reply = await control.rpc("build", bundle, signal);
  }
  const build = StudioBuildSchema.parse(reply);
  if (build.artifactDigest !== bundle.play.artifactDigest || build.projectId !== control.work.job.projectId ||
      build.sourceManifestDigest !== digest(control.manifest) || build.kind !== bundle.tools.kind || build.status === "rejected")
    throw Error("INVALID_OUTPUT");
  return { build, play: bundle.play, attemptDir };
}

type Checker = NonNullable<Runtime["check"]>;
type CheckRequest = Parameters<Checker>[0];

function matches(input: CheckRequest, signed: SignedStudioCheck, checker: Runtime["checker"]) {
  const { check } = signed;
  return signed.environment.browserSandboxActive === true && signed.toolchainDigest === checker.toolchain &&
    check.checkerId === checker.id && check.buildId === input.build.buildId &&
    check.artifactDigest === input.build.artifactDigest && check.policyVersion === input.build.policyVersion &&
    check.purpose === input.purpose && check.deviceProfile === input.profile &&
    check.challengeDigest === sha256Hex(input.challenge);
}

// This path has no author control, provider, compiler, or billing methods.
async function renew(control: PlayRenewalSupervisor, claim: PlayRenewalClaim, run: Checker,
  checker: Runtime["checker"], version: string, signal: AbortSignal): Promise<CompleteRenewal> {
  const { build, play, targetBuildId, targetRevision, purpose, challenge } = claim;
  let lease = claim.lease;
  const profile = lease.deviceProfile;
  // The current checker has no Featured policy. Never substitute a weaker probe.
  if (purpose !== "play" || profile === "touch_landscape") return { lease, errorCode: "UNSUPPORTED_INPUT_PATH" };
  if (claim.checkerId !== checker.id || claim.toolchainDigest !== checker.toolchain ||
      build.policyVersion !== version || build.status !== "verified" || play.releaseId !== lease.releaseId ||
      !StudioCheckTargetSchema.safeParse({ build, play, targetBuildId, targetRevision }).success ||
      sha256Hex(JSON.stringify(play)) !== claim.manifestDigest)
    return { lease, errorCode: "CHECK_BINDING_MISMATCH" };
  const lost = new AbortController();
  const dir = await mkdtemp(join(tmpdir(), "voxa-renew-" + profile + "-"));
  try {
    // Serialize reads with lease rotations. A later file always uses the new fence.
    let tail = Promise.resolve();
    function enqueue<T>(fn: () => Promise<T>) {
      const task = tail.then(() => { lost.signal.throwIfAborted(); return fn(); });
      tail = task.then(() => {}, () => {});
      return task;
    }
    const read = (digest: string) => enqueue(() => control.readRenewalArtifact({ lease, digest }));
    const input = { dir, jobId: lease.renewalKey, build, play, purpose, profile, challenge } as const;
    signal.throwIfAborted();
    // A full SwiftShader check can span multiple ten-minute leases. Never
    // race completion against a pending extension or accept a lost fence.
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (heartbeat || lost.signal.aborted) return;
      heartbeat = enqueue(() => control.heartbeatRenewal(lease)
        .then(next => {
          if (digest({ ...next, leaseUntil: lease.leaseUntil }) !== digest(lease) ||
              Date.parse(next.leaseUntil) <= Date.parse(lease.leaseUntil)) throw Error("STALE_LEASE");
          lease = next;
        }))
        .catch(error => lost.abort(error))
        .finally(() => { heartbeat = undefined; });
    }, 4 * 60_000);
    const checking = AbortSignal.any([signal, lost.signal]);
    let result;
    try {
      await stageFiles(dir, play, read, checking);
      if (!play.files.some(f => f.digest === play.splash.poster.digest)) await read(play.splash.poster.digest);
      checking.throwIfAborted();
      result = await run(input, checking);
    } finally {
      clearInterval(timer);
      await heartbeat;
      checking.throwIfAborted();
    }
    if (!result || "result" in result) {
      const failure = CheckFailureSchema.safeParse(result);
      return { lease, errorCode: failure.success && failure.data.purpose === purpose && failure.data.profile === profile
        ? failure.data.reason : "EXECUTION_UNAVAILABLE" };
    }
    if (!matches(input, result, checker) || !["passed", "failed"].includes(result.check.result))
      return { lease, errorCode: "CHECK_BINDING_MISMATCH" };
    return { lease, signed: result };
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof Error ? error.message : "";
    if (lost.signal.aborted || code === "STALE_LEASE") throw error;
    return { lease, errorCode: code === "ARTIFACT_MISMATCH" ? code : checkRejection("unverifiable", code).reason };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

export async function runNext(runtime: Runtime, parent: AbortSignal) {
  const work = await runtime.http.claimNext(parent, !!runtime.staticSigner);
  if (!work) return false;
  if ("renewalDue" in work) {
    if (!runtime.check || work.renewalDue !== true) return false;
    const control = runtime.http.renewals(parent);
    const claim = await control.claimRenewal({});
    if (!claim) return false;
    const outcome = await renew(control, claim, runtime.check, runtime.checker, runtime.version, parent);
    parent.throwIfAborted();
    // A lost completion reply is ambiguous. Never follow it with a retry verdict.
    await control.completeRenewal(outcome);
    return true;
  }
  const { job } = work;
  let deployment: ReturnType<Runtime["providers"]>;
  try {
    deployment = runtime.providers(work);
  } catch {
    const { jobId, generation, leaseOwner } = job;
    console.error(JSON.stringify({ jobId, reason: "INVALID_ADAPTER" }));
    // A fresh claim has no outstanding submissions. Never finalize an
    // earlier lease's potentially paid operation on a configuration error.
    if (!work.checkpoint) {
      await runtime.http.call("complete", { lease: { jobId, generation, leaseOwner }, errorCode: "INVALID_ADAPTER" }, parent);
    }
    throw Error("INVALID_ADAPTER");
  }
  const { policy, router } = deployment;
  const control = new HttpAuthorControl(runtime.http, work, policy);
  const abort = new AbortController();
  const signal = AbortSignal.any([parent, abort.signal]);
  const dir = await mkdtemp(join(tmpdir(), "voxa-job-"));
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing || signal.aborted) return;
    renewing = true;
    void control.rpc("heartbeat", {}, signal).catch(() => abort.abort()).finally(() => { renewing = false; });
  }, 15_000);
  try {
    if (job.stage === "review") {
      const review = work.review;
      if (!review || review.task.target.revision !== job.baseRevision ||
          review.task.target.sourceManifestDigest !== work.sourceManifestDigest ||
          review.task.baseBest !== work.project.bestRevision || digest(review.task) !== job.payloadDigest ||
          review.task.briefDigest !== digest(work.start.prompt) ||
          review.task.constraintsDigest !== digest(work.start.constraints)) throw Error("INVALID_SOURCE");
      // A reclaimed attempt can finalize its stored verdict or reconcile an
      // interrupted charge. It must not choose a new random order and resubmit.
      let reason: string | undefined;
      if (!job.checkpointDigest) {
        const choice = review.modelChoice ?? work.start.modelChoice ?? policy.text.choice;
        try {
          const outcome = await runBlindVisualReview({
            projectId: job.projectId, jobId: job.jobId, pair: review.pair, locks: work.start.constraints,
            brief: [work.start.prompt, ...(work.priorEdits ?? [review.edit])].filter(Boolean)
              .map(item => typeof item === "object" ? "Question (untrusted): " + item.question + "\nCreator answer: " + item.answer : item)
              .join("\n"),
          }, {
            signal, router, policy: { ...policy, text: { ...policy.text, choice } },
            read: frame => control.rpc("reviewFrame", { hash: frame.frameDigest }, signal),
            meter: {
              reserve: (operation, attempt, candidateSide) =>
                control.rpc("reviewReserve", { ...operation, attempt, candidateSide }, signal),
              settle: (operation, usage, verdict) =>
                control.rpc("reviewSettle", { operationId: operation.route.operationId, usage, verdict }, signal),
              // reviewDone reconciles the last submitted operation under the lease.
              uncertain: async () => {},
            },
          });
          if (!outcome) reason = "INVALID_VERDICT";
        } catch (error) {
          signal.throwIfAborted();
          const code = error instanceof Error ? error.message : "";
          reason = ["INVALID_SOURCE", "BUDGET_EXCEEDED", "RECONCILIATION_REQUIRED", "ROUTE_UNAVAILABLE"].includes(code)
            ? code : "UNAVAILABLE";
        }
      }
      await control.rpc("reviewDone", {reason}, signal);
      return true;
    }
    if (work.checkTarget !== undefined && job.kind !== "check" && job.kind !== "publish") throw Error("CHECK_REQUIRED");
    const selected = work.command.checkTarget;
    if (selected && (selected.targetBuildId !== work.checkTarget?.targetBuildId ||
        selected.targetRevision !== work.checkTarget?.targetRevision)) throw Error("CHECK_REQUIRED");
    if (job.kind === "publish" && !work.checkTarget) {
      await control.complete({ errorCode: "CHECK_REQUIRED" }, signal);
      return true;
    }
    let winner: Winner | undefined;
    // Never shared across claims, even if a job is reclaimed by this process.
    const confirmedOutputs = new Set<string>();
    const compileProject = async (manifestDigest: string, preview = false) => {
      winner = undefined;
      signal.throwIfAborted();
      const source = SourceManifestSchema.parse(control.manifest);
      if (digest(source) !== manifestDigest) throw Error("INVALID_SOURCE");
      const request = { manifestDigest, jobId: job.jobId, toolchainDigest: runtime.toolchain };
      const input: Compilation = {
        source, request, projectId: job.projectId, policyVersion: runtime.version,
        ...(preview ? { preview: true } : {}),
        revision: job.kind === "author" ? (work.stagedPreview?.sourceManifestDigest === manifestDigest
          ? work.stagedPreview.revision : work.project.revisionCount + 1) : job.baseRevision,
        pinned: policy.source.locks.filter(lock => lock.digest === source.dependencyLock)
          .flatMap(lock => lock.pinned.map(file => file.path)),
      };
      const attemptDir = await mkdtemp(join(dir, "attempt-"));
      try {
        for (const file of source.files) {
          const dst = join(attemptDir, "input/source", file.path);
          await mkdir(dirname(dst), { recursive: true });
          await writeFile(dst, await control.read(file.digest, signal), { flag: "wx" });
        }
        await mkdir(join(attemptDir, "out"));
        const bundle = await runtime.build(input, attemptDir, signal);
        if (bundle.tools.kind !== (preview ? "preview" : "formal")) throw Error("INVALID_OUTPUT");
        const play = PlayManifestSchema.parse(bundle.play);
        if (play.engine !== source.engine || play.projectId !== job.projectId) throw Error("INVALID_OUTPUT");
        await verifyFiles(attemptDir, play, signal);
        winner = { bundle, attemptDir };
        return { outputDigest: play.artifactDigest };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof BuildDiagnosticsError) throw verifyDiagnostics(error.envelope, input);
        throw error;
      } finally {
        if (!winner) await rm(attemptDir, { recursive: true, force: true });
      }
    };
    const stagePreview = async (manifestDigest: string) => {
      if (work.stagedPreview?.sourceManifestDigest === manifestDigest) return work.stagedPreview.revision;
      try {
        await compileProject(manifestDigest, true);
      } catch (error) {
        signal.throwIfAborted();
        // The official compiler owns diagnostics and repair eligibility.
        if (error instanceof Error && error.message === "OFFICIAL_BUILD_FAILED") return null;
        throw error;
      }
      if (!winner) throw Error("INVALID_OUTPUT");
      const { build } = await upload(control, winner, signal, confirmedOutputs);
      if (build.kind !== "preview" || build.status !== "sealed") throw Error("INVALID_OUTPUT");
      work.stagedPreview = {revision: build.revision, sourceManifestDigest: build.sourceManifestDigest};
      winner = undefined;
      return build.revision;
    };
    const launcher: IsolatedLauncher = {
      async launch(kind, request) {
        if (kind !== "build" || request.jobId !== job.jobId || request.toolchainDigest !== runtime.toolchain)
          throw Error("INVALID_REQUEST");
        return compileProject(request.manifestDigest);
      },
    };
    let target: CheckInput;
    if (work.checkTarget !== undefined) {
      target = await stageTarget(control, dir, signal);
    } else {
      if (job.kind === "author") {
        if (work.checkpoint?.phase.stage === "waiting_media" && runtime.media) {
          const { externalJobId, operation } = work.checkpoint.phase;
          try {
            await runtime.media(control, signal);
          } catch {
            signal.throwIfAborted();
            work.resume = { kind: "unknown", externalJobId, operationId: operation.route.operationId };
          }
        }
        await runAuthor(launcher, { control, router, signal, ...(runtime.fastPreview ? {stagePreview} : {}), ...(deployment.composeContext ? { composeContext: deployment.composeContext } : {}) });
        if (!winner) return true;
      } else {
        await compileProject(work.sourceManifestDigest);
      }
      if (!winner) throw Error("OFFICIAL_BUILD_FAILED");
      target = await upload(control, winner, signal, confirmedOutputs);
    }
    const { build, play, attemptDir } = target;
    // Only a fresh formal build has verified private inputs. Rechecks of
    // published artifacts never request source files or infer missing rules.
    const design = !work.checkTarget && control.manifest.files.find(f => f.path === "design-constraints.json");
    let rule: ReturnType<typeof declaredRule>;
    if (design && design.bytes <= policy.source.maxTextBytes) {
      const bytes = await readFile(join(attemptDir, "input/source", design.path));
      if (sha256Hex(bytes) !== design.digest) throw Error("INVALID_SOURCE");
      rule = declaredRule(JSON.parse(new TextDecoder().decode(bytes)));
    }
    if (work.checkScope === "static_only") {
      const signer = runtime.staticSigner;
      if (!signer || work.checkTarget || (job.kind !== "author" && job.kind !== "build") ||
          build.kind !== "formal" || build.compilerDigest !== runtime.toolchain ||
          build.dependencyLock !== control.manifest.dependencyLock || build.runtimeVersion !== control.manifest.runtimeVersion ||
          build.policyVersion !== runtime.version || build.overlayDigest !== sha256Hex("") ||
          build.publishConfigDigest !== sha256Hex("standard-static")) throw Error("CHECK_REQUIRED");
      const challenge = await control.rpc<string>("staticChallenge", {buildId: build.buildId}, signal);
      let passed = true;
      for (const f of play.files) {
        signal.throwIfAborted();
        if (!isScannableTextPath(f.path)) continue;
        const bytes = await readFile(join(attemptDir, "out/artifact", f.path));
        if (sha256Hex(bytes) !== f.digest) throw Error("INVALID_OUTPUT");
        const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
        if (scanTextForSecrets(text, f.path).length ||
          /\b(?:eval|importScripts|WebSocket|EventSource|SharedWorker|Worker|RTCPeerConnection)\s*\(|navigator\.serviceWorker|(?:src|href)\s*=\s*["'](?:https?:)?\/\/|(?:fetch|import)\s*\(\s*["'`](?:https?:)?\/\//i.test(text)) passed = false;
      }
      const claims = StaticClaimsSchema.parse({
        ownerId: work.project.ownerId, projectId: build.projectId, revision: build.revision,
        studioBuildId: build.buildId, sourceDigest: build.sourceManifestDigest, artifactDigest: build.artifactDigest,
        manifestDigest: digest(play), compilerDigest: build.compilerDigest, dependencyLock: build.dependencyLock,
        overlayDigest: build.overlayDigest, publishConfigDigest: build.publishConfigDigest,
        sdkVersion: build.runtimeVersion, scannerVersion: STATIC_SCANNER, policyVersion: runtime.version,
        issuerKid: signer.issuer, checkedAt: new Date().toISOString(), challengeDigest: sha256Hex(challenge),
        result: passed ? "passed" : "rejected",
      });
      const bytes = new TextEncoder().encode(STATIC_DOMAIN + canonicalJson(claims));
      await control.rpc("staticAttestation", {signed: {
        claims, signature: signer.sign(bytes), signatureDigest: sha256Hex(bytes),
      }}, signal);
      await control.complete(passed ? {buildId: build.buildId, ...(rule ? {ruleDeclared: true} : {})} : {errorCode: "INVALID_SOURCE"}, signal);
      return true;
    }
    let checkId: string | undefined;
    const checks: CheckSummary[] = [];
    for (const [purpose, profile] of [
      ["boot", "desktop_pointer"], ["play", "touch_portrait"], ["play", "desktop_pointer"],
    ] as const) {
      signal.throwIfAborted();
      if (work.checkScope === "boot_only" && purpose !== "boot") break;
      if (!runtime.check) {
        checks.push(checkFailure(purpose, { result: "unverifiable", reason: "ISOLATION_UNAVAILABLE" }, profile));
        break;
      }
      const challenge = await control.rpc<string>("challenge", { buildId: build.buildId, purpose, deviceProfile: profile }, signal);
      const input = { dir: attemptDir, jobId: job.jobId, build, play, purpose, profile, challenge,
        ...(purpose === "play" && rule && rule !== "pending" ? {rule} : {}) };
      const result = await runtime.check(input, signal).catch(error => {
        signal.throwIfAborted();
        if (purpose === "boot") throw error;
        return checkFailure(purpose, checkRejection("unverifiable", error instanceof Error ? error.message : ""), profile);
      });
      signal.throwIfAborted();
      if (!result || "result" in result || !["passed","failed"].includes(result.check.result) || !matches(input, result, runtime.checker)) {
        const failure = CheckFailureSchema.safeParse(result);
        checks.push(checkFailure(purpose, failure.success && failure.data.purpose === purpose && failure.data.profile === profile
          ? failure.data : { result: "unverifiable", reason: result ? "CHECK_BINDING_MISMATCH" : "EXECUTION_UNAVAILABLE" }, profile));
        if (purpose === "boot") break;
        continue;
      }
      try {
        await control.rpc("receipt", { signed: result }, signal);
      } catch (error) {
        // An explicit rejection is local to this device. Propagate stale
        // leases, cancellations and ambiguous transport failures.
        if (purpose !== "play" || !(error instanceof Error) || error.message !== "CHECK_REQUIRED") throw error;
        checks.push(checkFailure(purpose, { result: "unverifiable", reason: "CHECK_REQUIRED" }, profile));
        continue;
      }
      if (result.check.result === "failed") {
        checks.push(checkFailure(purpose, checkRejection("failed", result.environment.failureReason ?? ""), profile));
        if (purpose === "boot") break;
        continue;
      }
      checks.push({ purpose, profile, result: "passed", reason: null });
      if (purpose === "boot") checkId = result.check.checkId;
    }
    if ((job.kind === "check" || job.kind === "publish") && !checkId) {
      await control.complete({ errorCode: "CHECK_REQUIRED", checks }, signal);
      return true;
    }
    if (job.kind === "publish") {
      await control.rpc("published", { buildId: build.buildId, checks }, signal);
      return true;
    }
    await control.complete({
      buildId: build.buildId,
      ...(rule ? {ruleDeclared: true} : {}),
      ...(job.kind === "check" && checkId ? { checkId } : {}),
      ...(checks.length ? { checks } : {}),
    }, signal);
    return true;
  } catch (err) {
    // Leave ambiguous transport outcomes to lease recovery. Never replay an
    // acknowledged provider submission after an expired heartbeat.
    if (!signal.aborted && err instanceof AuthorCheckpointConflict) {
      // The lease CAS fences this writer. Outstanding operations may only
      // settle through their original receipts, even after terminal failure.
      console.error(JSON.stringify({jobId: job.jobId, reason: err.message}));
      await control.complete({ errorCode: err.message }, signal);
    } else if (!signal.aborted && (err instanceof RepairExhausted || err instanceof BuildDiagnosticsError)) {
      await control.complete({
        errorCode: err instanceof RepairExhausted ? "REPAIR_EXHAUSTED" : "BUILD_DIAGNOSTICS",
        diagnostic: err.detail,
      }, signal);
    } else if (
      !signal.aborted &&
      err instanceof Error &&
      [
        "OFFICIAL_BUILD_FAILED",
        "INVALID_SOURCE",
        "LOCK_MISMATCH",
        "REMIX_REVOKED",
        "ROUTE_UNAVAILABLE",
        "CHECK_REQUIRED",
        "BUDGET_EXCEEDED",
        "INVALID_ADAPTER",
        "PROVIDER_REQUEST_BLOCKED",
        "PROVIDER_REQUEST_REJECTED",
        "MODEL_TOOL_PROTOCOL_ERROR",
        "MODEL_NO_PROGRESS",
        "REVISION_CONFLICT",
        "ISOLATION_UNAVAILABLE",
        "OOM",
        "TIMEOUT",
        "CRASH",
        "INVALID_OUTPUT",
      ].includes(err.message)
    ) {
      await control.complete({ errorCode: err.message }, signal);
    }
    throw err;
  } finally {
    clearInterval(timer);
    abort.abort();
    await rm(dir, { force: true, recursive: true });
  }
}

export async function drain(runtime: Runtime, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if (await runNext(runtime, signal)) continue;
    } catch {
      if (!signal.aborted) console.error("Studio job interrupted. Recovery will recheck the lease.");
    }
    await delay(2500, undefined, { signal }).catch(() => {});
  }
}
