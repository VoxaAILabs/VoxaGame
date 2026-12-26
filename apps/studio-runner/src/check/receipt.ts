import { randomUUID, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { StudioCheckSchema, type StudioCheck } from "@pressmake/cloud-contract";
import { canonicalJson } from "@pressmake/protocol";
import { PlayDigestSchema, PlayIdSchema } from "@pressmake/protocol/play";
import { sha256Hex } from "@pressmake/protocol/node";
import { checkPolicies, verifyEvidence, ProbeFailure } from "@pressmake/playtest/voxa-play";
import { LaunchRequestSchema, type LaunchRequest } from "../launcher.js";
import { EnvironmentSchema, OutputSchema, checkRejection, probeInput, type CheckJob } from "./contract.js";

const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const attestation = z.object({
  task: z.literal("check"), request: LaunchRequestSchema, outputDigest: PlayDigestSchema,
  checkerIdentity: PlayIdSchema, browserSandboxActive: z.boolean(),
}).strict();

export interface AttestedOutput {
  // Issued by the supervisor only after enforcing launchPlan and reaping the job.
  // Neither the attestation nor its signing key belongs in /input or /out.
  attestation: z.infer<typeof attestation>;
  signature: string;
  bytes: Uint8Array;
}

export interface CheckerTrust {
  checkerIdentity: string;
  toolchainDigest: string;
  supervisorPublicKey: KeyObject;
  receiptPrivateKey: KeyObject;
  validityMs: number;
}

function authentic(key: KeyObject, bytes: Uint8Array, encoded: string) {
  const sig = Buffer.from(signature.parse(encoded), "base64url");
  return key.type === "public" && key.asymmetricKeyType === "ed25519"
    && sig.toString("base64url") === encoded && verify(null, bytes, key, sig);
}

export function attestationBytes(value: AttestedOutput["attestation"]) {
  return Buffer.from("studio-check-launch-v1\n" + canonicalJson(attestation.parse(value)));
}

const receipt = z.object({
  check: StudioCheckSchema, environment: EnvironmentSchema, toolchainDigest: PlayDigestSchema,
  outputDigest: PlayDigestSchema, signature,
}).strict();
export type SignedStudioCheck = z.infer<typeof receipt>;

function receiptBytes(check: Omit<StudioCheck, "receiptDigest">, proof: Pick<SignedStudioCheck,
  "environment" | "outputDigest" | "toolchainDigest">) {
  return Buffer.from("studio-check-receipt-v1\n" + canonicalJson({ check, ...proof }));
}

export function validateOutput(job: CheckJob, request: LaunchRequest, digest: string,
  output: AttestedOutput, trust: CheckerTrust) {
  const proof = attestation.parse(output.attestation);
  if (request.manifestDigest !== sha256Hex(canonicalJson(job)) || request.jobId !== job.jobId
    || request.toolchainDigest !== trust.toolchainDigest || job.toolchainDigest !== trust.toolchainDigest
    || job.checkerIdentity !== trust.checkerIdentity
    || !authentic(trust.supervisorPublicKey, attestationBytes(proof), output.signature)
    || canonicalJson(proof.request) !== canonicalJson(request)
    || proof.checkerIdentity !== trust.checkerIdentity || proof.outputDigest !== digest
    || output.bytes.byteLength > 65536 || sha256Hex(output.bytes) !== digest) {
    throw new Error("INVALID_SUPERVISOR_PROOF");
  }
  const report = OutputSchema.parse(JSON.parse(Buffer.from(output.bytes).toString("utf8")));
  if (canonicalJson(report.request) !== canonicalJson(request) || report.artifactDigest !== job.build.artifactDigest
    || report.policy !== job.policy || report.policyVersion !== job.policyVersion
    || report.checkerIdentity !== trust.checkerIdentity || report.challenge !== job.challenge) {
    throw new Error("CHECK_BINDING_MISMATCH");
  }
  if (report.result === "unverifiable") {
    return { result: report.result, reason: report.reason, environment: {
      ...report.environment, browserSandboxActive: proof.browserSandboxActive && report.environment.browserSandboxActive,
    } };
  }
  if (!proof.browserSandboxActive || !report.environment.browserSandboxActive) {
    return { result: "unverifiable", reason: "BROWSER_SANDBOX_INACTIVE",
      environment: { ...report.environment, browserSandboxActive: false } } as const;
  }
  let failure = report.result === "failed" ? checkRejection("failed", report.reason) : null;
  if (report.result === "passed") {
    try { verifyEvidence(probeInput(job), report.evidence); }
    catch (error) {
      if (!(error instanceof ProbeFailure)) throw error;
      failure = checkRejection("failed", error.message);
    }
  }
  if (failure && (failure.result !== "failed" || failure.reason.startsWith("TIMEOUT"))) return failure;
  const { purpose, deviceProfile } = checkPolicies[job.policy];
  const diagnostic = report.environment.rule;
  if (diagnostic && (purpose !== "play" || !job.rule || diagnostic.profile !== deviceProfile ||
      diagnostic.sourceManifestDigest !== job.build.sourceManifestDigest ||
      diagnostic.planDigest !== sha256Hex(canonicalJson(job.rule)))) throw Error("CHECK_BINDING_MISMATCH");
  const now = Date.now();
  const claims = {
    checkId: randomUUID(), buildId: job.build.buildId, artifactDigest: job.build.artifactDigest,
    purpose, deviceProfile, policyVersion: job.policyVersion, checkerId: trust.checkerIdentity,
    checkedAt: new Date(now).toISOString(), expiresAt: new Date(now + trust.validityMs).toISOString(),
    authority: "trusted_checker", result: failure ? "failed" : "passed", challengeDigest: sha256Hex(job.challenge),
  } as const;
  const evidence = { outputDigest: digest, environment: {...report.environment, ...(failure ? {failureReason: failure.reason} : {})}, toolchainDigest: request.toolchainDigest };
  const bytes = receiptBytes(claims, evidence);
  const check = StudioCheckSchema.parse({ ...claims, receiptDigest: sha256Hex(bytes) });
  if (trust.receiptPrivateKey.asymmetricKeyType !== "ed25519" || trust.receiptPrivateKey.type !== "private") {
    throw new Error("INVALID_RECEIPT_KEY");
  }
  const signed = receipt.parse({
    check, ...evidence, signature: sign(null, bytes, trust.receiptPrivateKey).toString("base64url"),
  });
  return failure ? {...failure, receipt: signed} : { result: "passed", receipt: signed } as const;
}

export type CheckBinding = Pick<StudioCheck, "artifactDigest" | "purpose" | "deviceProfile" | "policyVersion" | "checkerId">
  & { toolchainDigest: string; buildId?: string };

// Managed publication additionally binds the specific build ID in D1. Feed
// qualification can reuse a check across builds with identical sealed bytes.
export function canReuseReceipt(value: unknown, binding: CheckBinding, publicKey: KeyObject, now = new Date()): boolean {
  try {
    const { signature, check, ...proof } = receipt.parse(value);
    const { receiptDigest, ...claims } = check;
    const bytes = receiptBytes(claims, proof);
    return check.result === "passed" && proof.environment.browserSandboxActive && check.checkerId === binding.checkerId
      && proof.toolchainDigest === binding.toolchainDigest
      && (binding.buildId === undefined || check.buildId === binding.buildId)
      && check.artifactDigest === binding.artifactDigest && check.purpose === binding.purpose
      && check.deviceProfile === binding.deviceProfile && check.policyVersion === binding.policyVersion
      && Date.parse(check.checkedAt) <= now.getTime() && now.getTime() < Date.parse(check.expiresAt)
      && receiptDigest === sha256Hex(bytes) && authentic(publicKey, bytes, signature);
  } catch {
    return false;
  }
}
