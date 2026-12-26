import { z } from "zod";
import { RuleObservationSchema, RulePlanSchema } from "@pressmake/cloud-contract/studio/device-rule";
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

// Keep probe failures and missing evidence disjoint. Never forward an
// exception string, arbitrary PlayId or a browser log as a public reason.
const failed = {
  result: z.literal("failed"),
  reason: z.enum([
    "PROFILE_MISMATCH", "MISSING_LIFECYCLE", "INCOMPATIBLE_VIEWPORT", "INCOMPATIBLE_INPUT",
    "VIEWPORT_MISMATCH", "BLANK_FRAME", "PAGE_OR_RESOURCE_ERROR", "MISSING_FEED_PROBES",
    "BLOCKED_INPUT", "NO_INPUT_DELTA", "AUDIO_LEAK", "PAUSE_DRIFT", "RESUME_DRIFT", "TEARDOWN_FAILED",
    "CAPTURE_SIZE_MISMATCH", "ARTIFACT_MISMATCH", "INVALID_ENVELOPE", "UNEXPECTED_MESSAGE",
    "INVALID_HELLO", "MISSING_IFRAME", "TIMEOUT_READY", "TIMEOUT_FIRST_FRAME", "TIMEOUT_INPUT_READY",
    "TIMEOUT_STARTED", "TIMEOUT_AUDIO_STATE", "TIMEOUT_PAUSED", "TIMEOUT_SNAPSHOT", "TIMEOUT_RESUMED",
    "TIMEOUT_DISPOSED", "TIMEOUT",
    "TIMEOUT_TRANSITION", "TIMEOUT_START", "TIMEOUT_SET_MUTED", "TIMEOUT_PAUSE", "TIMEOUT_RESUME", "TIMEOUT_TEARDOWN",
  ]),
};
const unverifiable = {
  result: z.literal("unverifiable"),
  reason: z.enum([
    "TIMEOUT_HELLO", "UNSUPPORTED_INPUT_PATH", "UNMATCHED_CONTROL", "MISSING_SIMULATION_CLOCK",
    "BROWSER_SANDBOX_INACTIVE", "EXECUTION_UNAVAILABLE", "ISOLATION_UNAVAILABLE",
    "TIMEOUT", "TIMEOUT_CONTAINER", "TIMEOUT_CAPTURE", "TIMEOUT_ASSETS", "TIMEOUT_LAUNCH", "TIMEOUT_BROWSER",
    "BROWSER_CLOSED", "OOM", "CRASH", "INVALID_OUTPUT", "INVALID_SUPERVISOR_PROOF",
    "CHECK_BINDING_MISMATCH", "CHECK_INPUT_MISMATCH", "CHECK_REQUEST_MISMATCH", "CHECK_REQUIRED",
  ]),
};
const rejection = z.discriminatedUnion("result", [z.object(failed).strict(), z.object(unverifiable).strict()]);
export type CheckRejection = z.infer<typeof rejection>;

export function checkRejection(result: CheckRejection["result"], reason: string): CheckRejection {
  const parsed = rejection.safeParse({ result, reason });
  return parsed.success ? parsed.data : { result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" };
}

const checkIdentity = z.object({
  purpose: z.enum(["boot", "play"]),
  profile: z.enum(["desktop_pointer", "touch_portrait"]),
}).strict();
export const CheckFailureSchema = z.discriminatedUnion("result", [
  checkIdentity.extend(failed), checkIdentity.extend(unverifiable),
]).refine(value => value.purpose === "play" || value.profile === "desktop_pointer");
export type CheckFailure = z.infer<typeof CheckFailureSchema>;
export type CheckSummary = CheckFailure | (z.infer<typeof checkIdentity> & { result: "passed"; reason: null });

export type CheckProfile = CheckFailure["profile"];

export function checkFailure(purpose: CheckFailure["purpose"], result: CheckRejection,
  profile: CheckProfile = purpose === "boot" ? "desktop_pointer" : "touch_portrait"): CheckFailure {
  return CheckFailureSchema.parse({ purpose, profile, result: result.result, reason: result.reason });
}

export const CheckJobSchema = z.object({
  jobId: PlayIdSchema, toolchainDigest: PlayDigestSchema,
  checkerIdentity: PlayIdSchema, challenge: PlayChallengeSchema, policy, policyVersion: StudioModelIdSchema,
  build: StudioBuildSchema, manifest: PlayManifestSchema,
  rule: RulePlanSchema.optional(),
  start: target.optional(),
  action: target.extend({
    dragTo: target.optional(), second: target.optional(), secondTo: target.optional(),
    key: PlayIdSchema.optional(), holdMs: count.max(5000).optional(),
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
  browserVersion: z.string().regex(/^[0-9.]{1,40}$/).optional(),
  failureReason: failed.reason.optional(),
  rule: RuleObservationSchema.optional(),
}).strict();
export type CheckEnvironment = z.infer<typeof EnvironmentSchema>;

const simulation = z.object({
  tick: count, score: z.number().finite().nullable(), dtMs: z.number().finite().nonnegative().nullable(),
}).strict();
const step = z.object({
  hitTarget: z.boolean(), inputObserved: z.boolean(), before: PlayDigestSchema, controlBefore: PlayDigestSchema,
  after: PlayDigestSchema, controlAfter: PlayDigestSchema, changedPixels: count, baselinePixels: count, motionPixels: count,
}).strict();
const evidence = z.object({
  boot: z.object({
    viewport: PlayViewportSchema, reported: PlayViewportSchema, frameDigest: PlayDigestSchema, nonBlank: z.boolean(),
  }).strict(),
  feed: z.object({
    start: step, action: step, audioState: z.enum(["muted", "none", "audible", "blocked"]),
    hidden: z.boolean(), audible: z.boolean(), paused: simulation, held: simulation, resumed: simulation,
    pauseFrame: PlayDigestSchema, heldFrame: PlayDigestSchema,
    pauseChangedPixels: count, pauseSolidPatch: z.boolean(), disposed: z.boolean(),
  }).strict().optional(),
  pageErrors: count, missingAssets: count, blockedRequests: count,
}).strict();

const binding = z.object({
  request: LaunchRequestSchema, checkerIdentity: PlayIdSchema, artifactDigest: PlayDigestSchema,
  challenge: PlayChallengeSchema, policy, policyVersion: StudioModelIdSchema, environment: EnvironmentSchema,
}).strict();
export const OutputSchema = z.discriminatedUnion("result", [
  binding.extend({ result: z.literal("passed"), evidence }),
  binding.extend(failed),
  binding.extend(unverifiable),
]);
export type CheckOutput = z.infer<typeof OutputSchema>;
