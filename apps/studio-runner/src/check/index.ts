import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "@pressmake/protocol";
import { PlayDigestSchema } from "@pressmake/protocol/play";
import { sha256Hex } from "@pressmake/protocol/node";
import { ProbeFailure, Unverifiable, checkCapabilities } from "@pressmake/playtest/voxa-play";
import { launchPlan, type IsolatedLauncher, type LaunchRequest } from "../launcher.js";
import { CheckJobSchema, checkRejection, probeInput, sealedArtifact, type CheckJob, type CheckEnvironment, type CheckRejection } from "./contract.js";
import { runIsolatedCheck } from "./isolated.js";
import { validateOutput, type AttestedOutput, type CheckerTrust, type SignedStudioCheck } from "./receipt.js";

export { attestationBytes, canReuseReceipt } from "./receipt.js";
export type { AttestedOutput, CheckBinding, CheckerTrust, SignedStudioCheck } from "./receipt.js";
export type { CheckJob, CheckOutput } from "./contract.js";

export interface CheckSupervisor extends IsolatedLauncher {
  // Stage the request, check job and sealed artifact at fixed read-only paths.
  // The supervisor resolves the artifact by digest from trusted storage.
  stageCheck(plan: ReturnType<typeof launchPlan>, job: Uint8Array, signal: AbortSignal): Promise<void>;
  readAttestedOutput(outputDigest: string, signal: AbortSignal): Promise<AttestedOutput>;
}

export interface CheckOptions {
  supervisor: CheckSupervisor;
  challenge?: string;
  trust: CheckerTrust;
  input: Omit<CheckJob, "jobId" | "toolchainDigest" | "checkerIdentity" | "challenge">;
}

export type CheckResult = { result: "passed"; receipt: SignedStudioCheck }
  | (CheckRejection & { environment?: CheckEnvironment; receipt?: SignedStudioCheck });

// The incoming digest selects the sealed PlayManifest. The supervisor receives
// a separate content address covering that manifest, policy and fresh challenge.
export async function runCheck(request: LaunchRequest, options?: CheckOptions,
  signal: AbortSignal = new AbortController().signal): Promise<CheckResult> {
  const { jobId, toolchainDigest, manifestDigest } = launchPlan("check", request).request;
  if (!options) throw new Error("Isolated check unavailable without a supervisor");
  const { supervisor, trust } = options;
  signal.throwIfAborted();
  const job = CheckJobSchema.parse({
    ...options.input, jobId, toolchainDigest, checkerIdentity: trust.checkerIdentity,
    challenge: options.challenge ?? randomBytes(32).toString("base64url"),
  });
  if (toolchainDigest !== trust.toolchainDigest || sha256Hex(canonicalJson(job.manifest)) !== manifestDigest) {
    throw new Error("CHECK_INPUT_MISMATCH");
  }
  sealedArtifact(job.manifest);
  const input = probeInput(job);
  try {
    // Keep unverifiable plans out of the queue. A deterministic capability
    // failure must also be observed in the sandbox before it can be signed.
    try { checkCapabilities(input); }
    catch (error) { if (!(error instanceof ProbeFailure)) throw error; }
    const bytes = Buffer.from(canonicalJson(job));
    const plan = launchPlan("check", { jobId, toolchainDigest, manifestDigest: sha256Hex(bytes) });
    await supervisor.stageCheck(plan, bytes, signal);
    signal.throwIfAborted();
    const { outputDigest } = await supervisor.launch("check", plan.request, signal);
    signal.throwIfAborted();
    const attested = await supervisor.readAttestedOutput(PlayDigestSchema.parse(outputDigest), signal);
    signal.throwIfAborted();
    return validateOutput(job, plan.request, outputDigest, attested, trust);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProbeFailure) return checkRejection("failed", error.message);
    if (error instanceof Unverifiable) return checkRejection("unverifiable", error.message);
    if (error instanceof Error && ["ISOLATION_UNAVAILABLE", "OOM", "TIMEOUT", "TIMEOUT_CONTAINER", "CRASH", "INVALID_OUTPUT"].includes(error.message)) {
      return checkRejection("unverifiable", error.message);
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runIsolatedCheck();
}
