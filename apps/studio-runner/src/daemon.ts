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
import type { IsolatedLauncher } from "./launcher.js";
import type { SignedStudioCheck } from "./check/index.js";

type Bundle = Awaited<ReturnType<typeof compile>>;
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
  ): Promise<SignedStudioCheck | null>;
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
    if (job.kind === "publish") {
      await control.rpc("published", {}, signal);
      return true;
    }
    let bundle: Bundle | undefined;
    const compileProject = async (manifestDigest: string) => {
      const source = SourceManifestSchema.parse(control.manifest);
      if (digest(source) !== manifestDigest) throw Error("INVALID_SOURCE");
      for (const file of source.files) {
        const dst = join(dir, "input/source", file.path);
        await mkdir(dirname(dst), { recursive: true });
        await writeFile(dst, await control.read(file.digest, signal), { flag: "wx" });
      }
      await mkdir(join(dir, "out"));
      const request = { manifestDigest, jobId: job.jobId, toolchainDigest: runtime.toolchain };
      bundle = await runtime.build(
        {
          source,
          projectId: job.projectId,
          policyVersion: runtime.version,
          revision: job.kind === "author" ? work.project.revisionCount + 1 : job.baseRevision,
          request,
        },
        dir,
        signal,
      );
      const play = PlayManifestSchema.parse(bundle.play);
      await verifyAndSealOutputDirectory({
        outDir: join(dir, "out/artifact"),
        engine: source.engine,
        expectedOutputDigest: play.artifactDigest,
        signal,
      });
      return { outputDigest: play.artifactDigest };
    };
    const launcher: IsolatedLauncher = {
      async launch(kind, request) {
        if (kind !== "build" || request.jobId !== job.jobId || request.toolchainDigest !== runtime.toolchain)
          throw Error("INVALID_REQUEST");
        return compileProject(request.manifestDigest);
      },
    };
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
      if (!bundle) return true;
    } else {
      await compileProject(work.sourceManifestDigest);
    }
    if (!bundle) throw Error("OFFICIAL_BUILD_FAILED");
    const out = bundle as Bundle;
    for (const file of PlayManifestSchema.parse(out.play).files) {
      const data = await readFile(join(dir, "out/artifact", file.path));
      if (sha256Hex(data) !== file.digest) throw Error("ARTIFACT_DIGEST_MISMATCH");
      await control.put(data, signal);
    }
    const build = StudioBuildSchema.parse(await control.rpc("build", out, signal));
    let checkId: string | undefined;
    if (runtime.check) {
      for (const purpose of ["boot", "play"] as const) {
        const challenge = await control.rpc<string>("challenge", { buildId: build.buildId, purpose }, signal);
        const signed = await runtime.check(
          { dir, jobId: job.jobId, build, play: out.play, purpose, challenge },
          signal,
        );
        if (!signed) break;
        await control.rpc("receipt", { signed }, signal);
        if (purpose === "boot") checkId = signed.check.checkId;
      }
    }
    if (job.kind === "check" && !checkId) throw Error("CHECK_REQUIRED");
    await control.rpc(
      "complete",
      { buildId: build.buildId, ...(job.kind === "check" && checkId ? { checkId } : {}) },
      signal,
    );
    return true;
  } catch (err) {
    // Leave ambiguous transport outcomes to lease recovery. Never replay an
    // acknowledged provider submission after an expired heartbeat.
    if (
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
      ].includes(err.message)
    ) {
      await control.rpc("complete", { errorCode: err.message }, signal);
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
