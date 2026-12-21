import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  PlayManifestSchema,
  SourceManifestSchema,
  StudioBuildSchema,
  type StudioBuild,
} from "@pressmake/cloud-contract";
import { digest, runAuthor, type AuthorPolicy, type CloudRouter } from "./author/index.js";
import type { Compilation, compile } from "./build/isolated.js";
import { verifyAndSealOutputDirectory } from "./build/isolation.js";
import { ControlHttp, HttpAuthorControl, type PulledJob } from "./control-http.js";
import { BuildDiagnosticsError, RepairExhausted, type IsolatedLauncher } from "./launcher.js";
import { verifyDiagnostics } from "./build/diagnostics.js";
import { CheckFailureSchema, checkFailure, sealedArtifact, type CheckFailure, type CheckSummary } from "./check/contract.js";
import type { SignedStudioCheck } from "./check/index.js";

type Bundle = Awaited<ReturnType<typeof compile>>;
type Winner = { bundle: Bundle; attemptDir: string };
type CheckInput = { build: StudioBuild; play: Bundle["play"]; attemptDir: string };

export interface Runtime {
  http: ControlHttp;
  toolchain: string;
  version: string;
  media?(control: HttpAuthorControl, signal: AbortSignal): Promise<void>;
  providers(work: PulledJob): { policy: AuthorPolicy; router: CloudRouter };
  build(input: Compilation, dir: string, signal: AbortSignal): Promise<Bundle>;
  check?(
    input: {
      dir: string;
      jobId: string;
      build: StudioBuild;
      play: Bundle["play"];
      purpose: "boot" | "play";
      challenge: string;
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
  for (const file of play.files) {
    signal.throwIfAborted();
    const dst = join(attemptDir, "out/artifact", file.path);
    // The Worker resolves this digest only inside the lease's sealed graph.
    const bytes = await control.read(file.digest, signal);
    if (bytes.length !== file.bytes) throw Error("INVALID_OUTPUT");
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, bytes, { flag: "wx" });
  }
  await verifyFiles(attemptDir, play, signal);
  return { attemptDir, play, build };
}

async function upload(control: HttpAuthorControl, { bundle, attemptDir }: Winner, signal: AbortSignal): Promise<CheckInput> {
  for (const file of bundle.play.files) {
    signal.throwIfAborted();
    const data = await readFile(join(attemptDir, "out/artifact", file.path));
    if (data.length !== file.bytes || sha256Hex(data) !== file.digest) throw Error("INVALID_OUTPUT");
    await control.put(data, signal);
  }
  const build = StudioBuildSchema.parse(await control.rpc("build", bundle, signal));
  if (build.artifactDigest !== bundle.play.artifactDigest || build.projectId !== control.work.job.projectId ||
      build.sourceManifestDigest !== digest(control.manifest) || build.kind !== "formal" || build.status === "rejected")
    throw Error("INVALID_OUTPUT");
  return { build, play: bundle.play, attemptDir };
}

export async function runNext(runtime: Runtime, parent: AbortSignal) {
  const work = await runtime.http.claim(parent);
  if (!work) return false;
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
  const timer = setInterval(() => {
    void control.rpc("heartbeat", {}, signal).catch(() => abort.abort());
  }, 15_000);
  const dir = await mkdtemp(join(tmpdir(), "voxa-job-"));
  try {
    if (work.checkTarget !== undefined && job.kind !== "check") throw Error("CHECK_REQUIRED");
    const selected = work.command.checkTarget;
    if (selected && (selected.targetBuildId !== work.checkTarget?.targetBuildId ||
        selected.targetRevision !== work.checkTarget?.targetRevision)) throw Error("CHECK_REQUIRED");
    if (job.kind === "publish") {
      await control.rpc("published", {}, signal);
      return true;
    }
    let winner: Winner | undefined;
    const compileProject = async (manifestDigest: string) => {
      winner = undefined;
      signal.throwIfAborted();
      const source = SourceManifestSchema.parse(control.manifest);
      if (digest(source) !== manifestDigest) throw Error("INVALID_SOURCE");
      const request = { manifestDigest, jobId: job.jobId, toolchainDigest: runtime.toolchain };
      const input: Compilation = {
        source, request, projectId: job.projectId, policyVersion: runtime.version,
        revision: job.kind === "author" ? work.project.revisionCount + 1 : job.baseRevision,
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
        await runAuthor(launcher, { control, router, signal });
        if (!winner) return true;
      } else {
        await compileProject(work.sourceManifestDigest);
      }
      if (!winner) throw Error("OFFICIAL_BUILD_FAILED");
      target = await upload(control, winner, signal);
    }
    const { build, play, attemptDir } = target;
    let checkId: string | undefined;
    const checks: CheckSummary[] = [];
    for (const purpose of ["boot", "play"] as const) {
      signal.throwIfAborted();
      if (!runtime.check) {
        checks.push(checkFailure(purpose, { result: "unverifiable", reason: "ISOLATION_UNAVAILABLE" }));
        break;
      }
      const challenge = await control.rpc<string>("challenge", { buildId: build.buildId, purpose }, signal);
      const result = await runtime.check({ dir: attemptDir, jobId: job.jobId, build, play, purpose, challenge }, signal);
      signal.throwIfAborted();
      if (!result || "result" in result) {
        const failure = CheckFailureSchema.safeParse(result);
        checks.push(failure.success && failure.data.purpose === purpose ? failure.data :
          checkFailure(purpose, { result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" }));
        break;
      }
      const profile = purpose === "boot" ? "desktop_pointer" : "touch_portrait";
      if (result.check.result !== "passed" || result.check.buildId !== build.buildId ||
          result.check.artifactDigest !== build.artifactDigest || result.check.purpose !== purpose ||
          result.check.deviceProfile !== profile)
        throw Error("CHECK_REQUIRED");
      await control.rpc("receipt", { signed: result }, signal);
      checks.push({ purpose, profile, result: "passed", reason: null });
      if (purpose === "boot") checkId = result.check.checkId;
    }
    if (job.kind === "check" && !checkId) {
      await control.complete({ errorCode: "CHECK_REQUIRED", checks }, signal);
      return true;
    }
    await control.complete({
      buildId: build.buildId,
      ...(job.kind === "check" && checkId ? { checkId } : {}),
      ...(checks.length ? { checks } : {}),
    }, signal);
    return true;
  } catch (err) {
    // Leave ambiguous transport outcomes to lease recovery. Never replay an
    // acknowledged provider submission after an expired heartbeat.
    if (!signal.aborted && (err instanceof RepairExhausted || err instanceof BuildDiagnosticsError)) {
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
