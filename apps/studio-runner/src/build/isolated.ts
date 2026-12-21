import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlayManifestSchema, SourceManifestSchema, type PlayManifest, type SourceManifest } from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { sha256Hex } from "@pressmake/protocol/node";
import { canonicalJson } from "@pressmake/protocol";
import { launchPlan, type LaunchRequest } from "../launcher.js";
import { isProjectJson, projectJsonIssues, type ProjectIssue } from "../author/project-json.js";
import { createEngineBuildExecutor } from "./executor.js";
import { buildIsolatedChildEnv } from "./isolation.js";
import { SingleSlotBuildCoordinator } from "./scheduler.js";
import { officialFailure, RejectionSchema } from "./diagnostics.js";
import { BuildDiagnosticsError } from "./types.js";

export interface Compilation {
  source: SourceManifest;
  projectId: string;
  revision: number;
  policyVersion: string;
  request: LaunchRequest;
  pinned?: readonly string[];
  preview?: true;
}

function toolchain({ source, request, policyVersion, preview }: Compilation) {
  return {
    kind: preview ? "preview" as const : "formal" as const,
    compilerDigest: request.toolchainDigest,
    dependencyLock: source.dependencyLock,
    runtimeVersion: source.runtimeVersion,
    overlayDigest: sha256Hex(""),
    publishConfigDigest: sha256Hex("standard-static"),
    policyVersion,
  };
}

// Rechecks must resolve to the very same unpublished release identity.
// The Worker assigns the public release ID at the managed commit.
function buildId(input: Compilation) {
  return sha256Hex(canonicalJson([input.projectId, input.revision, input.request.manifestDigest, toolchain(input)])).slice(0, 24);
}

export async function compile(input: Compilation, inputDir: string, outDir: string, signal: AbortSignal) {
  const { request, projectId, revision } = input;
  launchPlan("build", request);
  const source = SourceManifestSchema.parse(input.source);
  const hash = sha256Hex(canonicalJson(source));
  if (request.manifestDigest !== hash) throw Error("INVALID_SOURCE");
  const root = await realpath(inputDir);
  if (!(await lstat(inputDir)).isDirectory()) throw Error("INVALID_SOURCE");
  const invalid = new Map<string, ProjectIssue[]>();
  for (const f of source.files) {
    signal.throwIfAborted();
    const path = join(root, f.path);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== f.bytes || await realpath(path) !== path)
      throw Error("INVALID_SOURCE");
    const bytes = await readFile(path);
    if (bytes.length !== f.bytes || sha256Hex(bytes) !== f.digest) throw Error("INVALID_SOURCE");
    if (!input.preview && isProjectJson(f.path)) {
      const issues = projectJsonIssues(f.path, bytes.toString("utf8"));
      if (issues.length) invalid.set(f.path, issues);
    }
  }
  signal.throwIfAborted();
  const executor = createEngineBuildExecutor({ invalidProjectFiles: [...invalid.keys()] });
  const submission = {
    buildId: buildId(input),
    jobId: request.jobId,
    projectId: PlayIdSchema.parse(projectId),
    revision,
    engine: source.engine,
    sourceManifestDigest: hash,
    toolchainDigest: request.toolchainDigest,
    ...toolchain(input),
    inputDir,
    outDir,
    officialOutDir: outDir,
    signal,
  };
  if (input.preview) {
    // The supervisor queues the formal build in a separate clean container
    // after publishing the sealed preview. Do not run it a second time here.
    const receipt = await executor.runPreview(submission, {
      taskKind: "preview", signal, env: buildIsolatedChildEnv({ tmpDir: tmpdir() }),
    }).catch(() => null);
    signal.throwIfAborted();
    if (!receipt?.playManifest) throw Error("OFFICIAL_BUILD_FAILED");
    return bundle(input, receipt.playManifest);
  }
  const coordinator = new SingleSlotBuildCoordinator(executor);
  const outcome = await coordinator.enqueueOfficial(submission);
  signal.throwIfAborted();
  if (!outcome.ok) {
    if (outcome.status === "failed" && outcome.receipt && outcome.receipt.buildId === buildId(input)) {
      const failure = officialFailure(outcome.receipt, input, invalid, root);
      if (failure.code === "BUILD_DIAGNOSTICS") throw new BuildDiagnosticsError(failure);
      throw Error(failure.code);
    }
    if (outcome.diagnostic.code === "LOCK_MISMATCH") throw Error("LOCK_MISMATCH");
    throw Error("OFFICIAL_BUILD_FAILED");
  }
  if (!outcome.receipt.playManifest) throw Error("OFFICIAL_BUILD_FAILED");
  return bundle(input, outcome.receipt.playManifest);
}

function bundle(input: Compilation, play: PlayManifest) {
  const { source } = input;
  return {
    tools: toolchain(input),
    play,
    artifact: {
      schemaVersion: 1 as const,
      engineId: source.engine,
      entry: play.entry,
      servingProfile: "standard-static" as const,
      artifactDigestHex: play.artifactDigest,
      totalBytes: play.files.reduce((sum, f) => sum + f.bytes, 0),
      files: play.files.map((f) => ({ path: f.path, sha256Hex: f.digest, contentType: f.mime, bytes: f.bytes })),
    },
  };
}

// Reconstruct all success metadata instead of trusting the container's file graph.
export function verifyBundle(input: Compilation, raw: unknown) {
  const play = PlayManifestSchema.safeParse((raw as { play?: unknown } | null)?.play);
  if (!play.success || play.data.releaseId !== buildId(input) || play.data.projectId !== input.projectId ||
      play.data.engine !== input.source.engine || play.data.runtimeVersion !== input.source.runtimeVersion)
    throw Error("INVALID_OUTPUT");
  const expected = bundle(input, play.data);
  if (canonicalJson(raw) !== canonicalJson(expected)) throw Error("INVALID_OUTPUT");
  return expected;
}

export async function isolatedBuild() {
  const input: Compilation = JSON.parse(await readFile("/input/build.json", "utf8"));
  const plan = launchPlan("build", input.request);
  if (
    process.platform !== "linux" ||
    !process.getuid?.() ||
    process.argv[1] !== plan.command ||
    Object.values(networkInterfaces())
      .flat()
      .some((address) => address && !address.internal)
  )
    throw Error("ISOLATION_UNAVAILABLE");
  const options = { flag: "wx", mode: 0o600 };
  let result;
  try {
    result = await compile(input, "/input/source", "/out/artifact", new AbortController().signal);
  } catch (error) {
    const rejection = RejectionSchema.safeParse({ code: error instanceof Error ? error.message : null });
    const failure = error instanceof BuildDiagnosticsError ? error.envelope : rejection.data;
    if (!failure) throw error;
    await writeFile("/out/diagnostics.json", JSON.stringify(failure), options);
    return;
  }
  await writeFile("/out/build.json", JSON.stringify(result), options);
}
