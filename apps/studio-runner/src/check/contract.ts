import { z } from "zod";
import {
  PlayManifestSchema, StudioBuildSchema, type PlayManifest,
} from "@pressmake/cloud-contract";
import { PlayChallengeSchema, PlayDeclarationsSchema, PlayDigestSchema, PlayIdSchema, PlayViewportSchema } from "@pressmake/protocol/play";
import { StudioModelIdSchema } from "@pressmake/protocol/studio";
import { normalizeAndHashManifest } from "@pressmake/protocol/node";
import { checkPolicies, type ProbeInput } from "@pressmake/playtest/voxa-play";
import { LaunchRequestSchema } from "../launcher.js";

const fraction = z.number().min(0).lt(1);
const target = z.object({ x: fraction, y: fraction }).strict();
const count = z.number().int().safe().nonnegative();
const policy = z.enum(["publish_boot", "feed_portrait", "feed_landscape", "feed_desktop"]);

export const CheckJobSchema = z.object({
  jobId: PlayIdSchema, toolchainDigest: PlayDigestSchema,
  checkerIdentity: PlayIdSchema, challenge: PlayChallengeSchema, policy, policyVersion: StudioModelIdSchema,
  build: StudioBuildSchema, manifest: PlayManifestSchema,
  start: target.optional(),
  action: target.extend({
    dragTo: target.optional(), second: target.optional(), key: PlayIdSchema.optional(),
  }).strict().optional(),
}).strict();
export type CheckJob = z.infer<typeof CheckJobSchema>;

export function sealedArtifact(manifest: PlayManifest) {
  const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
    schemaVersion: 1, engineId: manifest.engine, entry: manifest.entry, servingProfile: "standard-static",
    files: manifest.files.map(file => ({
      path: file.path, bytes: file.bytes, sha256Hex: file.digest, contentType: file.mime,
    })),
    totalBytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0),
  });
  if (manifest.artifactDigest !== artifactDigestHex) throw new Error("ARTIFACT_DIGEST_MISMATCH");
  return { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir: "/input/artifact", durationMs: 0, warnings: [] };
}

export function probeInput(job: CheckJob): ProbeInput {
  const { manifest, build } = job;
  if (build.kind !== "formal" || build.status === "rejected" || build.artifactDigest !== manifest.artifactDigest
    || (manifest.projectId !== null && build.projectId !== manifest.projectId)) {
    throw new Error("INVALID_SEALED_BUILD");
  }
  return {
    artifactDigest: manifest.artifactDigest, policy: job.policy, deviceProfile: checkPolicies[job.policy].deviceProfile,
    policyVersion: job.policyVersion, challenge: job.challenge, releaseId: manifest.releaseId,
    declarations: PlayDeclarationsSchema.strip().parse(manifest),
    ...(job.action ? { action: job.action } : {}), ...(job.start ? { start: job.start } : {}),
  };
}

export const EnvironmentSchema = z.object({
  environmentClass: z.literal("headless_chromium"),
  gpuBackend: z.enum(["software", "unknown"]),
  browserSandboxActive: z.boolean(),
}).strict();
export type CheckEnvironment = z.infer<typeof EnvironmentSchema>;

const simulation = z.object({
  tick: count, score: z.number().finite().nullable(), dtMs: z.number().finite().nonnegative().nullable(),
}).strict();
const step = z.object({
  hitTarget: z.boolean(), inputObserved: z.boolean(), before: PlayDigestSchema, controlBefore: PlayDigestSchema,
  after: PlayDigestSchema, controlAfter: PlayDigestSchema, changedPixels: count,
}).strict();
const evidence = z.object({
  boot: z.object({
    viewport: PlayViewportSchema, reported: PlayViewportSchema, frameDigest: PlayDigestSchema, nonBlank: z.boolean(),
  }).strict(),
  feed: z.object({
    start: step, action: step, audioState: z.enum(["muted", "none", "audible", "blocked"]),
    hidden: z.boolean(), audible: z.boolean(), paused: simulation, held: simulation, resumed: simulation,
    pauseFrame: PlayDigestSchema, heldFrame: PlayDigestSchema, disposed: z.boolean(),
  }).strict().optional(),
  pageErrors: count, missingAssets: count, blockedRequests: count,
}).strict();

const binding = z.object({
  request: LaunchRequestSchema, checkerIdentity: PlayIdSchema, artifactDigest: PlayDigestSchema,
  challenge: PlayChallengeSchema, policy, policyVersion: StudioModelIdSchema, environment: EnvironmentSchema,
}).strict();
export const OutputSchema = z.discriminatedUnion("result", [
  binding.extend({ result: z.literal("passed"), evidence }),
  binding.extend({ result: z.enum(["failed", "unverifiable"]), reason: PlayIdSchema }),
]);
export type CheckOutput = z.infer<typeof OutputSchema>;
