import { candidateShots, type CandidateTargets } from "./author-shots.js";
import { experienceReviewOptions, reviewMatchesRequest } from "./experience-review.js";
import { surfaceFeedback, surfaceNotes } from "./surface-feedback.js";
import { hasDesktopControlEvidence } from "./first-control-preview.js";
import { mediaBlocked, directionFeedback, formatExperienceProbeSchemaHint, lightingGaps, requiresRealisticLighting, summarizeGameplayRule } from "@pressmake/protocol";
import { resolveHealthyTempDir, sanitizeLocalPathsForStorage } from "@pressmake/core";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  GpuCapabilityProbeSchema,
  PlaytestEvidenceSchema,
  reviewManifestForEvidence,
  UI_CRAFT_REPORT_VERSION,
  ViewportIdSchema,
  VisualCriticVerdictSchema,
  canonicalJson,
  collectUiCraftFindings,
  evaluatePromotionGate,
  evaluateVisualCriticGate,
  hasCompleteFightingUiCraftFrames,
  isValidSha256Hex,
  isVisuallyDeliverable,
  resolveCanonicalUiCraftReport,
  resolveVisualGateMode,
  type BriefFidelityPolicy,
  type GpuCapabilityProbe,
  type ExperienceReviewRequest,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type QualityAssessment,
  type UiCraftFinding,
  type UiCraftFrame,
  type UiCraftMeasurement,
  type UiCraftReport,
  type UiCraftViewportReport,
  type ViewportId,
  type VisualCriticVerdict,
  type VisualReviewEvidenceManifest,
  type WorldThemeId,
} from "@pressmake/protocol";
import {
  TurnOrchestrator,
  assertNoSymlinkPath,
  buildPlaytestProfileWithDesignProbes,
  isOutsideRoot,
  openVerifiedRegularFile,
  readDesignConstraintsFromSourceRev,
  readPlaytestFailedFrames,
  type PlaytestExecutor,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { createDeterministicStudioSession } from "../../project-lifecycle.js";
import {
  RunFullShipVerificationRequestSchema,
  type RunFullShipVerificationRequest,
  type RunFullShipVerificationRpcResult,
} from "../../rpc.js";
import type {
  BuiltInteractiveCandidate,
  CachedVerifiedCandidatePlaytest,
  StudioCandidatePlaytestResult,
  StudioHostOpsContext,
} from "../types.js";
import {
  SHARED_SHIP_ASSERTION_ID,
  VERIFICATION_SUITE_REL_PATH,
  runHostSharedVerificationIfDeclared,
  type HostSharedVerificationResult,
} from "../../verification/host-verification-bridge.js";
import { computeVisualReviewEvidenceManifestHash } from "../../verification/visual-critic.js";
import { independentRead } from "../../verification/independent-read.js";
import {
  buildCandidateInspectionOp,
  candidateBehavior,
  extractCandidatePlaytestUiLayoutHints,
} from "./candidate-build.js";
import { currentEditBase, editBaseline, editReplayFeedback } from "./edit-replay.js";

// Failure text alone omits the successful viewport. Only report a stall for
// a completed differential against idle at matched ticks. Failed setup, early
// telemetry loss or a missing control cannot establish a state comparison.
export function replayComparison(evidence: Pick<PlaytestEvidence,
  "assertions" | "pageErrors" | "consoleErrors" | "verificationTrack">) {
  if (evidence.verificationTrack !== "full_gate") return null;
  function response(device: "desktop" | "mobile") {
    const rows = evidence.assertions.filter(a => a.viewportId === device);
    const input = rows.filter(a => a.id === "real_input_moves_player");
    const action = rows.filter(a => a.id === "representative_action_replayed");
    if (input.length !== 1 || action.length !== 1 || !input[0]?.mandatory || !action[0]?.mandatory) return;
    if (input[0].passed && action[0].passed) return "changed";
    if (!input[0].passed && !action[0].passed &&
        /^Real (?:interactive|pointer\/touch) input produced zero observable phase, scene, object, metric, or event divergence across [1-9]\d* matched post-input tick\(s\)$/.test(input[0].message ?? "")) {
      return "stalled";
    }
  }
  const desk = response("desktop"), mobile = response("mobile");
  if (!desk || !mobile || desk === mobile) return null;
  const stalled = desk === "stalled" ? "desktop" as const : "mobile" as const;
  const prefix = "[" + stalled + "] ";
  return {
    stalled,
    missingAsset: evidence.consoleErrors.some(error => error.startsWith(prefix + "[MISSING_ASSET:")),
    runtimeError: evidence.pageErrors.some(error => error.startsWith(prefix) &&
      /^(?:Uncaught )?(?:TypeError|ReferenceError):/.test(error.slice(prefix.length))),
  };
}

export function candidateFrameTimings(evidence: Pick<PlaytestEvidence, "environments">) {
  return evidence.environments.map(env => ({
    viewport: env.viewportId, width: env.viewportWidth, height: env.viewportHeight,
    backend: env.gameplayCanvasBackend ?? env.gpuBackend, renderMode: env.renderMode,
    frameTiming: env.frameTiming ?? null,
    idleCadence: env.frameCadence ?? null, actionCadence: env.actionFrameCadence ?? null,
  }));
}

export function buildBriefFidelityChecklist(params: {
  creatorRequest?: string;
  engineId?: ProjectMeta["engineId"];
  worldTheme?: WorldThemeId;
  briefFidelityPolicy?: BriefFidelityPolicy;
  directorVerificationChecklist?: readonly string[];
}): string[] {
  const directorChecks = (params.directorVerificationChecklist ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const hasBaseSignals = Boolean(params.creatorRequest || params.worldTheme || params.briefFidelityPolicy);
  if (!hasBaseSignals && directorChecks.length === 0) return [];
  const briefExcerpt = params.creatorRequest
    ? ` (${params.creatorRequest.trim().slice(0, 140)})`
    : "";
  const items: string[] = [];
  if (params.briefFidelityPolicy?.requiresVisibleDriver) {
    items.push(
      `Visible driver/character match${briefExcerpt}: verify menu & gameplay chase view show the requested driver cleanly (no unwanted species swap or occluded driver).`,
    );
  } else if (params.creatorRequest) {
    items.push(
      `Primary subject & fantasy match${briefExcerpt}: verify the main player subject and visual style match the creator's request.`,
    );
  }
  if (params.worldTheme) {
    const coastalNote = params.briefFidelityPolicy?.excludeCoastalKit
      ? " (no off-brief coastal villas or gritty dark asphalt on non-coastal circuits)"
      : "";
    items.push(
      `World theme & surface match ("${params.worldTheme}"): verify scenery & surface materials match the brief${coastalNote}.`,
    );
  }
  if (params.briefFidelityPolicy?.requiresCohesiveFleet) {
    items.push(
      "Player-vs-opponent visual cohesion: verify player and rivals share GLB/material craft with distinct livery readability (no primitive-blob rivals).",
    );
  }
  if (hasBaseSignals) {
    items.push(
      "Core mechanic/feel & HUD readability: verify real controls, responsive gameplay feedback, and clean framing without overlapping HUD text or clipped subjects.",
    );
  }
  const seen = new Set(items.map((line) => line.toLowerCase()));
  for (const check of directorChecks) {
    const key = check.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      items.push(check);
    }
  }
  return items.map((line, index) => `${index + 1}. ${line}`);
}

export function canonicalProfileFingerprint(profile: PlaytestProfile): string {
  return canonicalJson(JSON.parse(JSON.stringify(profile)));
}

function sanitizeUiCraftPromptFragment(text: string, maxLen: number): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function formatUiCraftFindingLine(finding: UiCraftFinding): string {
  const target = sanitizeUiCraftPromptFragment(finding.target, 80);
  const message = sanitizeUiCraftPromptFragment(finding.message, 220);
  const frameRef = finding.screenshotRef
    ? ` frame="${sanitizeUiCraftPromptFragment(finding.screenshotRef, 160)}"`
    : "";
  return (
    `[${finding.viewportId}/${finding.phase}/${finding.code}/${finding.severity}] ` +
    `target="${target}"${frameRef}: ${message}`
  );
}

export function extractCandidatePlaytestUiCraftHints(
  evidence: Pick<PlaytestEvidence, "artifactDigestHex" | "uiCraft" | "visualAssessment">,
  expectedArtifactDigestHex = evidence.artifactDigestHex,
): {
  uiCraft?: UiCraftReport;
  failingFindings: UiCraftFinding[];
  checklistLines: string[];
  summaryNote?: string;
} {
  const uiCraft = resolveCanonicalUiCraftReport(evidence, {
    expectedArtifactDigestHex,
  });
  if (uiCraft === null) {
    const summaryNote = "UI Craft reports disagree. Rerun Playtest to verify the UI Craft evidence.";
    return { failingFindings: [], checklistLines: [summaryNote], summaryNote };
  }
  if (!uiCraft) {
    return { failingFindings: [], checklistLines: [] };
  }
  const allFindings = collectUiCraftFindings(uiCraft);
  const isFailingReport =
    uiCraft.verdict === "fix_first" ||
    (uiCraft.profile === "fighting-ui-v1" && (uiCraft.status !== "measured" || uiCraft.verdict !== "pass"));
  const blockingFindings = allFindings.filter(
    (f) => f.severity === "blocking" && (isFailingReport || f.confidence === "confirmed"),
  );
  const failingFindings = (
    blockingFindings.length > 0
      ? blockingFindings
      : isFailingReport
        ? allFindings
        : []
  ).slice(0, 5);

  const missingViewports = isFailingReport
    ? uiCraft.viewports
        .filter((vp) => vp.status !== "measured")
        .map((vp) => `${vp.viewportId}/${vp.phase}(${vp.status})`)
    : [];

  if (!isFailingReport && failingFindings.length === 0) {
    return { uiCraft, failingFindings: [], checklistLines: [] };
  }

  const checklistLines: string[] = [];
  for (const finding of failingFindings) {
    checklistLines.push(`UI Craft Fix (${uiCraft.profile}): ${formatUiCraftFindingLine(finding)}`);
  }
  if (missingViewports.length > 0 || (isFailingReport && failingFindings.length === 0)) {
    const notice = uiCraft.noticeZh ?? (uiCraft.status !== "measured" ? "游戏界面未核验" : "游戏界面待调整");
    const detail =
      missingViewports.length > 0
        ? `missing measured capture for ${missingViewports.join(", ")}`
        : `status=${uiCraft.status}, verdict=${uiCraft.verdict}`;
    checklistLines.push(`UI Craft Verification (${uiCraft.profile}): ${notice} — ${detail}`);
  }

  const topSummaryParts = failingFindings.slice(0, 3).map(formatUiCraftFindingLine);
  if (topSummaryParts.length === 0 && (missingViewports.length > 0 || isFailingReport)) {
    const notice = uiCraft.noticeZh ?? "游戏界面未核验";
    topSummaryParts.push(
      missingViewports.length > 0
        ? `${notice} (${missingViewports.join(", ")})`
        : `${notice} (status=${uiCraft.status})`,
    );
  }
  const summaryNote =
    topSummaryParts.length > 0
      ? `UI craft (${uiCraft.profile}/${uiCraft.verdict}): ${topSummaryParts.join("; ")}`
      : undefined;

  return {
    uiCraft,
    failingFindings,
    checklistLines,
    ...(summaryNote ? { summaryNote } : {}),
  };
}

function parseProfileFromFingerprint(fingerprint: string | undefined): Partial<PlaytestProfile> | null {
  if (!fingerprint || !fingerprint.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(fingerprint) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Partial<PlaytestProfile>;
    }
  } catch {
    // Non-JSON fingerprint in synthetic fixtures
  }
  return null;
}

function isStrictSubpath(parentAbs: string, childAbs: string): string | null {
  const rel = path.relative(parentAbs, childAbs);
  return rel && !isOutsideRoot(rel) ? rel : null;
}

const reviewMatchesSource: (ev: PlaytestEvidence, request?: ExperienceReviewRequest, sourceRev?: string) =>
  boolean = reviewMatchesRequest;

type ReviewMedia = { path: string; sha256Hex: string };
function actionEvidence(ev: PlaytestEvidence) {
  type Replay = { actions?: { action: string; viewportId: string; status: string; reason: string;
    frames: (ReviewMedia & { crop?: ReviewMedia | undefined })[] }[] };
  return (ev.experienceReview as Replay | undefined)?.actions ?? [];
}

export async function relocateVerifiedPlaytestEvidence(
  cached: CachedVerifiedCandidatePlaytest,
  targetEvidenceOutDir: string,
  targetEvidenceBaseDir: string,
  options?: { profile?: PlaytestProfile; sourceRev?: string; signal?: AbortSignal; currentReview?: () => ExperienceReviewRequest | undefined },
): Promise<PlaytestEvidence | null> {
  try {
    const ev = structuredClone(cached.evidence);
    if (
      ev.artifactDigestHex !== cached.artifactDigestHex ||
      ev.seed !== cached.seed ||
      ev.startSceneId !== cached.startSceneId ||
      ev.testSuiteVersion !== cached.testSuiteVersion
    ) {
      return null;
    }

    const resolvedCacheEvDir = path.resolve(cached.evidenceDir);
    const resolvedCacheBaseDir = path.resolve(cached.evidenceBaseDir);
    const resolvedOrigEvDir = path.resolve(cached.origEvidenceDir);
    const resolvedTargetOutDir = path.resolve(targetEvidenceOutDir);
    const resolvedTargetBaseDir = path.resolve(targetEvidenceBaseDir);
    if (!isStrictSubpath(resolvedTargetBaseDir, resolvedTargetOutDir)) return null;

    await assertNoSymlinkPath(resolvedCacheEvDir, { leaf: "directory" });
    const realCacheEvDir = await realpath(resolvedCacheEvDir);
    const realOrigEvDir = await assertNoSymlinkPath(resolvedOrigEvDir, { leaf: "directory" })
      .then(() => realpath(resolvedOrigEvDir))
      .catch(() => null);

    const copiedPaths = new Map<string, string>();
    const copiedHashes = new Map<string, string>();
    const pendingWrites = new Map<string, Buffer>();

    const resolveCachedSource = (rawPath: string): { srcAbs: string; relInEvDir: string } | null => {
      if (!rawPath || typeof rawPath !== "string") return null;
      if (rawPath !== rawPath.trim() || /[\0\r\n]/.test(rawPath)) return null;
      const normalizedSlashes = rawPath.replace(/\\/g, "/");
      if (normalizedSlashes.startsWith("//") || normalizedSlashes.split("/").some((part) => part.trimEnd() === "..")) {
        return null;
      }
      if (!path.isAbsolute(rawPath) && /^[a-zA-Z]:/.test(rawPath)) return null;

      let relInEvDir: string | null = null;
      if (path.isAbsolute(rawPath)) {
        const resolvedRaw = path.resolve(rawPath);
        relInEvDir =
          isStrictSubpath(resolvedOrigEvDir, resolvedRaw) ??
          (realOrigEvDir ? isStrictSubpath(realOrigEvDir, resolvedRaw) : null) ??
          isStrictSubpath(resolvedCacheEvDir, resolvedRaw) ??
          isStrictSubpath(realCacheEvDir, resolvedRaw);
      } else {
        if (rawPath.includes("\\")) return null;
        const fromBase = path.resolve(resolvedCacheBaseDir, rawPath);
        const relFromBase = isStrictSubpath(resolvedCacheEvDir, fromBase);
        if (relFromBase) {
          relInEvDir = relFromBase;
        } else if (resolvedCacheBaseDir !== resolvedCacheEvDir) {
          const fromEvDir = path.resolve(resolvedCacheEvDir, rawPath);
          relInEvDir = isStrictSubpath(resolvedCacheEvDir, fromEvDir);
        }
      }
      if (!relInEvDir) return null;
      const srcAbs = path.resolve(resolvedCacheEvDir, relInEvDir);
      const verifyRel = isStrictSubpath(resolvedCacheEvDir, srcAbs);
      if (!verifyRel || verifyRel.split(path.sep).join("/").includes("\\")) return null;
      return { srcAbs, relInEvDir: verifyRel };
    };

    const relocateFile = async (
      rawPath: string,
      expectedSha256Hex?: string,
    ): Promise<string | null> => {
      const located = resolveCachedSource(rawPath);
      if (!located) return null;
      if (expectedSha256Hex !== undefined && !isValidSha256Hex(expectedSha256Hex)) {
        return null;
      }
      const existingStored = copiedPaths.get(located.srcAbs);
      if (existingStored !== undefined) {
        if (expectedSha256Hex && copiedHashes.get(located.srcAbs) !== expectedSha256Hex) {
          return null;
        }
        return existingStored;
      }
      const destAbs = path.resolve(resolvedTargetOutDir, located.relInEvDir);
      if (!isStrictSubpath(resolvedTargetOutDir, destAbs)) {
        return null;
      }
      const file = await openVerifiedRegularFile(located.srcAbs);
      let bytes: Buffer;
      try {
        if (!isStrictSubpath(realCacheEvDir, await realpath(located.srcAbs))) return null;
        bytes = await file.readFile();
      } finally {
        await file.close();
      }
      const actualHash = sha256Hex(bytes);
      if (expectedSha256Hex && actualHash !== expectedSha256Hex) {
        return null;
      }
      const relToBase = isStrictSubpath(resolvedTargetBaseDir, destAbs);
      if (!relToBase) {
        return null;
      }
      const storedPosix = relToBase.split(path.sep).join("/");
      pendingWrites.set(located.relInEvDir, bytes);
      copiedPaths.set(located.srcAbs, storedPosix);
      copiedHashes.set(located.srcAbs, actualHash);
      return storedPosix;
    };

    // Replay media has the same immutable relocation and publication boundary as the action frames.
    if (!reviewMatchesSource(ev, options?.currentReview?.(), options?.sourceRev)) return null;
    if (ev.experienceReview) {
      for (const run of actionEvidence(ev)) {
        for (const frame of run.frames) {
          for (const ref of [frame, frame.crop]) {
            if (!ref) continue;
            const destination = await relocateFile(ref.path, ref.sha256Hex);
            if (!destination) return null;
            ref.path = destination;
          }
        }
      }
      for (const view of ev.experienceReview.views) {
        for (const track of view.audio.tracks) {
          const destination = await relocateFile(track.path, track.sha256Hex);
          if (!destination) return null;
          track.path = destination;
        }
        for (const frame of view.frames) {
          for (const ref of [frame, frame.crop]) {
            if (!ref) continue;
            const destination = await relocateFile(ref.path, ref.sha256Hex);
            if (!destination) return null;
            ref.path = destination;
          }
        }
      }
    }
    const nextContactSheets: string[] = [];
    for (const p of ev.contactSheetPaths) {
      const relocated = await relocateFile(p);
      if (!relocated) return null;
      nextContactSheets.push(relocated);
    }

    const nextAssertions = [];
    for (const a of ev.assertions) {
      if (a.screenshotPath) {
        const relocated = await relocateFile(a.screenshotPath, a.screenshotSha256Hex);
        if (!relocated) return null;
        nextAssertions.push({ ...a, screenshotPath: relocated });
      } else {
        nextAssertions.push(a);
      }
    }

    const nextTerminalEvidence = [];
    for (const run of ev.terminalEvidence ?? []) {
      if (!run.beforeScreenshotPath || !run.beforeScreenshotSha256Hex ||
          !run.outcomeScreenshotPath || !run.outcomeScreenshotSha256Hex ||
          !run.postRestartScreenshotPath || !run.postRestartScreenshotSha256Hex) return null;
      const before = await relocateFile(run.beforeScreenshotPath, run.beforeScreenshotSha256Hex);
      const outcome = await relocateFile(run.outcomeScreenshotPath, run.outcomeScreenshotSha256Hex);
      const restart = await relocateFile(run.postRestartScreenshotPath, run.postRestartScreenshotSha256Hex);
      if (!before || !outcome || !restart) return null;
      nextTerminalEvidence.push({
        ...run,
        beforeScreenshotPath: before,
        outcomeScreenshotPath: outcome,
        postRestartScreenshotPath: restart,
      });
    }

    let nextTracePath = ev.tracePath;
    if (ev.tracePath) {
      const relocated = await relocateFile(ev.tracePath);
      if (!relocated) return null;
      nextTracePath = relocated;
    }

    let nextQualityAssessment = ev.qualityAssessment;
    if (ev.qualityAssessment?.uiLayoutFixHints) {
      const nextHints = [];
      for (const hint of ev.qualityAssessment.uiLayoutFixHints) {
        if (hint.screenshotRef) {
          const relocated = await relocateFile(hint.screenshotRef);
          if (!relocated) return null;
          nextHints.push({ ...hint, screenshotRef: relocated });
        } else {
          nextHints.push(hint);
        }
      }
      nextQualityAssessment = {
        ...ev.qualityAssessment,
        uiLayoutFixHints: nextHints,
      };
    }

    let nextUiLayoutAudit = ev.uiLayoutAudit;
    if (ev.uiLayoutAudit) {
      const relocatedAudits = [];
      for (const audit of ev.uiLayoutAudit) {
        if (audit.screenshotRef) {
          const relocated = await relocateFile(audit.screenshotRef);
          if (!relocated) return null;
          relocatedAudits.push({ ...audit, screenshotRef: relocated });
        } else {
          relocatedAudits.push(audit);
        }
      }
      nextUiLayoutAudit = relocatedAudits;
    }

    let nextVisualAssessment = ev.visualAssessment;
    if (ev.visualAssessment?.viewportEvidence) {
      const nextViewportEvidence = [];
      for (const vp of ev.visualAssessment.viewportEvidence) {
        const nextVp = { ...vp };
        if (vp.playing) {
          const relocated = await relocateFile(vp.playing.path, vp.playing.sha256Hex);
          if (!relocated) return null;
          nextVp.playing = { ...vp.playing, path: relocated };
        }
        if (vp.action) {
          const relocated = await relocateFile(vp.action.path, vp.action.sha256Hex);
          if (!relocated) return null;
          nextVp.action = { ...vp.action, path: relocated };
        }
        nextViewportEvidence.push(nextVp);
      }
      nextVisualAssessment = {
        ...ev.visualAssessment,
        viewportEvidence: nextViewportEvidence,
      };
    }

    const activeProfile = options?.profile ?? parseProfileFromFingerprint(cached.profileFingerprint);
    const canonicalUiCraft = resolveCanonicalUiCraftReport(ev, {
      expectedArtifactDigestHex: cached.artifactDigestHex,
    });
    if (canonicalUiCraft === null || (!canonicalUiCraft && (ev.visualAssessment?.uiCraft || ev.uiCraft))) return null;

    const requiresFightingUiCraft =
      activeProfile?.uiCraftProfile === "fighting-ui-v1" ||
      canonicalUiCraft?.profile === "fighting-ui-v1";

    if (requiresFightingUiCraft) {
      const allUiCraftFindings = collectUiCraftFindings(canonicalUiCraft);
      const hasBlockingConfirmed = allUiCraftFindings.some(
        (f) => f.severity === "blocking" && f.confidence === "confirmed",
      );
      if (
        !canonicalUiCraft ||
        canonicalUiCraft.policyVersion !== UI_CRAFT_REPORT_VERSION ||
        canonicalUiCraft.profile !== "fighting-ui-v1" ||
        canonicalUiCraft.artifactDigestHex !== cached.artifactDigestHex ||
        canonicalUiCraft.status !== "measured" ||
        canonicalUiCraft.verdict !== "pass" ||
        hasBlockingConfirmed
      ) {
        return null;
      }
    }

    let relocatedUiCraft: UiCraftReport | undefined;
    if (canonicalUiCraft) {
      const relocateUiCraftFinding = async (
        finding: UiCraftFinding,
      ): Promise<UiCraftFinding | null> => {
        if (!finding.screenshotRef) return finding;
        const relocated = await relocateFile(finding.screenshotRef, finding.screenshotSha256Hex);
        if (!relocated) return null;
        return { ...finding, screenshotRef: relocated };
      };

      const nextViewports: UiCraftViewportReport[] = [];
      for (const vpReport of canonicalUiCraft.viewports) {
        let nextFrames: UiCraftFrame[] | undefined;
        if (vpReport.frames) {
          nextFrames = [];
          for (const frame of vpReport.frames) {
            const relocated = await relocateFile(frame.path, frame.sha256Hex);
            if (!relocated) return null;
            nextFrames.push({ ...frame, path: relocated });
          }
        }
        let nextMeasurements: UiCraftMeasurement[] | undefined;
        if (vpReport.measurements) {
          nextMeasurements = [];
          for (const measurement of vpReport.measurements) {
            if (measurement.screenshotRef) {
              const relocated = await relocateFile(measurement.screenshotRef, measurement.screenshotSha256Hex);
              if (!relocated) return null;
              nextMeasurements.push({ ...measurement, screenshotRef: relocated });
            } else {
              nextMeasurements.push(measurement);
            }
          }
        }
        const nextVpFindings: UiCraftFinding[] = [];
        for (const finding of vpReport.findings) {
          const relocated = await relocateUiCraftFinding(finding);
          if (!relocated) return null;
          nextVpFindings.push(relocated);
        }
        nextViewports.push({
          ...vpReport,
          findings: nextVpFindings,
          ...(nextFrames ? { frames: nextFrames } : {}),
          ...(nextMeasurements ? { measurements: nextMeasurements } : {}),
        });
      }

      const nextTopFindings: UiCraftFinding[] = [];
      for (const finding of canonicalUiCraft.findings) {
        const relocated = await relocateUiCraftFinding(finding);
        if (!relocated) return null;
        nextTopFindings.push(relocated);
      }

      relocatedUiCraft = {
        ...canonicalUiCraft,
        viewports: nextViewports,
        findings: nextTopFindings,
      };
    }

    if (requiresFightingUiCraft) {
      const requiredViewports = activeProfile?.viewports?.length
        ? activeProfile.viewports.map((vp) => vp.id)
        : ev.environments.map((env) => env.viewportId);
      if (!hasCompleteFightingUiCraftFrames(relocatedUiCraft, requiredViewports, {
        seed: cached.seed,
        startSceneId: cached.startSceneId,
        requireV2Measurements: true,
        ...(activeProfile ? { profile: activeProfile } : {}),
      })) return null;
    }

    if (nextVisualAssessment && relocatedUiCraft) {
      nextVisualAssessment = { ...nextVisualAssessment, uiCraft: relocatedUiCraft };
    }

    const relocateVisualReviewManifest = async (
      manifest: VisualReviewEvidenceManifest,
    ): Promise<VisualReviewEvidenceManifest | null> => {
      if (manifest.artifactDigestHex !== ev.artifactDigestHex) return null;
      const nextFrames: VisualReviewEvidenceManifest["frames"] = [];
      for (const frame of manifest.frames) {
        if (!isValidSha256Hex(frame.sha256Hex)) return null;
        const relocated = await relocateFile(frame.relPath, frame.sha256Hex);
        if (!relocated) return null;
        nextFrames.push({ ...frame, relPath: relocated });
      }
      let nextShortClipRef = manifest.shortClipRef;
      if (manifest.shortClipRef !== undefined) {
        if (!manifest.shortClipSha256Hex || !isValidSha256Hex(manifest.shortClipSha256Hex)) {
          return null;
        }
        const relocatedClip = await relocateFile(manifest.shortClipRef, manifest.shortClipSha256Hex);
        if (!relocatedClip) return null;
        nextShortClipRef = relocatedClip;
      }
      return {
        ...manifest,
        frames: nextFrames,
        ...(nextShortClipRef !== undefined ? { shortClipRef: nextShortClipRef } : {}),
      };
    };

    const captures = ev.visualReviewManifests;
    const nextCaptures: VisualReviewEvidenceManifest[] = [];
    if (captures) {
      if (!reviewManifestForEvidence(ev, true)) return null;
      for (const capture of captures) {
        const env = ev.environments.find(e => e.viewportId === capture.viewport.id);
        if (env?.viewportWidth !== capture.viewport.width || env.viewportHeight !== capture.viewport.height) return null;
        const moved = await relocateVisualReviewManifest(capture);
        if (!moved) return null;
        nextCaptures.push(moved);
        if (moved.viewport.id !== "desktop") {
          pendingWrites.set(`visual-review-manifest-${moved.viewport.id}.json`,
            Buffer.from(JSON.stringify(moved, null, 2), "utf8"));
        }
      }
    }
    let nextVisualReviewEvidence: VisualReviewEvidenceManifest | undefined;
    if (ev.visualReviewEvidence) {
      const relocated = await relocateVisualReviewManifest(ev.visualReviewEvidence);
      if (!relocated) return null;
      nextVisualReviewEvidence = relocated;
    }

    if (nextVisualAssessment?.visualReviewEvidence) {
      const relocatedVaManifest = await relocateVisualReviewManifest(nextVisualAssessment.visualReviewEvidence);
      if (!relocatedVaManifest) return null;
      nextVisualAssessment = { ...nextVisualAssessment, visualReviewEvidence: relocatedVaManifest };
      if (!nextVisualReviewEvidence) {
        nextVisualReviewEvidence = relocatedVaManifest;
      }
    } else if (nextVisualAssessment && nextVisualReviewEvidence) {
      nextVisualAssessment = { ...nextVisualAssessment, visualReviewEvidence: nextVisualReviewEvidence };
    }

    if (nextVisualReviewEvidence) {
      pendingWrites.set(
        "visual-review-manifest.json",
        Buffer.from(JSON.stringify(nextVisualReviewEvidence, null, 2), "utf8"),
      );
    }

    let nextVisualCriticVerdict: VisualCriticVerdict | undefined;
    if (ev.visualCriticVerdict !== undefined) {
      const verdictParsed = VisualCriticVerdictSchema.safeParse(ev.visualCriticVerdict);
      if (!verdictParsed.success) return null;
      const verdict = verdictParsed.data;
      if (
        (verdict.coverage && verdict.coverage.sourceRev !== options?.sourceRev) ||
        verdict.artifactDigestHex !== ev.artifactDigestHex ||
        verdict.artifactDigestHex !== cached.artifactDigestHex
      ) {
        return null;
      }
      const sourceManifest = reviewManifestForEvidence(ev);
      if (sourceManifest) {
        const expectedContentHash = computeVisualReviewEvidenceManifestHash(sourceManifest);
        const expectedRawHash = sha256Hex(canonicalJson(sourceManifest));
        if (
          verdict.evidenceManifestHash !== expectedContentHash &&
          verdict.evidenceManifestHash !== expectedRawHash
        ) {
          return null;
        }
      }
      if (verdict.decision === "visual_passed" && !evaluateVisualCriticGate(verdict).passed) {
        return null;
      }
      nextVisualCriticVerdict = verdict;
    }

    let nextGpuCapabilityProbe: GpuCapabilityProbe | undefined;
    if (ev.gpuCapabilityProbe !== undefined) {
      const probeParsed = GpuCapabilityProbeSchema.safeParse(ev.gpuCapabilityProbe);
      if (!probeParsed.success) return null;
      nextGpuCapabilityProbe = probeParsed.data;
    }

    const candidate = {
      ...ev,
      evidenceId: `ev-${randomUUID().slice(0, 12)}`,
      assertions: nextAssertions,
      contactSheetPaths: nextContactSheets,
      ...(nextTerminalEvidence.length ? { terminalEvidence: nextTerminalEvidence } : {}),
      ...(nextTracePath ? { tracePath: nextTracePath } : {}),
      ...(nextQualityAssessment ? { qualityAssessment: nextQualityAssessment } : {}),
      ...(nextUiLayoutAudit ? { uiLayoutAudit: nextUiLayoutAudit } : {}),
      ...(nextVisualAssessment ? { visualAssessment: nextVisualAssessment } : {}),
      ...(nextVisualReviewEvidence ? { visualReviewEvidence: nextVisualReviewEvidence } : {}),
      ...(captures ? { visualReviewManifests: nextCaptures } : {}),
      ...(nextVisualCriticVerdict ? { visualCriticVerdict: nextVisualCriticVerdict } : {}),
      ...(nextGpuCapabilityProbe ? { gpuCapabilityProbe: nextGpuCapabilityProbe } : {}),
      ...(relocatedUiCraft ? { uiCraft: relocatedUiCraft } : {}),
    };
    const parsed = PlaytestEvidenceSchema.parse(candidate);

    await assertNoSymlinkPath(resolvedTargetOutDir, { leaf: "directory", allowMissing: true });
    const targetParent = path.dirname(resolvedTargetOutDir);
    await mkdir(targetParent, { recursive: true });
    await assertNoSymlinkPath(targetParent, { leaf: "directory" });
    const realTargetParent = await realpath(targetParent);
    const realTargetBaseDir = await realpath(resolvedTargetBaseDir);
    if (realTargetParent !== realTargetBaseDir && !isStrictSubpath(realTargetBaseDir, realTargetParent)) return null;

    // Publish the whole attempt together so a failed copy leaves the formal run a clean destination.
    const stagedOutDir = await mkdtemp(path.join(realTargetParent, ".relocate-"));
    let published = false;
    try {
      for (const [relativePath, bytes] of pendingWrites) {
        const destAbs = path.join(stagedOutDir, relativePath);
        await mkdir(path.dirname(destAbs), { recursive: true });
        await writeFile(destAbs, bytes, { flag: "wx" });
      }
      await assertNoSymlinkPath(resolvedTargetOutDir, { leaf: "directory", allowMissing: true });
      if (await realpath(targetParent) !== realTargetParent) return null;
      options?.signal?.throwIfAborted();
      if (!reviewMatchesSource(ev, options?.currentReview?.(), options?.sourceRev)) return null;
      await rename(stagedOutDir, path.join(realTargetParent, path.basename(resolvedTargetOutDir)));
      published = true;
    } finally {
      if (!published) await rm(stagedOutDir, { recursive: true, force: true }).catch(() => {});
    }

    return parsed;
  } catch {
    return null;
  }
}

function collectFailedQualityGateReasons(quality: QualityAssessment): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  const failedRequiredChecks = quality.checks.filter((check) => check.required && !check.passed);
  const failedRequiredIds = new Set(failedRequiredChecks.map((check) => check.id));
  const coveredCheckIds = new Set<string>();
  for (const reason of quality.rejectionReasons) {
    const trimmed = reason.trim();
    if (!trimmed) continue;
    for (const id of failedRequiredIds) {
      if (trimmed.includes(`${id}:`) || trimmed.includes(id)) {
        coveredCheckIds.add(id);
      }
    }
    add(trimmed);
  }
  for (const check of failedRequiredChecks) {
    if (!coveredCheckIds.has(check.id)) {
      add(`${check.id}: ${check.detail}`);
    }
  }
  return out;
}

// Only project runs accepted by the full promotion gate. Keep the replay
// observations and image hashes, never local paths or free-form game output.
function terminalReview(evidence: PlaytestEvidence, sourceRev: string) {
  if (evidence.terminalPlaytest?.kind !== "finite" || !evidence.terminalEvidence?.length) return {};
  return { terminalEvidence: {
    artifactDigestHex: evidence.artifactDigestHex, sourceRev,
    contractDigestHex: sha256Hex(canonicalJson(evidence.terminalPlaytest)),
    seed: evidence.seed, sceneId: evidence.startSceneId,
    runs: evidence.terminalEvidence.map(({ beforeScreenshotPath, outcomeScreenshotPath,
      postRestartScreenshotPath, observableDetail, ...run }) => run),
  } };
}

export async function playtestCandidateWorkspaceOp(
  host: StudioHostOpsContext,
  params: {
    candidateWorkspaceDir: string;
    expectedCandidateSourceRev?: string;
    sealPreparedSource?: boolean;
    checkFirstControls?: boolean;
    authorTargets?: CandidateTargets;
    seed?: number;
    sceneId?: string;
    viewports?: readonly ViewportId[];
    turnToken?: string;
    privateCandidate?: boolean;
    geometryReference?: PlaytestEvidence;
    trustedCreatorRequest?: string;
    gameplayGuard?: (candidate: import("@pressmake/protocol").DesignConstraints) => void;
    probeRequired?: boolean;
    approvedDirectorChecklist?: readonly string[];
    signal?: AbortSignal;
    playtestOverride?: PlaytestExecutor;
    prepareSnapshot?: (workspaceDir: string) => Promise<void>;
    retainBootedCandidate?: (candidate: BuiltInteractiveCandidate) => boolean;
    onVerifiedEvidence?: (verified: {
      preparedSourceDigest: string;
      artifactDigestHex: string;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      testSuiteVersion: string;
      evidence: PlaytestEvidence;
      evidenceDir: string;
      evidenceBaseDir: string;
    }) => Promise<void> | void;
  },
): Promise<StudioCandidatePlaytestResult> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  params.signal?.throwIfAborted();
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!policy) throw new Error("Project has no trusted playtest policy");
  const baseProfile = policy.profile;
  const requiredViewportIds = baseProfile.viewports.map((v) => v.id);
  let selectedVps = baseProfile.viewports;
  if (params.viewports !== undefined) {
    if (!Array.isArray(params.viewports) || params.viewports.length === 0) {
      throw new Error("viewports must be a non-empty array; omit viewports to run the full trusted project profile");
    }
    const requestedSet = new Set<ViewportId>();
    for (const rawVp of params.viewports) {
      const parsedVp = ViewportIdSchema.safeParse(rawVp);
      if (!parsedVp.success) {
        throw new Error(
          `Invalid viewport "${String(rawVp)}"; expected one of: ${ViewportIdSchema.options.join(", ")}`,
        );
      }
      if (!requiredViewportIds.includes(parsedVp.data)) {
        throw new Error(
          `Viewport "${parsedVp.data}" is not required by this project's trusted playtest profile (${requiredViewportIds.join(", ")})`,
        );
      }
      requestedSet.add(parsedVp.data);
    }
    selectedVps = baseProfile.viewports.filter((v) => requestedSet.has(v.id));
  }
  const evaluatedViewportIds = selectedVps.map((v) => v.id);
  const missingViewportIds = requiredViewportIds.filter((id) => !evaluatedViewportIds.includes(id));
  const coveredAllBaseViewports = missingViewportIds.length === 0;
  const tmpBase = await mkdtemp(path.join(resolveHealthyTempDir(), "pm-inturn-pt-"));
  const evDir = path.join(tmpBase, "evidence");
  let retained = false;
  let playback: Promise<PlaytestEvidence> | undefined;
  try {
    const candidate = await buildCandidateInspectionOp(ctx, params.candidateWorkspaceDir, tmpBase, params.signal,
      params.prepareSnapshot, host.compilationCache, { ...params, inspectTuning: ctx.project.engineId !== "godot-4" });
    params.signal?.throwIfAborted();
    if ("errors" in candidate) {
      const errs = candidate.errors;
      return {
        ...(candidate.candidateSourceDigest ? { candidateSourceDigest: candidate.candidateSourceDigest } : {}),
        ...(candidate.preparedSourceDigest ? { preparedSourceDigest: candidate.preparedSourceDigest } : {}),
        ok: false,
        promotable: false,
        ...(coveredAllBaseViewports ? {} : { partial: true }),
        evaluatedViewports: evaluatedViewportIds,
        requiredViewports: requiredViewportIds,
        passedCount: 0,
        totalCount: errs.length,
        failedAssertions: errs,
        consoleErrors: [],
        summary: `Candidate validation failed: ${errs.join("; ")}`,
        screenshotDataUrls: [],
      };
    }
    const built = candidate.artifact;
    if (coveredAllBaseViewports) params.gameplayGuard?.(candidate.design);
    const normalizedBaseProfile = buildPlaytestProfileWithDesignProbes(
      { ...baseProfile, gameplayMode: baseProfile.gameplayMode ?? "action" },
      candidate.design,
    );
    const profile: PlaytestProfile = coveredAllBaseViewports
      ? normalizedBaseProfile
      : { ...normalizedBaseProfile, viewports: selectedVps };
    const usedSeed = params.seed ?? profile.defaultSeed;
    const usedSceneId = params.sceneId ?? profile.defaultSceneId;
    const runner = params.playtestOverride ?? host.playtest;
    const base = params.onVerifiedEvidence && !params.privateCandidate && !params.sealPreparedSource &&
      params.trustedCreatorRequest ? editBaseline(ctx) : undefined;
    const evidence = await independentRead(() => playback = runner.run({
      artifact: { ...built, builtFromSourceRev: candidate.preparedSourceDigest },
      profile,
      ...(coveredAllBaseViewports && (params.sealPreparedSource || (params.privateCandidate && params.onVerifiedEvidence) ||
          base || (candidate.design.playDirection && (params.privateCandidate || params.onVerifiedEvidence)))
        ? experienceReviewOptions(ctx, candidate.design, undefined, params.trustedCreatorRequest) : {}),
      seed: usedSeed,
      startSceneId: usedSceneId,
      evidenceOutputDir: evDir,
      evidenceBaseDir: tmpBase,
      ...(params.turnToken ? { turnToken: params.turnToken } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    }), params.signal);
    playback = undefined;
    params.signal?.throwIfAborted();
    if (evidence.artifactDigestHex !== built.artifactDigestHex) {
      throw new Error("Playtest evidence does not match the candidate artifact");
    }
    const gate = evaluatePromotionGate(evidence, profile, {
      artifactDigestHex: built.artifactDigestHex,
      testSuiteVersion: policy.expectedSuiteVersion,
      seed: usedSeed,
      startSceneId: usedSceneId,
    });
    const failedAssertions = evidence.assertions
      .filter((a) => !a.passed)
      .map((a) => `${a.name}: ${a.message ?? "failed"}`);
    const passedCount = evidence.assertions.filter((a) => a.passed).length;
    const pageErrors = evidence.pageErrors.slice(0, 10);
    const consoleErrors = evidence.consoleErrors.slice(0, 10);
    const isFastTweakTrack = evidence.verificationTrack === "fast_tweak";
    const fastTrackNotFullGate =
      isFastTweakTrack ||
      (evidence.needsFullShipCheck === true && !profile.allowSmokePromotion);
    const missingProbe = params.probeRequired && !candidate.design.experienceProbe;
    const subsetPromotable = evidence.promotable && gate.promotable && !fastTrackNotFullGate && !missingProbe;
    const promotable = coveredAllBaseViewports && subsetPromotable;
    const partialReason = !coveredAllBaseViewports
      ? `Partial diagnostic playtest (局部诊断，非可晋升): evaluated [${evaluatedViewportIds.join(", ")}], missing required viewports [${missingViewportIds.join(", ")}]. Omit viewports for full promotable verification.`
      : undefined;
    const matchedQualityAssessment =
      evidence.qualityAssessment &&
      evidence.artifactDigestHex === built.artifactDigestHex &&
      evidence.testSuiteVersion === runner.suiteVersion &&
      evidence.qualityAssessment.artifactDigestHex === built.artifactDigestHex &&
      evidence.qualityAssessment.suiteVersion === runner.suiteVersion &&
      evidence.qualityAssessment.suiteVersion === policy.expectedSuiteVersion
        ? evidence.qualityAssessment
        : undefined;
    const fullGateQualityReasons =
      !isFastTweakTrack &&
      evidence.verificationLevel !== "boot_smoke_only" &&
      !subsetPromotable &&
      matchedQualityAssessment
        ? collectFailedQualityGateReasons(matchedQualityAssessment)
        : [];
    const hasSpecificFailureCause =
      Boolean(missingProbe) ||
      failedAssertions.length > 0 ||
      pageErrors.length > 0 ||
      consoleErrors.length > 0 ||
      fullGateQualityReasons.length > 0 ||
      gate.reasons.some((reason) => reason !== "Verification level is failed");
    const shipCheckReason = !fastTrackNotFullGate
      ? undefined
      : isFastTweakTrack
        ? "Candidate playtest produced fast_tweak evidence instead of full_gate verification."
        : evidence.verificationLevel === "boot_smoke_only"
          ? "Candidate playtest produced boot_smoke_only evidence instead of full_gate verification."
          : !hasSpecificFailureCause
            ? "Candidate playtest verification remains incomplete (full_gate ship check did not complete)."
            : undefined;
    const effectiveGateReasons: string[] = [];
    const seenGateReasons = new Set<string>();
    const pushGateReason = (reason: string | undefined) => {
      const trimmed = reason?.trim();
      if (!trimmed || seenGateReasons.has(trimmed)) return;
      seenGateReasons.add(trimmed);
      effectiveGateReasons.push(trimmed);
    };
    if (missingProbe) pushGateReason(formatExperienceProbeSchemaHint());
    for (const reason of gate.reasons) pushGateReason(reason);
    for (const reason of fullGateQualityReasons) pushGateReason(reason);
    pushGateReason(partialReason);
    pushGateReason(shipCheckReason);
    const verifiedEvidence: PlaytestEvidence =
      promotable &&
      coveredAllBaseViewports &&
      !fastTrackNotFullGate &&
      evidence.verificationLevel === "gameplay_verified"
        ? (evidence.verificationTrack === "full_gate" && evidence.needsFullShipCheck === false
            ? evidence
            : PlaytestEvidenceSchema.parse({
                ...evidence,
                verificationTrack: "full_gate",
                needsFullShipCheck: false,
              }))
        : evidence;
    if (
      promotable &&
      coveredAllBaseViewports &&
      !fastTrackNotFullGate &&
      runner.suiteVersion === policy.expectedSuiteVersion &&
      verifiedEvidence.artifactDigestHex === built.artifactDigestHex &&
      params.onVerifiedEvidence
    ) {
      await Promise.resolve(
        params.onVerifiedEvidence({
          preparedSourceDigest: candidate.preparedSourceDigest,
          artifactDigestHex: built.artifactDigestHex,
          profile,
          seed: usedSeed,
          startSceneId: usedSceneId,
          testSuiteVersion: runner.suiteVersion,
          evidence: verifiedEvidence,
          evidenceDir: evDir,
          evidenceBaseDir: tmpBase,
        }),
      ).catch(() => {});
    }
    const issueDetails = [
      ...failedAssertions,
      ...effectiveGateReasons,
      ...pageErrors.map((e) => `pageError: ${e}`),
      ...consoleErrors.map((e) => `consoleError: ${e}`),
    ];

    const keyFrame = (candidate.design.playDirection as { keyFrame?: string } | undefined)?.keyFrame;
    const paired = params.authorTargets && !failedAssertions.length && !pageErrors.length && !consoleErrors.length
      ? await candidateShots({ targets: params.authorTargets, evidence, root: tmpBase, evidenceDir: evDir,
          sourceRev: candidate.preparedSourceDigest, seed: usedSeed, scene: usedSceneId, keyFrame, signal: params.signal,
          request: coveredAllBaseViewports && evidence.experienceReview && ctx.project.mediaPolicy &&
            !mediaBlocked(ctx.project.mediaPolicy, "local") && evidence.testSuiteVersion === policy.expectedSuiteVersion &&
            canonicalJson(evidence.experienceProbe ?? null) === canonicalJson(profile.experienceProbe ?? null)
            ? experienceReviewOptions(ctx, candidate.design, undefined, params.trustedCreatorRequest).experienceReviewRequest
            : undefined })
      : undefined;
    const frames = paired?.frames.length ? paired.frames : await readPlaytestFailedFrames(evidence, evDir, tmpBase);
    params.signal?.throwIfAborted();
    const worldTheme = profile.sceneAuditPolicy?.worldTheme ?? profile.worldTheme ?? ctx.project.worldTheme;
    const briefFidelityPolicy = profile.sceneAuditPolicy?.briefFidelity;
    const sealedDesign = params.privateCandidate
      ? undefined : await readDesignConstraintsFromSourceRev(ctx.store, host.resolveCurrentSourceRev(ctx).sourceRev);
    const trustedCreatorRequest =
      params.trustedCreatorRequest?.trim() ||
      sealedDesign?.creatorRequest?.trim() ||
      candidate.design.creatorRequest?.trim() ||
      undefined;
    const designDirectorChecks = candidate.design.directorSpec?.verificationChecklist?.length
      ? candidate.design.directorSpec.verificationChecklist
      : (sealedDesign?.directorSpec?.verificationChecklist ?? []);
    const directorVerificationChecklist = [
      ...designDirectorChecks,
      ...(params.approvedDirectorChecklist ?? []),
    ];
    const briefFidelityChecklist = buildBriefFidelityChecklist({
      ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
      engineId: ctx.project.engineId,
      ...(worldTheme ? { worldTheme } : {}),
      ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
      ...(directorVerificationChecklist.length > 0 ? { directorVerificationChecklist } : {}),
    });
    const candidateUiLayoutHints = extractCandidatePlaytestUiLayoutHints(evidence);
    const candidateUiCraftHints = extractCandidatePlaytestUiCraftHints(evidence, built.artifactDigestHex);
    const extraUiChecklistLines = [
      ...candidateUiLayoutHints.checklistLines,
      ...candidateUiCraftHints.checklistLines,
    ];
    const mergedBriefFidelityChecklist = extraUiChecklistLines.length > 0
      ? [
          ...briefFidelityChecklist,
          ...extraUiChecklistLines.map(
            (line, idx) => `${briefFidelityChecklist.length + idx + 1}. ${line}`,
          ),
        ]
      : briefFidelityChecklist;

    params.signal?.throwIfAborted();
    const verified = promotable && coveredAllBaseViewports && runner.suiteVersion === policy.expectedSuiteVersion;
    if (params.retainBootedCandidate && evidence.hookDetected &&
        !consoleErrors.length && !pageErrors.length &&
        (!params.checkFirstControls || verified || (runner.suiteVersion === policy.expectedSuiteVersion &&
          hasDesktopControlEvidence(evidence, profile, built.artifactDigestHex, policy.expectedSuiteVersion, usedSeed, usedSceneId))) &&
        profile.viewports.every(viewport => evidence.assertions.some(
          item => item.id === "boot_no_errors" && item.viewportId === viewport.id && item.passed,
        ))) {
      retained = params.retainBootedCandidate({
        artifact: built, tmpDir: tmpBase, seed: usedSeed, sceneId: usedSceneId,
        verified,
        ...(params.checkFirstControls && !verified ? { desktopControlsChecked: true } : {}),
      });
    }

    const isVisualReviewV2 = resolveVisualGateMode(evidence, profile) === "visual-review-v2";
    const visualDelivered = isVisuallyDeliverable(evidence, profile);
    const baseSummary = !coveredAllBaseViewports
      ? subsetPromotable
        ? `Partial diagnostic playtest (局部诊断，非可晋升) passed on [${evaluatedViewportIds.join(", ")}] (${passedCount}/${evidence.assertions.length}); missing required viewports: [${missingViewportIds.join(", ")}]`
        : `Partial diagnostic playtest (局部诊断，非可晋升) found issues on [${evaluatedViewportIds.join(", ")}] (${passedCount}/${evidence.assertions.length}): ${issueDetails.join("; ") || "Partial subset failed"}`
      : promotable
        ? isVisualReviewV2 && !visualDelivered
          ? `Candidate playable draft verified (${passedCount}/${evidence.assertions.length}; visual review pending — not yet formal visual deliverable)`
          : `Candidate playtest passed (${passedCount}/${evidence.assertions.length})`
        : `Candidate playtest found issues (${passedCount}/${evidence.assertions.length}): ${issueDetails.join("; ") || "Promotion gate rejected candidate"}`;
    const modelViews = ctx.project.engineId === "three-3d" ? surfaceFeedback(evidence) : [];
    const rule = summarizeGameplayRule(evidence, { design: candidate.design,
      ...(coveredAllBaseViewports && params.gameplayGuard ? { acceptRevision: true as const } : {}),
      sourceRev: candidate.preparedSourceDigest, artifactDigestHex: built.artifactDigestHex, viewports: requiredViewportIds });
    const ruleNotes = rule.status === "open" ? [] : [
      ...(candidate.design.gameplayRule || params.probeRequired ? [
        sanitizeLocalPathsForStorage("Gameplay rule " + rule.status + " " + (rule.quote ?? "") + " — " + rule.detail),
      ] : []),
      ...(candidate.design.playDirection?.compare ? [] : evidence.experienceReview?.views.flatMap(view => {
        const repeat = view.frames.filter(frame => frame.role === "repeat").at(-1);
        return [
          ...view.findings.filter(f => f.status === "concern" && (f.aspect === "skip" || f.aspect === "pacing"))
            .map(f => view.viewportId + " " + f.aspect + " concern: " + f.observation.slice(0, 250)),
          ...(repeat?.changes.length ? [view.viewportId + " repeat: " +
            JSON.stringify(repeat.changes.slice(0, 5)).slice(0, 420)] : []),
        ].map(s => sanitizeLocalPathsForStorage(s));
      }) ?? []),
    ];
    if (ruleNotes.length && rule.status !== "passed") ruleNotes.push(rule.status === "failed"
      ? "Repair the gameplay logic and replay both paths. Keep the rule unchanged."
      : "Verify the original rule against these observations before freezing the next version. Preserve intentional shortcuts. Leave unresolved outcomes unverified.");
    const uiSummaryNotes = [
      base && currentEditBase(ctx, base) &&
        editReplayFeedback(base, verifiedEvidence, candidate.preparedSourceDigest, built.artifactDigestHex).detail,
      ...ruleNotes,
      coveredAllBaseViewports && sanitizeLocalPathsForStorage(directionFeedback(candidate.design, evidence)),
      candidate.tuningHint,
      ...actionEvidence(evidence).map(run => sanitizeLocalPathsForStorage(
        [run.viewportId, run.action, run.status, run.reason].join(" "))),
      ...evidence.experienceReview?.views.flatMap(view =>
        view.findings.filter(f => f.aspect === "concurrency").map(f =>
          sanitizeLocalPathsForStorage(`Desktop concurrent controls (${f.status}, diagnostic only). ${f.observation} ${f.suggestion}`))) ?? [],
      ...(modelViews.length ? surfaceNotes(evidence, params.geometryReference) : []),
      ...(ctx.project.engineId === "three-3d" && requiresRealisticLighting(params.trustedCreatorRequest ?? "") ? lightingGaps(evidence) : []),
      candidateUiLayoutHints.summaryNote,
      candidateUiCraftHints.summaryNote,
    ].filter((note): note is string => Boolean(note));
    const summaryWithUiHints = uiSummaryNotes.length > 0
      ? `${baseSummary} | ${uiSummaryNotes.join(" | ")}`
      : baseSummary;

    return {
      ok: true,
      candidateSourceDigest: candidate.candidateSourceDigest,
      preparedSourceDigest: candidate.preparedSourceDigest,
      artifactDigestHex: built.artifactDigestHex,
      ...(params.privateCandidate && !promotable && coveredAllBaseViewports &&
        profile.experienceProbe && evidence.seed === usedSeed && evidence.startSceneId === usedSceneId &&
        runner.suiteVersion === policy.expectedSuiteVersion && evidence.testSuiteVersion === runner.suiteVersion
        ? { replayComparison: replayComparison(evidence) } : {}),
      promotable,
      ...(coveredAllBaseViewports ? {} : { partial: true }),
      evaluatedViewports: evaluatedViewportIds,
      requiredViewports: requiredViewportIds,
      passedCount,
      totalCount: evidence.assertions.length,
      ...(matchedQualityAssessment ? { qualityAssessment: matchedQualityAssessment } : {}),
      failedAssertions,
      consoleErrors,
      pageErrors,
      gateReasons: effectiveGateReasons,
      summary: summaryWithUiHints,
      ...{
        frameTimings: candidateFrameTimings(evidence),
        ...candidateBehavior(ctx, params.candidateWorkspaceDir, built.artifactDigestHex, evidence),
      },
      screenshotDataUrls: frames.map((frame) => frame.dataUrl),
      ...(paired?.authorReferenceDataUrl ? { authorReferenceDataUrl: paired.authorReferenceDataUrl } : {}),
      reviewContext: {
        ...(verified && profile.terminalPlaytest?.kind === "finite" &&
          verifiedEvidence.verificationLevel === "gameplay_verified"
          ? terminalReview(verifiedEvidence, candidate.preparedSourceDigest) : {}),
        ...(paired ? { shotComparison: paired.comparison } : {}),
        ...(modelViews.length ? { modelViews } : {}),
        ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
        ...(candidate.design.signatureMoment ? { signatureMoment: candidate.design.signatureMoment } : {}),
        ...(profile.experienceProbe ? { intendedResult: profile.experienceProbe.expected } : {}),
        ...(worldTheme ? { worldTheme } : {}),
        ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
        ...(mergedBriefFidelityChecklist.length > 0 ? { briefFidelityChecklist: mergedBriefFidelityChecklist } : {}),
        frames: frames.map((frame) => frame.name),
        observedActions: evidence.assertions
          .filter((a) => a.id === "representative_action_replayed" || a.id === "regression_probes_replayed")
          .map((a) => ({ viewport: a.viewportId, passed: a.passed, detail: a.message ?? a.name })),
      },
    };
  } catch (err) {
    return {
      ok: false,
      promotable: false,
      passedCount: 0,
      totalCount: 0,
      failedAssertions: [err instanceof Error ? err.message : String(err)],
      consoleErrors: [],
      pageErrors: [],
      gateReasons: [err instanceof Error ? err.message : String(err)],
      summary: `Candidate playtest error: ${err instanceof Error ? err.message : String(err)}`,
      screenshotDataUrls: [],
    };
  } finally {
    if (!retained) {
      const cleanup = () => rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      if (playback && params.signal?.aborted) void playback.then(cleanup, cleanup);
      else await cleanup();
    }
  }
}

export async function runFullShipVerificationOp(
  host: StudioHostOpsContext,
  rawReq: RunFullShipVerificationRequest,
  turnOpts?: { turnToken?: string },
  onSharedVerification?: (result: HostSharedVerificationResult) => void,
): Promise<RunFullShipVerificationRpcResult> {
  const req = RunFullShipVerificationRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const activeTurn = host.getActiveTurnCtx();
  if (activeTurn) {
    throw new Error(`Another turn (${activeTurn.state.attemptId}) is already in progress`);
  }
  if (host.refreshBusyFlag(ctx)) {
    throw new Error(
      `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
    );
  }
  const effectiveTurnToken = req.turnToken ?? turnOpts?.turnToken;
  // Register under turnToken-scoped project write tracking so cancelActiveTurn(turnToken),
  // pruneProjectCache (GC), closeProject(), and concurrent turns strictly coordinate!
  return host.trackProjectWrite<RunFullShipVerificationRpcResult>(ctx, effectiveTurnToken, async (ac) => {
    host.assertNotClosing(ctx);
    ac.signal.throwIfAborted();
    const currentTurn = host.getActiveTurnCtx();
    if (currentTurn) {
      throw new Error(`Another turn (${currentTurn.state.attemptId}) is already in progress`);
    }
    if (host.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }
    const target = req.revision ?? ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev;
    const revision = target == null ? null : ctx.ledger.getRevision(ctx.project.projectId, target);
    const declared = revision && await ctx.store.readSourceFile(revision.sourceRev, VERIFICATION_SUITE_REL_PATH) !== null;
    let sharedFailure: string | undefined;
    const orch = new TurnOrchestrator({
      project: ctx.project,
      workspaceDir: ctx.canonicalWorkspaceDir,
      ledger: ctx.ledger,
      store: ctx.store,
      engine: ctx.engine,
      compilationProvider: host.compilationCache.asOrchestratorProvider(),
      session: createDeterministicStudioSession(),
      ...(host.externalStagingBaseDir ? { externalStagingBaseDir: host.externalStagingBaseDir } : {}),
      playtest: {
        suiteVersion: host.playtest.suiteVersion,
        run: async (p) => {
          const evidence = await host.playtest.run({ ...p, ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}) });
          if (!declared || !revision) return evidence;
          let passed = false;
          let message: string;
          try {
            const shared = await runHostSharedVerificationIfDeclared({
              ctx,
              revision,
              compilationCache: host.compilationCache,
              loadVerifiedBuiltArtifact: async () => p.artifact,
              ...(host.browserVerificationTransport
                ? { browserVerificationTransport: host.browserVerificationTransport }
                : {}),
              signal: ac.signal,
            });
            if (!shared.declared) throw new Error("Sealed verification contract disappeared");
            ac.signal.throwIfAborted();
            host.assertNotClosing(ctx);
            onSharedVerification?.(shared);
            const signed = shared.schedulerResult.browserEvidence;
            passed = shared.passed && Boolean(signed);
            message = passed ? signed!.evidenceId : shared.reasons.join(" | ") || "Shared browser evidence missing";
          } catch (error) {
            ac.signal.throwIfAborted();
            message = error instanceof Error ? error.message : String(error);
          }
          if (!passed) sharedFailure = `shared_verification: ${message}`;
          return {
            ...evidence,
            ...(passed ? {} : { promotable: false, verificationLevel: "failed" as const }),
            assertions: [
              ...evidence.assertions.filter((item) => item.id !== SHARED_SHIP_ASSERTION_ID),
              {
                id: SHARED_SHIP_ASSERTION_ID,
                viewportId: evidence.environments[0]!.viewportId,
                name: "Signed shared browser verification",
                mandatory: true,
                passed,
                message,
              },
            ],
          };
        },
      },
    });
    const res = await orch.runFullShipVerification({
      ...(target != null ? { revision: target } : {}),
      ...(declared ? { skipIfAlreadyVerified: false } : req.skipIfAlreadyVerified !== undefined ? { skipIfAlreadyVerified: req.skipIfAlreadyVerified } : {}),
      signal: ac.signal,
      onEvent: (ev) => host.emit(ev, ev.attemptId, effectiveTurnToken),
    });
    ac.signal.throwIfAborted();
    host.assertNotClosing(ctx);
    const snapshot = await host.getProjectState().catch(() => undefined);
    if (!res.alreadyFullVerified && snapshot) {
      host.emit({
        type: "project_state_changed",
        bootstrapState: snapshot.bootstrapState,
        previewRev: snapshot.pointers.previewRev,
        casVersion: snapshot.pointers.casVersion,
      });
    }
    return {
      ok: res.promotable,
      promotable: res.promotable,
      revision: res.revision.revision,
      revisionRecord: res.revision,
      verificationLevel: res.evidence.verificationLevel,
      verificationTrack:
        res.revision.verificationTrack ??
        res.evidence.verificationTrack ??
        "full_gate",
      needsFullShipCheck: !res.promotable ? true : (res.revision.needsFullShipCheck ?? false),
      ...(res.alreadyFullVerified !== undefined
        ? { alreadyFullVerified: res.alreadyFullVerified }
        : {}),
      durationMs: res.evidence.durationMs,
      reasons: sharedFailure ? [...res.reasons, sharedFailure] : res.reasons,
      evidenceId: res.evidence.evidenceId,
      ...(res.failedDiagnosis ? { failedDiagnosis: res.failedDiagnosis } : {}),
      ...(snapshot ? { snapshot } : {}),
    };
  });
}
