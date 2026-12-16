import {
  isConsoleErrorWaived, resolveFastSmokeViewport, resolvePlayabilityStatus,
  type BootObservation, type PlaytestEvidence, type PlaytestProfile,
} from "@pressmake/protocol";

export interface CreatorBinding {
  projectId: string;
  revision: number;
  sourceRev: string;
  artifactSourceRev: string;
  artifactDigestHex: string;
  evidenceId: string;
  evidenceHash: string;
  policyHash: string;
  checkerVersion: number;
  testSuiteVersion: string;
  seed: number;
  startSceneId: string;
  suiteHash: string | null;
}

export interface CreatorCheck {
  checkId: string;
  binding: CreatorBinding;
  status: "started" | "passed" | "failed";
  failureStage?: "suite";
  createdAt: string;
  boot?: { attemptId: string; observation: BootObservation };
  additionalBoots?: Array<{ attemptId: string; observation: BootObservation }>;
  suite?: { evidenceId: string; compilationReceiptId: string };
}

export interface CreatorProof {
  binding: CreatorBinding;
  casVersion: number;
  latestDigest: string | null;
  latestSeal: string | null;
  suiteEvidenceId: string | null;
}

// An unscoped exception may have happened after start or in another viewport.
// A menu-only observation cannot supersede it. Require a clean full run first.
export function hasKnownRuntimeFailure(ev: PlaytestEvidence, profile: PlaytestProfile): boolean {
  return ev.pageErrors.length > 0 || ev.consoleErrors.length > 0 ||
    ev.waivedConsoleErrors.some((message) => !isConsoleErrorWaived(message, profile.waivedConsolePatterns)) ||
    Boolean(ev.gpuCapabilityProbe?.deviceLostCount) ||
    Boolean(ev.terminalEvidence?.some((run) => run.pageErrorCount > 0 || run.consoleErrorCount > 0)) ||
    ev.assertions.some((item) => item.id === "boot_no_errors" && !item.passed &&
      !profile.viewports.some((vp) => vp.id === item.viewportId));
}

export function requiredBootViewports(ev: PlaytestEvidence, profile: PlaytestProfile) {
  const primary = resolveFastSmokeViewport(profile);
  return [primary, ...profile.viewports.filter((vp) => vp.id !== primary.id && ev.assertions.some(
    (item) => item.id === "boot_no_errors" && !item.passed && item.viewportId === vp.id))];
}

/** Pure boot policy only. The ledger verifies ownership, PNG bytes and freshness separately. */
export function evaluateCreatorBoot(
  ev: PlaytestEvidence | BootObservation,
  profile: PlaytestProfile,
  expected: Pick<CreatorBinding, "artifactDigestHex" | "testSuiteVersion" | "seed" | "startSceneId">,
): boolean {
  if (ev.artifactDigestHex !== expected.artifactDigestHex ||
      ev.testSuiteVersion !== expected.testSuiteVersion ||
      ev.seed !== expected.seed || ev.startSceneId !== expected.startSceneId ||
      (profile.requiresPressMakeHook && !ev.hookDetected) ||
      ev.pageErrors.length || ev.consoleErrors.length ||
      ev.waivedConsoleErrors.some((message) => !isConsoleErrorWaived(message, profile.waivedConsolePatterns))) return false;
  const smoke = resolveFastSmokeViewport(profile);
  const observation = "environment" in ev;
  const environments = observation ? [ev.environment] : ev.environments;
  const required = observation || ev.verificationLevel === "boot_smoke_only" ? [smoke] : profile.viewports;
  if (!required.length || !required.every((vp) => {
    const matching = environments.filter((env) => env.viewportId === vp.id);
    const env = matching[0];
    return matching.length === 1 && env && env.viewportWidth === vp.width && env.viewportHeight === vp.height &&
      (!profile.requiresWebGL || env.webgl2Available) && (!profile.requireHardware3D || env.renderMode === "hardware");
  })) return false;
  if (observation) {
    return ev.navigationSucceeded && ev.sceneMatched && ev.rendered && !ev.contextLost &&
      !ev.missingAssets.length && Boolean(ev.screenshotPath && ev.screenshotSha256Hex);
  }
  if (ev.assertions.some((item) => item.id === "boot_no_errors" && !item.passed)) return false;
  if (!ev.promotable || resolvePlayabilityStatus(ev) === "failed" || hasKnownRuntimeFailure(ev, profile)) return false;
  if (!required.every((vp) => ev.assertions.some((a) =>
    a.viewportId === vp.id && a.id === "boot_no_errors" && a.passed && a.mandatory))) return false;
  if (ev.verificationLevel === "gameplay_verified") return true;
  const frame = ev.assertions.find((a) => a.viewportId === smoke.id && a.id === "fast_smoke_render");
  return ev.verificationLevel === "boot_smoke_only" && ev.smokePromotionAuthorized === true &&
    Boolean(frame?.passed && frame.mandatory && frame.screenshotPath && frame.screenshotSha256Hex &&
      ev.contactSheetPaths.includes(frame.screenshotPath));
}
