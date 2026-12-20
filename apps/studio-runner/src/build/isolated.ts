import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { SourceManifestSchema, type SourceManifest } from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { sha256Hex } from "@pressmake/protocol/node";
import { canonicalJson } from "@pressmake/protocol";
import { launchPlan, type LaunchRequest } from "../launcher.js";
import { createEngineBuildExecutor } from "./executor.js";
import { SingleSlotBuildCoordinator } from "./scheduler.js";

export interface Compilation {
  source: SourceManifest;
  projectId: string;
  revision: number;
  policyVersion: string;
  request: LaunchRequest;
}

export async function compile(input: Compilation, inputDir: string, outDir: string, signal: AbortSignal) {
  const { request, projectId, revision, policyVersion } = input;
  const source = SourceManifestSchema.parse(input.source);
  const hash = sha256Hex(canonicalJson(source));
  if (request.manifestDigest !== hash) throw Error("INVALID_SOURCE");
  for (const f of source.files) {
    signal.throwIfAborted();
    const bytes = await readFile(join(inputDir, f.path));
    if (bytes.length !== f.bytes || sha256Hex(bytes) !== f.digest) throw Error("INVALID_SOURCE");
  }
  const tools = {
    kind: "formal" as const,
    compilerDigest: request.toolchainDigest,
    dependencyLock: source.dependencyLock,
    runtimeVersion: source.runtimeVersion,
    overlayDigest: sha256Hex(""),
    publishConfigDigest: sha256Hex("standard-static"),
    policyVersion,
  };
  const coordinator = new SingleSlotBuildCoordinator(createEngineBuildExecutor());
  const outcome = await coordinator.enqueueOfficial({
    // Rechecks must resolve to the very same unpublished release identity.
    // The Worker assigns the public release ID at the managed commit.
    buildId: sha256Hex(canonicalJson([projectId, revision, hash, tools])).slice(0, 24),
    jobId: request.jobId,
    projectId: PlayIdSchema.parse(projectId),
    revision,
    engine: source.engine,
    sourceManifestDigest: hash,
    toolchainDigest: request.toolchainDigest,
    ...tools,
    inputDir,
    outDir,
    officialOutDir: outDir,
    signal,
  });
  if (!outcome.ok || !outcome.receipt.playManifest) throw Error("OFFICIAL_BUILD_FAILED");
  const play = outcome.receipt.playManifest;
  return {
    tools,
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
  const result = await compile(input, "/input/source", "/out/artifact", new AbortController().signal);
  await writeFile("/out/build.json", JSON.stringify(result), { flag: "wx" });
}
