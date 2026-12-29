import { collectExperienceReview, hostAudioProbeScript, type ReviewSource } from "./experience-review.js";
import { INSTALL_CONTROL_TRACE } from "./control-trace.js";
import type { TerminalProbeSession } from "./terminal-probe.js";
import type { BootObservation } from "@pressmake/protocol";
import { ensureLauncherTempDir } from "@pressmake/core";
import { findDomMobileGesture } from "./ui-layout-audit.js";
import { executeGameSelfTests } from "./game-self-tests.js";
import {
  armRepresentativeCadence, measurePlayingAnimationFrames, type BehaviorSummary,
  summarizeFrameCadence, summarizeRepresentativeCadence,
} from "./frame-cadence.js";
import { observeIdlePlayback, readWithin } from "./replay-condition.js";
import {
  correlateSealedResources, installFirstControlMeter, readCompletedResources, summarizeFirstControl,
  type FirstControlPlan, type MeterSamples,
} from "./first-control-metering.js";
export type { FirstControlPlan } from "./first-control-metering.js";
import { replaySequence, resolveExperienceProbeSequence, summarizeBehavior, assessExperienceResult, findDeclaredMobileGesture, replayControlDuration, replayExperience, runMobileGestureProbe } from "./experience-replay.js";
import {
  applyRepresentativeAudioFallback,
  collectViewportQuality, createCardCapture,
  captureActionCanvas,
  evaluateWheelRotationSamples,
  IN_PAGE_SAMPLE_WHEEL_RIG_FN,
  persistViewportQualityFrames,
  type SampledWheelRigSnapshot,
  type ViewportQuality,
} from "./quality-gate.js";
import { runTerminalPlaytestForViewport } from "./terminal-probe.js";
import {
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  mergeHostAudioObservations,
  observeRepresentativeAudio,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import {
  GameSnapshotSchema,
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  canonicalArtifactRoute,
  canonicalJson,
  evaluatePromotionGate,
  isConsoleErrorWaived,
  playtestProfileRequiresFullGate,
  resolveFastSmokeViewport,
  type AssertionResult,
  type BuiltArtifact,
  type ExperienceProbe,
  type GameSnapshot,
  type GpuCapabilityProbe,
  type InputTraceStep,
  type MobileGestureProbeEvidence,
  type PlaytestEvidence,
  type PlaytestProfile,
  type RuntimeEnvironmentInfo,
  type TerminalOutcomeRunEvidence,
  type ViewportPreset,
  type WheelRotationEvidence,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { chromiumPlatformArgs, resolveChromiumBinary, resolveRunnerWebglPolicy } from "./browser.js";
import {
  ACTION_CONTROL_END_TICK,
  navigationFailure,
  SANDBOX_CONTROL_END_TICK,
  canvasTouchDragTrace,
  type CanvasTouchDrag,
  actionRecordingEndTick,
  postRestartRecordingEndTick,
  restartCheckpoints,
  type RestartBoundary,
  type RestartTrajectory,
  IN_PAGE_ARM_RESTART_FN,
  IN_PAGE_TAKE_RESTART_FN,
  IN_PAGE_ARM_INPUT_DELIVERY_FN,
  IN_PAGE_CLEAR_RECORDER_FN,
  IN_PAGE_DRAIN_RECORDER_FN,
  IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN,
  IN_PAGE_PAUSE_ACTION_TIMING_FN,
  IN_PAGE_FINISH_ACTION_TIMING_FN,
  IN_PAGE_READ_GAMEPLAY_CANVAS_FN,
  IN_PAGE_READ_INPUT_DELIVERY_FN,
  IN_PAGE_RELEASE_POINTER_LOCK_FN,
  IN_PAGE_FIND_START_TARGET,
  runStartProbe,
  type StartTarget,
  REAL_RESTART_SELECTORS,
  buildGpuCapabilityProbe,
  classifyRenderMode,
  decodeStandardPngRgba,
  evaluateRestartCleanliness,
  evaluateSameTickDifferential,
  recoverGenericControlCoverage,
  GENERIC_IDLE_REPLAY_BUDGET_MS,
  finalizeGatedEvidence,
  formatStoredEvidencePath,
  inPageInstallRecorder,
  inPageQualityInputTarget,
  missingRequiredMetrics,
  parseDrainedTrajectory,
  withGameplayCanvasEnvironment, applyCanvasActionCadence,
  withQualityGameplayInput,
  type DrainedTrajectory,
  type GameplayCanvasProbe,
  type RuntimeProbeResult,
  type GameplayVerificationMode,
  type InputDeliveryBoundary,
} from "./core-assertions.js";
import {
  collectVisualReviewFramesFromViewportRun,
  collectRenderObservations,
  computeInputTraceDigest,
  persistVisualReviewEvidenceManifest,
  resolveVisualReviewBackend,
  type HostBurstFrameCapture,
  type VisualReviewCapturedFrameInput,
} from "./visual-review-evidence.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";
import {
  IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN,
  assessNonBlankCanvasFrame,
  bootFramePath, hasBootFrame, finalizeFastSmokeEvidence,
  type NonBlankCanvasAssessment,
} from "./smoke-helpers.js";
import { observePageFailures } from "./play-session-playwright.js";
import {
  IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN,
  IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
  collectInPageHealthFailures,
  parseCanvasFrameRect,
  parseInPageDeliveryHealthSnapshot,
} from "./delivery-health-gate.js";

export {
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
  type HostAudioObservation,
};

export {
  DEFAULT_SELF_TESTS_TIMEOUT_MS,
  executeGameSelfTests,
  inPageRunSelfTestsScript,
  parseGameSelfTestsResult,
} from "./game-self-tests.js";

export function formatHorizontalOverflowFailureMessage(
  navigationError: string | null | undefined,
  scrollWidth: number,
  clientWidth: number,
): string {
  if (navigationError) {
    return `Cannot verify horizontal overflow because boot failed: ${navigationError}`;
  }
  return `Horizontal overflow detected: scrollWidth=${scrollWidth} > clientWidth=${clientWidth}`;
}

export async function readHostAudioObservationSafe(
  page: Page,
  signal?: AbortSignal,
): Promise<HostAudioObservation | undefined> {
  try {
    const raw = await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN);
    return parseHostAudioObservation(raw);
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  }
}

export class PlaytestInfraError extends Error {
  constructor(
    readonly code: "PLAYTEST_BROWSER_MISSING" | "PLAYTEST_INFRA_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "PlaytestInfraError";
  }
}

export interface PlaywrightPlaytestRunnerOptions {
  executablePath?: string;
  /** Default true; set false for local headed visual debugging. */
  headless?: boolean;
}

export {
  assessNonBlankCanvasFrame,
  type CanvasFrameRect,
  type NonBlankCanvasAssessment,
} from "./smoke-helpers.js";

type MeterWindow = typeof window & { __pmFirstControl: { ready(): boolean; finished(): boolean } };
type MeterReport = {
  host: { navigationStart: number; domContentLoadedMs: number; bootReadyMs: number; readyMs: number; readMs: number };
  page: ReturnType<typeof summarizeFirstControl>;
  assets: ReturnType<typeof correlateSealedResources>;
};
type FirstControlSummaries = Partial<Record<ViewportPreset["id"], { timing: MeterReport | null; visual: MeterReport | null }>>;
type InstrumentedEvidence = PlaytestEvidence & { firstControlSummaries?: FirstControlSummaries };

export interface PlaytestRunParams {
  experienceReviewRequest?: import("@pressmake/protocol").ExperienceReviewRequest;
  artifact: BuiltArtifact;
  profile: PlaytestProfile;
  seed: number;
  startSceneId: string;
  evidenceOutputDir: string;
  /** Optional base directory (e.g. project `.pressmake`) to store portable relative POSIX evidence paths. */
  evidenceBaseDir?: string;
  measureFrameCadence?: boolean;
  /** Opt-in, in-memory diagnostics for full playtests. Each viewport has its own native controls. */
  firstControl?: Partial<Record<ViewportPreset["id"], FirstControlPlan>>;
  /** When true, runs fast single-viewport sandboxed Chromium smoke verification for authorized fast_tweak turns. */
  fastSmoke?: boolean;
  signal?: AbortSignal;
}

/**
 * External real-browser Playwright Chromium Playtest Runner.
 * Security & anti-bypass invariants:
 * - Pre-verifies sealed artifact & serves pre-buffered immutable bytes on `127.0.0.1` with strict CSP
 * - Launches Chromium with OS sandbox enabled (`chromiumSandbox: true`) & blocks ALL non-same-origin HTTP & WebSocket egress
 * - Verifies exact `seed` (including `seed=0`) & `startSceneId` reported by runtime
 * - Defeats auto-cruise AND fixed-tick auto-acceleration via EXACT same-tick matched zero-input vs real-input trajectory comparison
 * - Dispatches genuine browser keyboard (desktop) & CDP native touch events (mobile)
 * - Converts real gameplay UI interaction failures (e.g. unclickable start button) into structured failed assertions
 */
export class PlaywrightPlaytestRunner {
  readonly suiteVersion = PLAYTEST_SUITE_VERSION;

  constructor(private readonly options: PlaywrightPlaytestRunnerOptions = {}) {}

  async probeBoot(params: Omit<PlaytestRunParams, "fastSmoke">): Promise<BootObservation> {
    const result = await this.execute(params, "boot");
    if (!("environment" in result)) throw new Error("Expected boot observation");
    return result;
  }

  async run(params: PlaytestRunParams): Promise<InstrumentedEvidence> {
    const result = await this.execute(params, "playtest");
    if ("environment" in result) throw new Error("Expected playtest evidence");
    return result;
  }

  private async execute(params: PlaytestRunParams, mode: "boot" | "playtest"): Promise<InstrumentedEvidence | BootObservation> {
    const startMs = Date.now();
    const evidenceId = `ev-${randomUUID()}`;

    params.signal?.throwIfAborted();
    await mkdir(params.evidenceOutputDir, { recursive: true });
    const framesDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(framesDir, { recursive: true });

    let server: SealedArtifactServer | null = null;
    let browser: Browser | null = null;
    const onAbort = () => {
      for (const ctx of browser?.contexts() ?? []) {
        void ctx.close().catch(() => {});
      }
      void browser?.close().catch(() => {});
      const proc = (
        browser as unknown as { process?: () => { killed?: boolean; kill?: (sig?: NodeJS.Signals) => void } | null }
      )?.process?.();
      if (proc && !proc.killed) {
        const killer = setTimeout(() => {
          try {
            proc.kill?.("SIGKILL");
          } catch {
            // Process already exited.
          }
        }, 2000);
        killer.unref?.();
      }
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (params.signal?.aborted) {
        throw new PlaytestInfraError("PLAYTEST_INFRA_ERROR", "Playtest cancelled before start");
      }
      server = await startSealedArtifactServer(params.artifact, params.signal ? { signal: params.signal } : undefined);

      let resolvedBin: { executablePath?: string; source: string };
      try {
        resolvedBin = await resolveChromiumBinary(this.options.executablePath);
      } catch (err) {
        throw new PlaytestInfraError(
          "PLAYTEST_BROWSER_MISSING",
          err instanceof Error ? err.message : String(err),
        );
      }

      const { renderingArgs, softwareWebgl, relaxedHardwareForSoftwareHost } =
        resolveRunnerWebglPolicy(params.profile);

      try {
        ensureLauncherTempDir();
        browser = await chromium.launch({
          headless: this.options.headless ?? true,
          chromiumSandbox: true,
          ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
          args: [
            "--no-first-run",
            "--no-default-browser-check",
            "--no-pings",
            "--mute-audio",
            "--disable-extensions",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-sync",
            "--disable-client-side-phishing-detection",
            "--disable-preconnect",
            "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,CertificateTransparencyComponentUpdater",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
            `--proxy-server=http://127.0.0.1:${server.port}`,
            `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
            ...chromiumPlatformArgs(),
            ...renderingArgs,
          ],
        });
      } catch (err) {
        throw new PlaytestInfraError(
          "PLAYTEST_INFRA_ERROR",
          `Failed to launch sandboxed Chromium: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (params.signal?.aborted) {
        throw new PlaytestInfraError("PLAYTEST_INFRA_ERROR", "Playtest cancelled during browser launch");
      }

      const browserVersion = browser.version();
      if (mode === "boot" || (params.fastSmoke && !playtestProfileRequiresFullGate(params.profile))) {
        return await this.sampleViewport({
          mode,
          params,
          browser,
          browserVersion,
          server,
          evidenceId,
          framesDir,
          startMs,
          softwareWebgl,
        });
      }
      const environments: RuntimeEnvironmentInfo[] = [];
      const qualityRuns: ViewportQuality[] = [];
      const reviewSources: ReviewSource[] = [];
      const behaviorSummaries: BehaviorSummary[] = [];
      const firstControlSummaries: FirstControlSummaries = {};
      const assertions: AssertionResult[] = [];
      const terminalEvidence: TerminalOutcomeRunEvidence[] = [];
      const wheelRotationEvidence: WheelRotationEvidence[] = [];
      const contactSheetPaths: string[] = [];
      const allConsoleErrors: string[] = [];
      const allWaivedConsoleErrors: string[] = [];
      const allPageErrors: string[] = [];
      const traceSteps: Array<{ viewportId: string; steps: InputTraceStep[] }> = [];
      const viewportVisualCaptures: Array<{
        viewport: ViewportPreset;
        env: RuntimeEnvironmentInfo;
        quality?: ViewportQuality;
        frames: VisualReviewCapturedFrameInput[];
      }> = [];
      let primaryGpuCapabilityProbe: GpuCapabilityProbe | undefined;
      let allViewportsDetectedHook = true;

      for (const vp of params.profile.viewports) {
        if (params.signal?.aborted) {
          throw new PlaytestInfraError(
            "PLAYTEST_INFRA_ERROR",
            "Playtest cancelled during viewport loop",
          );
        }
        const vpResult = await this.runViewport({
          browser,
          browserVersion,
          baseUrl: server.baseUrl,
          viewport: vp,
          profile: params.profile,
          artifact: params.artifact,
          seed: params.seed,
          startSceneId: params.startSceneId,
          framesDir,
          softwareWebgl,
          ...(params.measureFrameCadence ? { measureActionCadence: true } : {}),
          ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });

        if (params.measureFrameCadence && vpResult.hookDetected &&
          !vpResult.assertions.some(a => a.id === "playtest_navigation") && vpResult.assertions.some(
          result => result.id === "start_transitions_to_playing" && result.passed,
        )) {
          const frameCadence = await this.measureViewportCadence(params, browser, vp, server.baseUrl, softwareWebgl);
          if (frameCadence) vpResult.env.frameCadence = frameCadence;
        }
        const plan = params.firstControl?.[vp.id];
        if (plan && vpResult.hookDetected) {
          firstControlSummaries[vp.id] = await this.measureFirstControl(params, browser, vp, server.baseUrl, plan, softwareWebgl);
        }
        environments.push(vpResult.env);
        if (params.experienceReviewRequest && vpResult.reviewSource) reviewSources.push(vpResult.reviewSource);
        if (vpResult.gpuCapabilityProbe && (!primaryGpuCapabilityProbe || vp.id === "desktop")) {
          primaryGpuCapabilityProbe = vpResult.gpuCapabilityProbe;
        }
        if (vpResult.quality) qualityRuns.push(vpResult.quality);
        if (vpResult.behavior) behaviorSummaries.push(vpResult.behavior);
        if (vpResult.visualReviewFrames?.length) {
          viewportVisualCaptures.push({
            viewport: vp,
            env: vpResult.env,
            ...(vpResult.quality ? { quality: vpResult.quality } : {}),
            frames: vpResult.visualReviewFrames,
          });
        }
        assertions.push(...vpResult.assertions);
        if (vpResult.terminalEvidence?.length) terminalEvidence.push(...vpResult.terminalEvidence);
        if (vpResult.wheelRotationEvidence) wheelRotationEvidence.push(vpResult.wheelRotationEvidence);
        contactSheetPaths.push(...vpResult.frames);
        allConsoleErrors.push(...vpResult.consoleErrors);
        allWaivedConsoleErrors.push(...vpResult.waivedConsoleErrors);
        allPageErrors.push(...vpResult.pageErrors);
        traceSteps.push({ viewportId: vp.id, steps: vpResult.trace });
        if (!vpResult.hookDetected) {
          allViewportsDetectedHook = false;
        }
      }

      const experienceReview = await collectExperienceReview(params,
        reviewSources, assertions, terminalEvidence).catch(() => {
          params.signal?.throwIfAborted();
          return undefined;
        });

      // All outbound proxy/CONNECT/upgrade traffic is hard-dropped with HTTP 403 at `server.ts`.
      // Page/worker external requests to ANY domain are already captured in `consoleErrors` by
      // strict CSP (served on all HTML/JS/asset responses) + Playwright `context.route`/`routeWebSocket`.
      // Additionally fold any loopback/upgrade proxy hits (never generated by Chromium's internal
      // Google updater/network-time probes) into `allConsoleErrors` as defense-in-depth.
      const PAGE_LEVEL_PROXY_EGRESS =
        /Blocked WebSocket\/protocol upgrade|\b(?:127\.0\.0\.1|localhost|\[::1\])\b/i;
      for (const blocked of server.getBlockedEgress()) {
        if (PAGE_LEVEL_PROXY_EGRESS.test(blocked)) {
          allConsoleErrors.push(`[egress-proxy] ${blocked}`);
        }
      }

      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      const renderObservations = collectRenderObservations(qualityRuns);
      await writeFile(tracePath, JSON.stringify({
        seed: params.seed, traceSteps, ...(renderObservations.length ? { renderObservations } : {}),
      }, null, 2), "utf8");

      const visualReviewManifests: import("@pressmake/protocol").VisualReviewEvidenceManifest[] = [];
      let visualReviewEvidence: import("@pressmake/protocol").VisualReviewEvidenceManifest | undefined;
      if (params.profile.visualGateMode === "visual-review-v2" && viewportVisualCaptures.length > 0) {
        const inputTraceDigest = computeInputTraceDigest(params.seed, traceSteps);
        const primaryCapture =
          viewportVisualCaptures.find((entry) => entry.viewport.id === "desktop") ??
          viewportVisualCaptures[0]!;
        for (const capture of viewportVisualCaptures) {
          const isPrimary = capture === primaryCapture;
          try {
            const manifest = await persistVisualReviewEvidenceManifest({
              artifactDigestHex: params.artifact.artifactDigestHex,
              seed: params.seed,
              backend: resolveVisualReviewBackend(capture.env),
              viewport: {
                id: capture.viewport.id,
                width: capture.viewport.width,
                height: capture.viewport.height,
                dpr: 1,
              },
              exposure: capture.env.exposure ?? 1,
              qualityTier: capture.quality?.runtime.renderCapabilityTier ?? "default",
              frames: capture.frames,
              inputTraceDigest,
              evidenceOutputDir: params.evidenceOutputDir,
              ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
              manifestFileName: isPrimary
                ? "visual-review-manifest.json"
                : `visual-review-manifest-${capture.viewport.id}.json`,
              ...(params.signal ? { signal: params.signal } : {}),
            });
            visualReviewManifests.push(manifest);
            if (isPrimary) {
              visualReviewEvidence = manifest;
            }
          } catch (err) {
            if (params.signal?.aborted) throw err;
            allPageErrors.push(
              `[${capture.viewport.id}] Failed to persist visual review evidence manifest: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      const { regressionProbes: lockedRegressionProbes, ...baseProfile } = params.profile;
      const evaluationProfile = relaxedHardwareForSoftwareHost
        ? { ...baseProfile, requireHardware3D: false }
        : baseProfile;
      let finalEvidence = finalizeGatedEvidence({
        evidenceId,
        artifactDigestHex: params.artifact.artifactDigestHex,
        suiteVersion: this.suiteVersion,
        profile: evaluationProfile,
        seed: params.seed,
        startSceneId: params.startSceneId,
        environments,
        assertions,
        contactSheetPaths,
        qualityRuns,
        ...(visualReviewEvidence ? { visualReviewEvidence, visualReviewManifests } : {}),
        ...(primaryGpuCapabilityProbe ? { gpuCapabilityProbe: primaryGpuCapabilityProbe } : {}),
        tracePath,
        consoleErrors: allConsoleErrors,
        waivedConsoleErrors: allWaivedConsoleErrors,
        pageErrors: allPageErrors,
        allViewportsDetectedHook,
        durationMs: Math.max(0, Date.now() - startMs),
        ...(terminalEvidence.length ? { terminalEvidence } : {}),
        ...(wheelRotationEvidence.length ? { wheelRotationEvidence } : {}),
        ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
      });
      if (lockedRegressionProbes?.length) {
        const withRegression: PlaytestEvidence = {
          ...finalEvidence,
          regressionProbes: [...lockedRegressionProbes],
        };
        const regressionGate = evaluatePromotionGate(withRegression, params.profile, {
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: this.suiteVersion,
          seed: params.seed,
          startSceneId: params.startSceneId,
        });
        const finalVerificationLevel = regressionGate.promotable
          ? finalEvidence.verificationLevel
          : "failed";
        finalEvidence = PlaytestEvidenceSchema.parse({
          ...withRegression,
          promotable: regressionGate.promotable,
          verificationLevel: finalVerificationLevel,
          needsFullShipCheck: !(regressionGate.promotable && finalVerificationLevel === "gameplay_verified"),
        });
      }

      if (experienceReview) finalEvidence = { ...finalEvidence, experienceReview };
      await writeFile(
        path.join(params.evidenceOutputDir, "evidence.json"),
        JSON.stringify(finalEvidence, null, 2),
        "utf8",
      );

      // Keep diagnostics outside the persisted verification contract.
      const result = behaviorSummaries.length ? { ...finalEvidence, behaviorSummaries } : finalEvidence;
      return Object.keys(firstControlSummaries).length ? { ...result, firstControlSummaries } : result;
    } finally {
      params.signal?.removeEventListener("abort", onAbort);
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
    }
  }

  /**
   * Fast-track single-viewport smoke verification for authorized `fast_tweak` turns:
   * - Runs ONLY `profile.viewports[0]` in real sandboxed Chromium against the sealed artifact server
   * - Verifies boot readiness (`window.__PRESSMAKE__` when required), zero pageErrors, zero unwaived
   *   consoleErrors, non-blank canvas render, and a brief single smoke input tick (1 click/key)
   * - Captures 1 frame PNG into `evidenceOutputDir` and skips secondary viewport, slow same-tick
   *   differential replay, audio cadence sweeps, and regression probes.
   */
  private async sampleViewport(ctx: {
    mode: "boot" | "playtest";
    params: PlaytestRunParams;
    browser: Browser;
    browserVersion: string;
    server: SealedArtifactServer;
    evidenceId: string;
    framesDir: string;
    startMs: number;
    softwareWebgl?: boolean;
  }): Promise<PlaytestEvidence | BootObservation> {
    const bootOnly = ctx.mode === "boot";
    let rendered = false;
    let contextLost = false;
    const { params, browser, browserVersion, server, evidenceId, framesDir, startMs, softwareWebgl } = ctx;
    let vp: ViewportPreset;
    try {
      vp = resolveFastSmokeViewport(params.profile);
    } catch (err) {
      throw new PlaytestInfraError(
        "PLAYTEST_INFRA_ERROR",
        err instanceof Error ? err.message : String(err),
      );
    }
    const useTouch = vp.hasTouch || vp.isMobile;
    const allowedOrigin = new URL(server.baseUrl).origin;
    const url = `${server.baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`;
    const consoleErrors: string[] = [];
    const waivedConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const missingAssets: string[] = [];
    const nonBlockingWarnings: string[] = [];
    const pendingAssetChecks: Promise<void>[] = [];
    const trace: InputTraceStep[] = [];

    let env: RuntimeEnvironmentInfo = {
      browserName: "chromium",
      browserVersion,
      gpuBackend: "unknown",
      renderMode: "unknown",
      webgl2Available: false,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    };
    let hookDetected = false;
    let navigationError: string | undefined;
    let inputError: string | undefined;
    let startTransitionError: string | undefined;
    let seedSceneMismatch: string | undefined;
    let bootPhase: GameSnapshot["phase"] | undefined;
    let clickedVisibleStart = false;
    let hasCanvas = false;
    let smokeTick: number | undefined;
    let capturedSmoke = false;
    let frameSha256Hex: string | undefined;
    let smokeGpuCapabilityProbe: GpuCapabilityProbe | undefined;
    const frameSmoke = path.join(framesDir, `01-${vp.id}-smoke.png`);
    let canvasCheck: NonBlankCanvasAssessment = {
      nonBlank: false,
      distinctColorBins: 0,
      channelSpread: 0,
      sampledPixels: 0,
      reason: "Screenshot was not captured",
    };

    const smokeContext = await this.createHardenedContext({
      browser,
      viewport: vp,
      allowedOrigin,
      consoleErrors,
      ...(softwareWebgl ? { softwareWebgl: true } : {}),
    });
    try {
      const page = await this.openObservedPage({
        context: smokeContext,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        artifact: params.artifact,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        missingAssets,
        nonBlockingWarnings,
        pendingAssetChecks,
      });

      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: params.profile.bootTimeoutMs });
      } catch (err) {
        navigationError = err instanceof Error ? err.message : String(err);
        pageErrors.push(`[${vp.id}] Navigation failed: ${navigationError}`);
      }

      if (!navigationError) {
        try {
          await waitForPlaytestBootReady(page, params.profile.requiresPressMakeHook, params.profile.bootTimeoutMs);
          await page.waitForTimeout(140);
        } catch (err) {
          if (params.signal?.aborted) throw err;
          navigationError = String(err);
          pageErrors.push(`[${vp.id}] ${navigationError}`);
        }
      }

      const probe = await page
        .evaluate(() => {
          const canvas = document.createElement("canvas");
          const gl2 = canvas.getContext("webgl2");
          const gl = gl2 ?? canvas.getContext("webgl");
          let vendor: string | undefined;
          let renderer: string | undefined;
          if (gl) {
            const dbg = gl.getExtension("WEBGL_debug_renderer_info");
            if (dbg) {
              vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "");
              renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
            } else {
              vendor = String(gl.getParameter(gl.VENDOR) ?? "");
              renderer = String(gl.getParameter(gl.RENDERER) ?? "");
            }
          }
          let runtimeGpuProbe: Partial<GpuCapabilityProbe> | null = null;
          try {
            const win = window as unknown as {
              __PRESSMAKE__?: { getGpuCapabilityProbe?: () => Partial<GpuCapabilityProbe> | null };
              __PRESSMAKE_GPU_CAPABILITY_PROBE__?: Partial<GpuCapabilityProbe>;
            };
            runtimeGpuProbe =
              win.__PRESSMAKE__?.getGpuCapabilityProbe?.() ??
              win.__PRESSMAKE_GPU_CAPABILITY_PROBE__ ??
              null;
          } catch {}
          return {
            webgl2Available: Boolean(gl2),
            vendor,
            renderer,
            hasCanvas: Boolean(document.querySelector("canvas")),
            hasHook: Boolean(
              (window as unknown as { __PRESSMAKE__?: { getSnapshot?: unknown } }).__PRESSMAKE__
                ?.getSnapshot,
            ),
            isSecureContext: Boolean(window.isSecureContext),
            hasNavigatorGpu: Boolean(typeof navigator !== "undefined" && "gpu" in navigator && (navigator as { gpu?: unknown }).gpu),
            runtimeGpuProbe,
          };
        })
        .catch(() => ({
          webgl2Available: false,
          vendor: undefined,
          renderer: undefined,
          hasCanvas: false,
          hasHook: false,
          isSecureContext: false,
          hasNavigatorGpu: false,
          runtimeGpuProbe: null,
        }));

      hookDetected = probe.hasHook;
      hasCanvas = probe.hasCanvas;
      env = {
        browserName: "chromium",
        browserVersion,
        gpuBackend: probe.renderer
          ? probe.renderer.slice(0, 80)
          : probe.webgl2Available
            ? "webgl2"
            : "canvas2d",
        ...(probe.vendor ? { gpuVendor: probe.vendor } : {}),
        ...(probe.renderer ? { gpuRenderer: probe.renderer } : {}),
        renderMode: classifyRenderMode(probe.renderer),
        webgl2Available: probe.webgl2Available,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      };

      if (!navigationError && hookDetected) {
        const bootSnap = await readSnapshotSafe(page);
        if (!bootSnap.ok) {
          pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot on boot: ${bootSnap.error}`);
        } else {
          smokeTick = bootSnap.snapshot.tick;
          bootPhase = bootSnap.snapshot.phase;
          if (
            bootSnap.snapshot.seed !== params.seed ||
            bootSnap.snapshot.sceneId !== params.startSceneId
          ) {
            seedSceneMismatch = `Seed/scene mismatch: runtime=(seed=${bootSnap.snapshot.seed}, scene=${bootSnap.snapshot.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`;
          }
        }
      }

      // Brief single smoke input tick: verify visible Start button leaves menu, or dispatch native touch/key input
      if (!bootOnly && !navigationError) {
        try {
          clickedVisibleStart = await triggerRealStart(smokeContext, page, vp, trace, {
            requirePlaying: hookDetected && bootPhase === "menu",
          });
          if (clickedVisibleStart) {
            if (!useTouch) {
              trace.push({ tick: smokeTick ?? 1, action: "key_down", key: "Space" });
              await page.keyboard.press("Space");
              await page.waitForTimeout(60);
            } else {
              trace.push({ tick: smokeTick ?? 1, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 });
              await nativeTouchTapAt(smokeContext, page, Math.round(vp.width * 0.5), Math.round(vp.height * 0.5));
              await page.waitForTimeout(60);
            }
          } else {
            await page.waitForTimeout(100);
          }
        } catch (err) {
          inputError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!bootOnly && !navigationError && hookDetected) {
        const afterSnap = await readSnapshotSafe(page);
        if (!afterSnap.ok) {
          pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot after smoke input: ${afterSnap.error}`);
        } else {
          smokeTick = afterSnap.snapshot.tick;
          if (clickedVisibleStart && bootPhase === "menu" && afterSnap.snapshot.phase === "menu") {
            startTransitionError = "Visible Start button did not transition game out of 'menu' phase";
          }
          if (
            !seedSceneMismatch &&
            (afterSnap.snapshot.seed !== params.seed ||
              afterSnap.snapshot.sceneId !== params.startSceneId)
          ) {
            seedSceneMismatch = `Seed/scene mismatch: runtime=(seed=${afterSnap.snapshot.seed}, scene=${afterSnap.snapshot.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`;
          }
        }
      }

      let smokeCanvasProbe: GameplayCanvasProbe | null = null;
      if (params.profile.engineId === "three-3d" || params.profile.requiresWebGL || params.profile.requireHardware3D || hasCanvas) {
        smokeCanvasProbe = await page
          .evaluate<GameplayCanvasProbe | null>(IN_PAGE_READ_GAMEPLAY_CANVAS_FN)
          .catch(() => null);
        if (smokeCanvasProbe) {
          env = withGameplayCanvasEnvironment(env, smokeCanvasProbe);
        }
      }
      smokeGpuCapabilityProbe = buildGpuCapabilityProbe({
        runtimeProbe: {
          webgl2Available: probe.webgl2Available,
          ...(probe.vendor ? { vendor: probe.vendor } : {}),
          ...(probe.renderer ? { renderer: probe.renderer } : {}),
          scrollW: vp.width,
          clientW: vp.width,
          hasCanvas: probe.hasCanvas,
          hasHook: probe.hasHook,
          isSecureContext: probe.isSecureContext,
          hasNavigatorGpu: probe.hasNavigatorGpu,
          runtimeGpuProbe: probe.runtimeGpuProbe,
        },
        canvasProbe: smokeCanvasProbe,
        env,
      });

      const rawCanvasRect = await page
        .evaluate<unknown>(IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN)
        .catch(() => null);
      const canvasRect = parseCanvasFrameRect(rawCanvasRect);
      if (canvasRect) hasCanvas = true;

      let decoded: ReturnType<typeof decodeStandardPngRgba> | undefined;
      try {
        const pngBytes = await page.screenshot({ path: frameSmoke, scale: "css" });
        decoded = decodeStandardPngRgba(pngBytes);
        frameSha256Hex = sha256Hex(pngBytes);
        capturedSmoke = true;
      } catch (err) {
        pageErrors.push(
          `[${vp.id}] Failed to capture fast smoke evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const rawHealth = await page
        .evaluate<unknown>(IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN)
        .catch(() => null);
      const runtimeHealth = parseInPageDeliveryHealthSnapshot(rawHealth);
      if (bootOnly) {
        contextLost = Boolean(runtimeHealth?.webglContextLost || runtimeHealth?.webglContextLostCount ||
          smokeGpuCapabilityProbe?.deviceLostCount);
        rendered = Boolean(decoded && hasBootFrame(decoded, canvasRect, runtimeHealth));
      } else if (decoded) canvasCheck = assessNonBlankCanvasFrame(decoded, canvasRect, vp, runtimeHealth);

      await Promise.allSettled(pendingAssetChecks);

      const extraHealth = collectInPageHealthFailures({
        snapshot: runtimeHealth,
        viewportId: vp.id,
        allowedOrigin,
        existingPageErrors: pageErrors,
        existingConsoleErrors: consoleErrors,
        existingMissingAssets: missingAssets,
      });
      for (const pe of extraHealth.extraPageErrors) pageErrors.push(pe);
      for (const ma of extraHealth.extraMissingAssets) missingAssets.push(ma);

    } finally {
      await Promise.allSettled(pendingAssetChecks);
      await smokeContext.close().catch(() => {});
    }

    const PAGE_LEVEL_PROXY_EGRESS =
      /Blocked WebSocket\/protocol upgrade|\b(?:127\.0\.0\.1|localhost|\[::1\])\b/i;
    for (const blocked of server.getBlockedEgress()) {
      if (PAGE_LEVEL_PROXY_EGRESS.test(blocked)) {
        consoleErrors.push(`[egress-proxy] ${blocked}`);
      }
    }

    if (bootOnly) {
      params.signal?.throwIfAborted();
      return {
        artifactDigestHex: params.artifact.artifactDigestHex, testSuiteVersion: this.suiteVersion,
        seed: params.seed, startSceneId: params.startSceneId, environment: env, hookDetected,
        navigationSucceeded: !navigationError, sceneMatched: !seedSceneMismatch,
        rendered: hasCanvas && capturedSmoke && rendered, contextLost,
        pageErrors, consoleErrors, waivedConsoleErrors, missingAssets,
        screenshotPath: bootFramePath(frameSmoke, params.evidenceBaseDir),
        screenshotSha256Hex: frameSha256Hex ?? "",
      };
    }
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(
      tracePath,
      JSON.stringify({ seed: params.seed, fastSmoke: true, traceSteps: [{ viewportId: vp.id, steps: trace }] }, null, 2),
      "utf8",
    );

    const rawFastSmokeEvidence = finalizeFastSmokeEvidence({
      evidenceId,
      artifactDigestHex: params.artifact.artifactDigestHex,
      suiteVersion: this.suiteVersion,
      profile: params.profile,
      seed: params.seed,
      startSceneId: params.startSceneId,
      viewport: vp,
      env,
      hookDetected,
      hasCanvas,
      navigationError,
      inputError,
      startTransitionError,
      seedSceneMismatch,
      capturedSmoke,
      frameSmokePath: frameSmoke,
      frameSha256Hex,
      tracePath,
      evidenceBaseDir: params.evidenceBaseDir,
      canvasCheck,
      smokeTick,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      missingAssets,
      nonBlockingWarnings,
      durationMs: Math.max(0, Date.now() - startMs),
    });
    const finalEvidence = PlaytestEvidenceSchema.parse({
      ...rawFastSmokeEvidence,
      gpuCapabilityProbe: smokeGpuCapabilityProbe ?? buildGpuCapabilityProbe({ env }),
    });

    await writeFile(
      path.join(params.evidenceOutputDir, "evidence.json"),
      JSON.stringify(finalEvidence, null, 2),
      "utf8",
    );

    return finalEvidence;
  }

  // Each pass owns a fresh context. Keep the timing page free of screenshot,
  // pixel readback, audio review, stepping and other inspection round trips.
  private async measureFirstControl(
    params: PlaytestRunParams, browser: Browser, viewport: ViewportPreset, baseUrl: string,
    plan: FirstControlPlan, softwareWebgl: boolean,
  ) {
    const allowedOrigin = new URL(baseUrl).origin;
    const timeout = softwareWebgl ? Math.max(45_000, params.profile.bootTimeoutMs) : params.profile.bootTimeoutMs;
    const pass = async (active: boolean, visual: boolean) => {
      params.signal?.throwIfAborted();
      const consoleErrors: string[] = [], pageErrors: string[] = [];
      const context = await this.createHardenedContext({ browser, viewport, allowedOrigin, consoleErrors, softwareWebgl });
      try {
        const page = await this.openObservedPage({
          context, viewport, allowedOrigin, profile: params.profile, artifact: params.artifact,
          consoleErrors, waivedConsoleErrors: [], pageErrors,
          firstControl: { metric: plan.metric, seed: params.seed, sceneId: params.startSceneId,
            phaser: params.artifact.manifest.engineId === "phaser-2d", visual },
        });
        const start = performance.now();
        const elapsed = () => Number((performance.now() - start).toFixed(2));
        await page.goto(`${baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`,
          { waitUntil: "domcontentloaded", timeout });
        const domContentLoadedMs = elapsed();
        await waitForPlaytestBootReady(page, true, timeout);
        const bootReadyMs = elapsed();
        await page.evaluate("window.__pmFirstControl.boot()");
        const before = await readSnapshotSafe(page);
        if (!before.ok || before.snapshot.phase !== "playing") await triggerRealStart(context, page, viewport, []);
        await page.waitForFunction(() => (window as MeterWindow).__pmFirstControl.ready(), null, { timeout });
        const readyMs = elapsed();
        if (active) {
          const cdp = await context.newCDPSession(page);
          try {
            await replaySequence({ action: "First control", expected: "State change", settleMs: 0 },
              plan.second ? [plan.first, plan.second] : [plan.first], viewport, {
                signal: params.signal,
                beforeStep: () => page.evaluate<void>("window.__pmFirstControl.arm()"),
                send: (method, args) => cdp.send(method, args),
                evaluate: script => page.evaluate(script),
                readSnapshot: async () => { const r = await readSnapshotSafe(page); return r.ok ? r.snapshot : null; },
                pause: ms => page.waitForTimeout(ms),
              }, []);
          } finally {
            await cdp.detach().catch(() => {});
          }
        }
        await page.waitForFunction(() => (window as MeterWindow).__pmFirstControl.finished(), null, { timeout: 5000 });
        const samples = await page.evaluate<MeterSamples>("window.__pmFirstControl.read()");
        const host = { navigationStart: 0, domContentLoadedMs, bootReadyMs, readyMs, readMs: elapsed() };
        if (pageErrors.length || consoleErrors.length) samples.invalid = true;
        const assets = active && !visual
          ? correlateSealedResources(params.artifact.manifest, await page.evaluate(readCompletedResources), plan)
          : [];
        return { samples, host, assets };
      } finally {
        await context.close().catch(() => {});
      }
    };
    const pair = async (visual: boolean) => {
      const idle = await pass(false, visual);
      const repeat = visual ? await pass(false, true) : undefined;
      const { samples, host, assets } = await pass(true, visual);
      return { host, assets, page: summarizeFirstControl(plan.metric, samples, idle.samples, repeat?.samples) };
    };
    const attempt = async (visual: boolean) => {
      try { return await pair(visual); }
      catch { params.signal?.throwIfAborted(); return null; }
    };
    const timing = await attempt(false);
    const visual = timing?.page.postInput.firstVerifiedStateChangeMs != null ? await attempt(true) : null;
    return { timing, visual };
  }

  private async measureViewportCadence(
    params: PlaytestRunParams, browser: Browser, viewport: ViewportPreset, baseUrl: string, softwareWebgl?: boolean,
  ) {
    const allowedOrigin = new URL(baseUrl).origin;
    const consoleErrors: string[] = [];
    let context: BrowserContext | undefined;
    try {
      context = await this.createHardenedContext({
        browser,
        viewport,
        allowedOrigin,
        consoleErrors,
        ...(softwareWebgl ? { softwareWebgl: true } : {}),
      });
      const page = await this.openObservedPage({
        context, viewport, allowedOrigin, profile: params.profile,
        consoleErrors, waivedConsoleErrors: [], pageErrors: [],
      });
      const url = `${baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: params.profile.bootTimeoutMs });
      await waitForPlaytestBootReady(page, true, params.profile.bootTimeoutMs);
      const beforeStart = await readSnapshotSafe(page);
      if (!beforeStart.ok || beforeStart.snapshot.phase !== "playing") {
        await triggerRealStart(context, page, viewport, []);
      }
      await page.waitForTimeout(350);
      const cadence = await page.evaluate(measurePlayingAnimationFrames, 1500);
      return cadence ? summarizeFrameCadence(cadence) : undefined;
    } catch (err) {
      if (params.signal?.aborted) throw err;
      return undefined;
    } finally {
      await context?.close().catch(() => {});
    }
  }

  private async createHardenedContext(params: {
    browser: Browser;
    viewport: ViewportPreset;
    allowedOrigin: string;
    consoleErrors: string[];
    softwareWebgl?: boolean;
  }): Promise<BrowserContext> {
    const vp = params.viewport;
    const context = await params.browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      ...(vp.isMobile ? { screen: { width: vp.width, height: vp.height } } : {}),
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      ...(params.softwareWebgl ? { deviceScaleFactor: 1 } : {}),
      // P0-4: Completely disable Service Workers so no SW can intercept or cache outside sandbox routes!
      serviceWorkers: "block",
    });

    // P0-4: Strict HTTP egress isolation
    await context.route("**/*", async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
        await route.continue();
        return;
      }
      try {
        const parsed = new URL(reqUrl);
        if (parsed.origin === params.allowedOrigin) {
          await route.continue();
          return;
        }
      } catch {
        // Malformed URL blocked below
      }
      params.consoleErrors.push(`[${vp.id}] Blocked external network request: ${reqUrl}`);
      await route.abort("blockedbyclient");
    });

    // P0-4: Strict WebSocket egress isolation (blocks ws:// & wss:// BEFORE any TCP handshake!)
    await context.routeWebSocket(/.*/, (ws) => {
      const wsUrl = ws.url();
      let allowed = false;
      try {
        const parsed = new URL(wsUrl);
        const httpEquivOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
        allowed = httpEquivOrigin === params.allowedOrigin;
      } catch {
        allowed = false;
      }
      if (!allowed) {
        params.consoleErrors.push(`[${vp.id}] Blocked external WebSocket egress: ${wsUrl}`);
        ws.close({ code: 1008, reason: "Blocked external WebSocket egress" });
        return;
      }
      ws.connectToServer();
    });

    return context;
  }

  private async openObservedPage(params: {
    firstControl?: Parameters<typeof installFirstControlMeter>[0];
    reviewAudio?: import("@pressmake/protocol").ExperienceReviewRequest["audio"];
    context: BrowserContext;
    viewport: ViewportPreset;
    allowedOrigin: string;
    profile: PlaytestProfile;
    artifact?: Pick<BuiltArtifact, "outDir" | "manifest">;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    missingAssets?: string[];
    nonBlockingWarnings?: string[];
    pendingAssetChecks?: Promise<void>[];
  }): Promise<Page> {
    const vp = params.viewport;
    const page = await params.context.newPage();
    await page.addInitScript(IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN);
    await page.addInitScript(hostAudioProbeScript(params.reviewAudio));
    await page.addInitScript(INSTALL_CONTROL_TRACE);
    // An optional WebGL requirement does not identify the renderer chosen at boot.
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    if (params.firstControl) await page.addInitScript(installFirstControlMeter, params.firstControl);
    const pushMissingAsset = (formatted: string) => {
      const tagged = `[${vp.id}] ${formatted}`;
      const target = params.missingAssets ?? params.consoleErrors;
      if (!target.includes(tagged)) {
        target.push(tagged);
      }
    };
    observePageFailures(page, {
      allowedOrigin: params.allowedOrigin, artifact: params.artifact, pendingAssetChecks: params.pendingAssetChecks,
      onAssetError: pushMissingAsset,
      onPageError: message => params.pageErrors.push(`[${vp.id}] ${message}`),
      onWarning: message => params.nonBlockingWarnings?.push(`[${vp.id}] ${message}`),
      onConsoleError: message => {
        const text = `[${vp.id}] ${message}`;
        if (isConsoleErrorWaived(text, params.profile.waivedConsolePatterns)) {
          params.waivedConsoleErrors.push(text);
        } else {
          params.consoleErrors.push(text);
        }
      },
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        const u = frame.url();
        if (u !== "about:blank" && !u.startsWith(params.allowedOrigin)) {
          params.pageErrors.push(
            `[${vp.id}] Forbidden main-frame navigation outside sealed origin: ${u}`,
          );
        }
      }
    });
    return page;
  }

  private async runViewport(params: {
    browser: Browser;
    browserVersion: string;
    baseUrl: string;
    viewport: ViewportPreset;
    profile: PlaytestProfile;
    artifact?: Pick<BuiltArtifact, "outDir" | "manifest" | "artifactDigestHex">;
    seed: number;
    startSceneId: string;
    framesDir: string;
    softwareWebgl?: boolean;
    evidenceBaseDir?: string;
    measureActionCadence?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    env: RuntimeEnvironmentInfo;
    assertions: AssertionResult[];
    reviewSource?: ReviewSource;
    terminalEvidence?: TerminalOutcomeRunEvidence[];
    wheelRotationEvidence?: WheelRotationEvidence;
    frames: string[];
    quality?: ViewportQuality;
    visualReviewFrames?: VisualReviewCapturedFrameInput[];
    gpuCapabilityProbe?: GpuCapabilityProbe;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    trace: InputTraceStep[];
    behavior?: BehaviorSummary;
    hookDetected: boolean;
  }> {
    const vp = params.viewport;
    const vpStartMs = Date.now();
    let behavior: BehaviorSummary | undefined;
    let inputTrace: Omit<InputTraceStep, "tick">[] = [];
    let playingHudCapture: { png: Buffer; tick: number; timestampMs: number } | undefined;
    let actionHudCapture: { png: Buffer; tick: number; timestampMs: number } | undefined;
    let cleanActionPng: Awaited<ReturnType<typeof captureActionCanvas>>;
    let cleanCanvasCapture: { png: Buffer; tick: number; timestampMs: number } | undefined;
    const burstCaptures: HostBurstFrameCapture[] = [];
    const effectiveBootTimeoutMs = params.softwareWebgl
      ? Math.max(params.profile.bootTimeoutMs, 45_000)
      : params.profile.bootTimeoutMs;
    const readCheckpoint = async (page: Page) =>
      await readWithin({ readSnapshot: () => readSnapshotSafe(page), signal: params.signal }, 5000) ??
      { ok: false as const, error: "Snapshot read timed out" };
    const screenshotTimeoutMs = params.softwareWebgl ? 60_000 : 30_000;
    const screenshotOpts = params.softwareWebgl
      ? { timeout: screenshotTimeoutMs, animations: "disabled" as const }
      : { timeout: screenshotTimeoutMs };
    const allowedOrigin = new URL(params.baseUrl).origin;
    const consoleErrors: string[] = [];
    const waivedConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const assertions: AssertionResult[] = [];
    const frames: string[] = [];
    const trace: InputTraceStep[] = [];
    const mandatorySet = new Set(params.profile.mandatoryAssertions);
    const isMandatory = (id: string) => mandatorySet.has(id);

    const url = `${params.baseUrl}/?seed=${params.seed}&scene=${encodeURIComponent(params.startSceneId)}`;

    let env: RuntimeEnvironmentInfo = {
      browserName: "chromium",
      browserVersion: params.browserVersion,
      gpuBackend: "unknown",
      renderMode: "unknown",
      webgl2Available: false,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    };
    let hookDetected = false;
    const navigationStopped = (phase: "control" | "input", error: unknown) => {
      params.signal?.throwIfAborted();
      assertions.push(navigationFailure(vp.id, phase, error));
      return { env, assertions, frames, consoleErrors, waivedConsoleErrors, pageErrors, trace, hookDetected };
    };
    let startOk = false;
    let earlySelfTestsAssertion: AssertionResult | undefined;
    let snapCtrlStart: GameSnapshot | null = null;
    let ctrlDrained: DrainedTrajectory = { points: [], violations: [] };
    let fallbackScreenshot: string | undefined;
    let ctrlHostAudio: HostAudioObservation | undefined;
    let latestRuntimeProbe: RuntimeProbeResult | null = null;
    let latestCanvasProbe: GameplayCanvasProbe | null = null;
    const gameplayMode = params.profile.gameplayMode ?? "action";
    const replayProbe = params.profile.experienceProbe ?? params.profile.regressionProbes?.[0];
    const hasExtendedProbes = Boolean(replayProbe);
    const maxProbeControlMs = [
      ...(params.profile.experienceProbe ? [params.profile.experienceProbe] : []),
      ...(params.profile.regressionProbes ?? []),
    ].reduce((max, p) => Math.max(max, replayControlDuration(p, vp)), 0);

    // =========================================================================
    // Phase A: Cold-Start Zero-Input Control Run in Fresh Isolated Context A
    // =========================================================================
    const ctrlContext = await this.createHardenedContext({
      browser: params.browser,
      viewport: vp,
      allowedOrigin,
      consoleErrors,
      ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
    });
    const ctrlPendingAssetChecks: Promise<void>[] = [];
    const observeStartup = params.softwareWebgl && hasExtendedProbes && gameplayMode === "generic-interactive";
    try {
      const page = await this.openObservedPage({
        context: ctrlContext,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        ...(params.artifact ? { artifact: params.artifact } : {}),
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        pendingAssetChecks: ctrlPendingAssetChecks,
      });

      let navigationError: string | undefined;
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: effectiveBootTimeoutMs });
      } catch (err) {
        return navigationStopped("control", err);
      }

      const startup: ReadySnapshotCapture = { signal: params.signal };
      try {
        await waitForPlaytestBootReady(page, params.profile.requiresPressMakeHook, effectiveBootTimeoutMs,
          observeStartup ? startup : undefined);
        if (startup.snapshot?.phase !== "playing") await page.waitForTimeout(180);
      } catch (err) {
        if (params.signal?.aborted) throw err;
        navigationError = String(err);
        pageErrors.push(`[${vp.id}] ${navigationError}`);
      }

      let startInteractionError: string | undefined;
      const startControl = async (hasHook: boolean) => {
        if (navigationError) return null;
        if (hasHook) await page.evaluate(inPageInstallRecorder(gameplayMode, hasExtendedProbes));
        try {
          await triggerRealStart(ctrlContext, page, vp, trace, { requirePlaying: hasHook, replayProbe });
        } catch (err) {
          if (params.signal?.aborted) throw err;
          startInteractionError = err instanceof Error ? err.message : String(err);
        }
        return hasHook ? readCheckpoint(page) : null;
      };
      // A software WebGL query and the boot screenshot can consume several
      // gameplay seconds. Record auto-starting games before those costs shift
      // the baseline away from the input run.
      const earlySnapshot = startup.snapshot ? { ok: true as const, snapshot: startup.snapshot } :
        !navigationError && observeStartup ? await readCheckpoint(page) : null;
      const autoStart = earlySnapshot?.ok && earlySnapshot.snapshot.phase === "playing";
      const earlyControl = autoStart ? await startControl(true) : null;

      const probe = await page
        .evaluate(() => {
          const canvas = document.createElement("canvas");
          const gl2 = canvas.getContext("webgl2");
          const gl = gl2 ?? canvas.getContext("webgl");
          let vendor: string | undefined;
          let renderer: string | undefined;
          if (gl) {
            const dbg = gl.getExtension("WEBGL_debug_renderer_info");
            if (dbg) {
              vendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? "");
              renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
            } else {
              vendor = String(gl.getParameter(gl.VENDOR) ?? "");
              renderer = String(gl.getParameter(gl.RENDERER) ?? "");
            }
          }
          let runtimeGpuProbe: Partial<GpuCapabilityProbe> | null = null;
          try {
            const win = window as unknown as {
              __PRESSMAKE__?: { getGpuCapabilityProbe?: () => Partial<GpuCapabilityProbe> | null };
              __PRESSMAKE_GPU_CAPABILITY_PROBE__?: Partial<GpuCapabilityProbe>;
            };
            runtimeGpuProbe =
              win.__PRESSMAKE__?.getGpuCapabilityProbe?.() ??
              win.__PRESSMAKE_GPU_CAPABILITY_PROBE__ ??
              null;
          } catch {}
          return {
            webgl2Available: Boolean(gl2),
            vendor,
            renderer,
            scrollW: document.documentElement.scrollWidth,
            clientW: document.documentElement.clientWidth,
            hasCanvas: Boolean(document.querySelector("canvas")),
            hasHook: Boolean(
              (window as unknown as { __PRESSMAKE__?: { getSnapshot?: unknown } }).__PRESSMAKE__
                ?.getSnapshot,
            ),
            isSecureContext: Boolean(window.isSecureContext),
            hasNavigatorGpu: Boolean(typeof navigator !== "undefined" && "gpu" in navigator && (navigator as { gpu?: unknown }).gpu),
            runtimeGpuProbe,
          };
        })
        .catch(() => ({
          webgl2Available: false,
          vendor: undefined,
          renderer: undefined,
          scrollW: 0,
          clientW: 0,
          hasCanvas: false,
          hasHook: false,
          isSecureContext: false,
          hasNavigatorGpu: false,
          runtimeGpuProbe: null,
        }));

      latestRuntimeProbe = {
        webgl2Available: probe.webgl2Available,
        ...(probe.vendor ? { vendor: probe.vendor } : {}),
        ...(probe.renderer ? { renderer: probe.renderer } : {}),
        scrollW: probe.scrollW,
        clientW: probe.clientW,
        hasCanvas: probe.hasCanvas,
        hasHook: probe.hasHook,
        isSecureContext: probe.isSecureContext,
        hasNavigatorGpu: probe.hasNavigatorGpu,
        runtimeGpuProbe: probe.runtimeGpuProbe,
      };

      hookDetected = probe.hasHook;
      env = {
        browserName: "chromium",
        browserVersion: params.browserVersion,
        gpuBackend: probe.renderer
          ? probe.renderer.slice(0, 80)
          : probe.webgl2Available
            ? "webgl2"
            : "canvas2d",
        ...(probe.vendor ? { gpuVendor: probe.vendor } : {}),
        ...(probe.renderer ? { gpuRenderer: probe.renderer } : {}),
        renderMode: classifyRenderMode(probe.renderer),
        webgl2Available: probe.webgl2Available,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      };

      const frameMenu = path.join(params.framesDir, `01-${vp.id}-menu.png`);
      let capturedMenu = false;
      try {
        decodeStandardPngRgba(await page.screenshot({ path: frameMenu, ...screenshotOpts }));
        capturedMenu = true;
        fallbackScreenshot = frameMenu;
        frames.push(frameMenu);
      } catch (err) {
        if (params.signal?.aborted) throw err;
        pageErrors.push(
          `[${vp.id}] Failed to capture menu evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Assertion 1: boot_no_errors
      const bootOk =
        !navigationError &&
        pageErrors.length === 0 &&
        consoleErrors.length === 0 &&
        probe.hasCanvas;
      assertions.push({
        id: "boot_no_errors",
        viewportId: vp.id,
        name: "Boot cleanly without errors and render canvas",
        mandatory: isMandatory("boot_no_errors"),
        passed: bootOk,
        ...(capturedMenu ? { screenshotPath: frameMenu } : {}),
        ...(bootOk
          ? {}
          : {
              message: !probe.hasCanvas
                ? "No <canvas> element rendered on boot"
                : `Runtime errors on boot: ${[...pageErrors, ...consoleErrors].join(" | ")}`,
            }),
      });

      // Assertion 2: no_horizontal_overflow
      const overflowOk = !navigationError && probe.scrollW <= probe.clientW + 1;
      assertions.push({
        id: "no_horizontal_overflow",
        viewportId: vp.id,
        name: "No horizontal layout overflow",
        mandatory: isMandatory("no_horizontal_overflow"),
        passed: overflowOk,
        ...(overflowOk
          ? {}
          : {
              message: formatHorizontalOverflowFailureMessage(navigationError, probe.scrollW, probe.clientW),
            }),
      });

      const menuSnapRes = autoStart ? earlySnapshot : !navigationError && probe.hasHook
        ? await readCheckpoint(page)
        : { ok: false as const, error: "Hook missing" };
      if (!menuSnapRes.ok && !navigationError && probe.hasHook) {
        pageErrors.push(`[${vp.id}] Malformed __PRESSMAKE__ snapshot on boot: ${menuSnapRes.error}`);
      } else if (menuSnapRes.ok) {
        const missingMenu = missingRequiredMetrics(menuSnapRes.snapshot, gameplayMode);
        if (missingMenu.length > 0) {
          ctrlDrained.violations.push(`boot/menu snapshot missing metrics: ${missingMenu.join(", ")}`);
        }
      }

      const snapCtrlStartRes = autoStart ? earlyControl : await startControl(probe.hasHook);
      snapCtrlStart = snapCtrlStartRes?.ok ? snapCtrlStartRes.snapshot : null;
      if (snapCtrlStartRes && !snapCtrlStartRes.ok) {
        ctrlDrained.violations.push(`start snapshot malformed: ${snapCtrlStartRes.error}`);
      } else if (snapCtrlStart) {
        const missingStart = missingRequiredMetrics(snapCtrlStart, gameplayMode);
        if (missingStart.length > 0) {
          ctrlDrained.violations.push(`start snapshot missing metrics: ${missingStart.join(", ")}`);
        }
      }

      // Assertion 3: seed_and_scene_bound
      const seedSceneOk = Boolean(
        snapCtrlStart &&
          snapCtrlStart.seed === params.seed &&
          snapCtrlStart.sceneId === params.startSceneId,
      );
      assertions.push({
        id: "seed_and_scene_bound",
        viewportId: vp.id,
        name: "Runtime honors exact requested seed and startSceneId",
        mandatory: isMandatory("seed_and_scene_bound"),
        passed: seedSceneOk,
        ...(seedSceneOk
          ? {}
          : {
              message: snapCtrlStart
                ? `Seed/scene mismatch: runtime=(seed=${snapCtrlStart.seed}, scene=${snapCtrlStart.sceneId}), expected=(seed=${params.seed}, scene=${params.startSceneId})`
                : "Snapshot unavailable to verify seed & scene binding",
            }),
      });

      // Assertion 4: start_transitions_to_playing
      startOk = !startInteractionError && Boolean(snapCtrlStart && snapCtrlStart.phase === "playing");

      if (startOk && probe.hasHook) {
        if (maxProbeControlMs > 0) {
          if (env.renderMode === "software" && params.profile.experienceProbe && snapCtrlStart && gameplayMode === "generic-interactive") {
            await observeIdlePlayback({
              softwareRendering: true, signal: params.signal,
              readSnapshot: async () => { const r = await readSnapshotSafe(page); return r.ok ? r.snapshot : null; },
              pause: ms => page.waitForTimeout(ms),
            }, snapCtrlStart, maxProbeControlMs);
          } else await page.waitForTimeout(maxProbeControlMs);
        }
        const controlEnd = params.profile.experienceProbe ? (params.softwareWebgl ? 60 : 36) :
          gameplayMode === "action" ? ACTION_CONTROL_END_TICK :
            gameplayMode === "sandbox-pointer" ? SANDBOX_CONTROL_END_TICK : 36;
        await waitForRecordedTick(page, controlEnd, params.softwareWebgl ? 5000 : 3500);
        if (gameplayMode === "generic-interactive") {
          // A slow GPU can batch many fixed simulation steps per paint. Finish an
          // incomplete idle control via the game's own step hook where available.
          // Only snapshots actually emitted by the game are usable for comparison.
          await page.evaluate(target => {
            const hook = (window as unknown as { __PRESSMAKE__?: {
              getSnapshot(): GameSnapshot; step?(ticks: number): unknown;
            } }).__PRESSMAKE__;
            const state = hook?.getSnapshot();
            if (state?.phase === "playing" && state.tick < target && state.tick > 0) {
              hook?.step?.(target - state.tick);
            }
          }, controlEnd);
        }
        const drained = await drainRecordedTrajectory(page, gameplayMode);
        ctrlDrained = {
          points: drained.points,
          violations: [...ctrlDrained.violations, ...drained.violations],
        };
        ctrlHostAudio = await readHostAudioObservationSafe(page, params.signal);
      }

      const framePlaying = path.join(params.framesDir, `02-${vp.id}-playing.png`);
      let capturedPlaying = false;
      try {
        const playingBuf = await page.screenshot({ path: framePlaying, ...screenshotOpts });
        decodeStandardPngRgba(playingBuf);
        capturedPlaying = true;
        fallbackScreenshot = framePlaying;
        frames.push(framePlaying);
        playingHudCapture = {
          png: playingBuf,
          tick: ctrlDrained.points.at(-1)?.snapshot.tick ?? 0,
          timestampMs: Math.max(0, Date.now() - vpStartMs),
        };
      } catch (err) {
        if (params.signal?.aborted) throw err;
        pageErrors.push(
          `[${vp.id}] Failed to capture playing evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      await Promise.allSettled(ctrlPendingAssetChecks);
      const ctrlRawHealth = await page
        .evaluate<unknown>(IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN)
        .catch(() => null);
      const ctrlHealth = parseInPageDeliveryHealthSnapshot(ctrlRawHealth);
      const ctrlExtraHealth = collectInPageHealthFailures({
        snapshot: ctrlHealth,
        viewportId: vp.id,
        allowedOrigin,
        existingPageErrors: pageErrors,
        existingConsoleErrors: consoleErrors,
      });
      for (const pe of ctrlExtraHealth.extraPageErrors) pageErrors.push(pe);
      for (const ma of ctrlExtraHealth.extraMissingAssets) {
        if (!consoleErrors.includes(ma)) consoleErrors.push(ma);
      }
      if (ctrlHealth?.webglContextLost) {
        const lostMsg = `[${vp.id}] [BLANK_FRAME:CONTEXT_LOST] WebGL rendering context was lost during gameplay`;
        if (!pageErrors.includes(lostMsg)) pageErrors.push(lostMsg);
      }

      assertions.push({
        id: "start_transitions_to_playing",
        viewportId: vp.id,
        name: "Game reaches playing phase automatically or through real start input",
        mandatory: isMandatory("start_transitions_to_playing"),
        passed: startOk,
        ...(capturedPlaying ? { screenshotPath: framePlaying } : {}),
        ...(snapCtrlStart ? { tick: snapCtrlStart.tick } : {}),
        ...(startOk
          ? {}
          : {
              message: startInteractionError
                ? `Start interaction failed: ${startInteractionError}`
                : snapCtrlStart
                  ? `Expected phase='playing' after start, got '${snapCtrlStart.phase}'`
                  : "Could not confirm playing phase transition via __PRESSMAKE__",
            }),
      });
      if (!startOk && (hookDetected || isMandatory("game_self_tests"))) {
        earlySelfTestsAssertion = await executeGameSelfTests(
          script => page.evaluate(script),
          vp.id,
          { required: isMandatory("game_self_tests") },
        );
      }
    } finally {
      await ctrlContext.close().catch(() => {});
    }

    // =========================================================================
    // Phase B: IDENTICAL Cold-Start Real-Input Run in Fresh Isolated Context B
    // (Same cold boot + Start flow as Phase A -> eliminates any Restart-leak false positive!)
    // + Phase C: Real Restart Cleanliness & Post-Restart Determinism Verification
    // =========================================================================
    let quality: ViewportQuality | undefined;
    const cardCapture = params.profile.uiCraftProfile === "fighting-ui-v1" ? undefined :
      createCardCapture(vp.id, params.seed, params.artifact?.artifactDigestHex, params.signal);
    let baseControl: DrainedTrajectory = ctrlDrained;
    let experienceAssertionIndex = -1;
    let missingOutcomeTick: number | undefined;
    const inputContext = await this.createHardenedContext({
      browser: params.browser,
      viewport: vp,
      allowedOrigin,
      consoleErrors,
      ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
    });
    try {
      const page = await this.openObservedPage({
        context: inputContext,
        viewport: vp,
        allowedOrigin,
        profile: params.profile,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
      });

      let inputDrained: DrainedTrajectory = { points: [], violations: [] };
      let inputInteractionError: string | undefined;
      let probeResult: string | undefined;
      let probeError: string | undefined;
      let actionCadence: RuntimeEnvironmentInfo["actionFrameCadence"];
      let representativeAudio: ReturnType<typeof observeRepresentativeAudio>;
      let preInputHostAudio: HostAudioObservation | undefined;
      let actionHostAudio: HostAudioObservation | undefined;
      let beforeInputFrame: string | undefined;
      let snapInputStart: GameSnapshot | null = null;
      let inputDelivery: InputDeliveryBoundary | null = null;
      let gestureEvidence: MobileGestureProbeEvidence | undefined;
      let snapInputEnd: GameSnapshot | null = null;
      let snapAfterRestart: GameSnapshot | null = null;
      let postRestartDrained: RestartTrajectory = { points: [], violations: [] };
      let finalRestartError: string | undefined;

      if (startOk && hookDetected) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: effectiveBootTimeoutMs });
        } catch (err) {
          return navigationStopped("input", err);
        }
        try {
          const startup: ReadySnapshotCapture = { signal: params.signal };
          await waitForPlaytestBootReady(page, true, effectiveBootTimeoutMs, observeStartup ? startup : undefined);
          if (!startup.snapshot) await page.waitForTimeout(160);
          await page.evaluate(inPageInstallRecorder(gameplayMode, hasExtendedProbes));

          // Apply the same start policy as the independent control run.
          await triggerRealStart(inputContext, page, vp, trace, { replayProbe });

          let snapInStartRes = await readSnapshotSafe(page);
          const earliestCtrlTick = Math.min(
            ...(snapCtrlStart ? [snapCtrlStart.tick] : []),
            ...ctrlDrained.points.map((pt) => pt.tick),
          );
          if (
            snapInStartRes.ok &&
            snapInStartRes.snapshot.phase === "playing" &&
            Number.isFinite(earliestCtrlTick) &&
            snapInStartRes.snapshot.tick < earliestCtrlTick
          ) {
            await waitForRecordedTick(page, earliestCtrlTick, params.softwareWebgl ? 3000 : 800);
            snapInStartRes = await readSnapshotSafe(page);
          }
          snapInputStart = snapInStartRes.ok ? snapInStartRes.snapshot : null;
          if (!snapInStartRes.ok) {
            inputDrained.violations.push(`input-run start snapshot malformed: ${snapInStartRes.error}`);
          } else {
            const missingInStart = missingRequiredMetrics(snapInStartRes.snapshot, gameplayMode);
            if (missingInStart.length > 0) {
              inputDrained.violations.push(
                `input-run start snapshot missing metrics: ${missingInStart.join(", ")}`,
              );
            }
          }

          await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
          const firstInputTraceIndex = trace.length;
          const gesture = vp.hasTouch && !params.profile.experienceProbe
            ? await findDeclaredMobileGesture(vp, { evaluate: script => page.evaluate(script) }) ??
              await findDomMobileGesture(vp, script => page.evaluate(script))
            : undefined;
          if (params.profile.experienceProbe) {
            const probe = params.profile.experienceProbe;
            const before = path.join(params.framesDir, "02-" + vp.id + "-before-input.png");
            decodeStandardPngRgba(await page.screenshot({ path: before, ...screenshotOpts }));
            beforeInputFrame = before;
            frames.push(before);
            preInputHostAudio = await readHostAudioObservationSafe(page, params.signal);

            const cdp = await inputContext.newCDPSession(page);
            if (params.measureActionCadence) await page.evaluate(armRepresentativeCadence).catch(() => {});
            try {
              probeResult = await replayExperience(probe, vp, {
                softwareRendering: env.renderMode === "software",
                signal: params.signal,
                send: (method, args) => cdp.send(method, args),
                evaluate: script => page.evaluate(script),
                readSnapshot: async () => { const r = await readSnapshotSafe(page); return r.ok ? r.snapshot : null; },
                pause: ms => page.waitForTimeout(ms),
              }, trace);
            } catch (err) {
              if (params.signal?.aborted) throw err;
              probeError = err instanceof Error ? err.message : String(err);
            } finally {
              if (params.measureActionCadence) {
                const stamps = await page.evaluate<number[] | null>("window.__pmTakeRepresentativeCadence?.() ?? null").catch(() => null);
                actionCadence = summarizeRepresentativeCadence(stamps);
              }
              await cdp.detach().catch(() => {});
            }
            // Separate input delivery from simulation progress. The screenshot
            // below waits for the compositor, after the recorder sees a response tick.
            const boundary = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
            if (boundary) await waitForRecordedTick(page, boundary.tick + 1, params.softwareWebgl ? 5000 : 3500);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained.points.push(...drained.points);
            inputDrained.violations.push(...drained.violations);
          } else if (gesture) {
            const cdp = await inputContext.newCDPSession(page);
            try {
              gestureEvidence = await runMobileGestureProbe(gesture, vp, {
                send: (method, args) => cdp.send(method, args),
                evaluate: script => page.evaluate(script),
                readSnapshot: async () => { const result = await readSnapshotSafe(page); return result.ok ? result.snapshot : null; },
                pause: ms => page.waitForTimeout(ms),
              });
            } finally {
              await cdp.detach().catch(() => {});
            }
            const delivery = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
            if (delivery?.nativeTouch) trace.push({ tick: delivery.tick, action: "pointer_tap", xRatio: delivery.nativeTouch.x / vp.width, yRatio: delivery.nativeTouch.y / vp.height });
            await waitForRecordedTick(page, actionRecordingEndTick(snapInputStart?.tick ?? 1, delivery?.tick), 3000);
            inputDrained = await drainRecordedTrajectory(page, gameplayMode);
          } else if (vp.hasTouch && gameplayMode === "sandbox-pointer") {
            // Illustrative or secondary action buttons must not steal input from a pointer sandbox.
            const startTick = snapInputStart?.tick ?? 1;
            const drag = await nativeTouchDragHoldUntilTick(inputContext, page, Math.max(startTick + 16, 28), 2800);
            trace.push(canvasTouchDragTrace(startTick, drag, vp.width, vp.height));
            const delivery = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
            await waitForRecordedTick(page, actionRecordingEndTick(startTick, delivery?.tick), 3000);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (vp.hasTouch) {
            const touchForward = page.locator('[data-pm-action="move-forward"], #touch-forward').first();
            const touchBoost = page.locator("#touch-boost");
            const touchRight = page.locator("#touch-right");
            const startTick = snapInputStart?.tick ?? 1;
            let sentCanonicalTouch = false;
            if (await touchForward.isVisible()) {
              sentCanonicalTouch = true;
              const selector = await touchForward.getAttribute("data-pm-action") === "move-forward"
                ? '[data-pm-action="move-forward"]' : "#touch-forward";
              trace.push({ tick: startTick, action: "click_selector", selector });
              await nativeTouchHoldForTicks(inputContext, page, touchForward, 28, 3500);
            }
            if ((await touchBoost.count()) > 0 && (await touchBoost.isVisible())) {
              // A preceding hold may already have advanced dozens of simulation
              // ticks. Do not timestamp the second action before the first one.
              const beforeBoost = sentCanonicalTouch ? await readSnapshotSafe(page) : null;
              trace.push({ tick: beforeBoost?.ok ? beforeBoost.snapshot.tick : startTick, action: "click_selector", selector: "#touch-boost" });
              sentCanonicalTouch = true;
              await nativeTouchHoldForTicks(inputContext, page, touchBoost.first(), 10, 2200);
            }
            const midSnapRes = await readSnapshotSafe(page);
            const midTick = midSnapRes.ok ? midSnapRes.snapshot.tick : startTick + 10;
            if ((await touchRight.count()) > 0 && (await touchRight.isVisible())) {
              sentCanonicalTouch = true;
              trace.push({ tick: midTick, action: "click_selector", selector: "#touch-right" });
              await nativeTouchHoldForTicks(inputContext, page, touchRight.first(), 14, 2500);
            }
            if (!sentCanonicalTouch) {
              // Blank-project / custom games often name mobile D-pad buttons or canvas drag differently.
              // Discover visible generic directional touch controls first, then fall back to a real
              // native CDP touch-drag on the game canvas so trusted mobile input is always exercised!
              const genericTouch = await findGenericMobileTouchTarget(page);
              if (genericTouch) {
                trace.push({ tick: startTick, action: "click_selector", selector: genericTouch.selectorLabel });
                await nativeTouchHoldForTicks(inputContext, page, genericTouch.locator, 18, 2800);
              }
              const afterBtnSnap = await readSnapshotSafe(page);
              const movedAfterBtn =
                snapInputStart && afterBtnSnap.ok
                  ? Math.hypot(
                      (typeof afterBtnSnap.snapshot.metrics.playerX === "number" ? afterBtnSnap.snapshot.metrics.playerX : 0) -
                        (typeof snapInputStart.metrics.playerX === "number" ? snapInputStart.metrics.playerX : 0),
                      (typeof afterBtnSnap.snapshot.metrics.playerY === "number" ? afterBtnSnap.snapshot.metrics.playerY : 0) -
                        (typeof snapInputStart.metrics.playerY === "number" ? snapInputStart.metrics.playerY : 0),
                    )
                  : 0;
              if (!genericTouch || movedAfterBtn < 0.25) {
                const dragStartTick = afterBtnSnap.ok ? afterBtnSnap.snapshot.tick : startTick + 12;
                const drag = await nativeTouchDragHoldUntilTick(
                  inputContext,
                  page,
                  Math.max(dragStartTick + 16, 28),
                  2800,
                );
                trace.push(canvasTouchDragTrace(dragStartTick, drag, vp.width, vp.height));
              }
            }
            const delivery = gameplayMode === "action"
              ? await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN) : null;
            await waitForRecordedTick(page, delivery ? actionRecordingEndTick(startTick, delivery.tick) : 28, 3000);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (gameplayMode === "sandbox-pointer") {
            const canvas = page.locator("canvas").first();
            const box = (await canvas.count().catch(() => 0)) > 0
              ? await canvas.boundingBox({ timeout: 3000 }).catch(() => null)
              : null;
            const cx = box ? Math.round(box.x + box.width * 0.48) : Math.round(vp.width * 0.48);
            const cy = box ? Math.round(box.y + box.height * 0.52) : Math.round(vp.height * 0.52);
            const dx1 = box ? Math.round(box.x + box.width * 0.38) : Math.round(vp.width * 0.38);
            const dx2 = box ? Math.round(box.x + box.width * 0.62) : Math.round(vp.width * 0.62);
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "pointer_tap", xRatio: 0.48, yRatio: 0.52 });
            await page.mouse.click(cx, cy);
            await page.waitForTimeout(80);
            await page.mouse.move(dx1, cy);
            await page.mouse.down();
            await page.mouse.move(dx2, cy + 24, { steps: 8 });
            await page.mouse.up();
            await waitForRecordedTick(page, 28, 3500);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else if (gameplayMode === "generic-interactive") {
            const startTick = snapInputStart?.tick ?? 1;
            trace.push({ tick: startTick, action: "key_down", key: "Space" });
            trace.push({ tick: startTick, action: "key_down", key: "ArrowRight" });
            trace.push({ tick: startTick, action: "key_down", key: "KeyD" });
            await page.keyboard.down("Space");
            await page.keyboard.down("ArrowRight");
            await page.keyboard.down("KeyD");
            try {
              await waitForRecordedTick(page, Math.max(startTick + 12, 16), 1800);
            } finally {
              await page.keyboard.up("KeyD").catch(() => {});
              await page.keyboard.up("ArrowRight").catch(() => {});
              await page.keyboard.up("Space").catch(() => {});
            }
            const midSnapRes = await readSnapshotSafe(page);
            const midTick = midSnapRes.ok ? midSnapRes.snapshot.tick : Math.max(startTick + 12, 16);
            trace.push({ tick: midTick, action: "key_up", key: "KeyD" });
            trace.push({ tick: midTick, action: "key_up", key: "ArrowRight" });
            trace.push({ tick: midTick, action: "key_up", key: "Space" });

            const canvas = page.locator("canvas").first();
            const box = (await canvas.count().catch(() => 0)) > 0
              ? await canvas.boundingBox({ timeout: 3000 }).catch(() => null)
              : null;
            const cx = box ? Math.round(box.x + box.width * 0.48) : Math.round(vp.width * 0.48);
            const cy = box ? Math.round(box.y + box.height * 0.52) : Math.round(vp.height * 0.52);
            const dx1 = box ? Math.round(box.x + box.width * 0.38) : Math.round(vp.width * 0.38);
            const dx2 = box ? Math.round(box.x + box.width * 0.62) : Math.round(vp.width * 0.62);
            trace.push({ tick: midTick, action: "pointer_tap", xRatio: 0.48, yRatio: 0.52 });
            await page.mouse.click(cx, cy);
            await page.waitForTimeout(80);
            await page.mouse.move(dx1, cy);
            await page.mouse.down();
            try {
              await page.mouse.move(dx2, cy + 24, { steps: 8 });
            } finally {
              await page.mouse.up().catch(() => {});
            }
            await waitForRecordedTick(page, 28, 2500);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
          } else {
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "Space" });
            trace.push({ tick: snapInputStart?.tick ?? 1, action: "key_down", key: "ArrowRight" });
            await page.keyboard.down("Space");
            await page.keyboard.down("ArrowRight");
            try {
              const delivery = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
              await waitForRecordedTick(page, actionRecordingEndTick(snapInputStart?.tick ?? 0, delivery?.tick, 24), 3500);
            } finally {
              await page.keyboard.up("ArrowRight").catch(() => {});
              await page.keyboard.up("Space").catch(() => {});
            }
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            inputDrained = {
              points: drained.points,
              violations: [...inputDrained.violations, ...drained.violations],
            };
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "ArrowRight" });
            trace.push({ tick: inputDrained.points.at(-1)?.tick ?? 28, action: "key_up", key: "Space" });
          }
          inputDelivery = await page.evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN);
          const firstInput = trace[firstInputTraceIndex];
          if (firstInput && inputDelivery) firstInput.tick = inputDelivery.tick;
          inputTrace = trace.slice(firstInputTraceIndex).map(({ tick, ...command }) => command);
        } catch (err) {
          if (params.signal?.aborted) throw err;
          inputInteractionError = err instanceof Error ? err.message : String(err);
        }
      }

      const fallbackEndRes = !inputDrained.points.at(-1) && hookDetected ? await readSnapshotSafe(page) : null;
      snapInputEnd =
        inputDrained.points.at(-1)?.snapshot ?? (fallbackEndRes?.ok ? fallbackEndRes.snapshot : null);

      const frameAction = path.join(params.framesDir, `03-${vp.id}-action.png`);
      if (startOk && hookDetected) await page.evaluate(IN_PAGE_PAUSE_ACTION_TIMING_FN);
      let capturedAction = false;
      try {
        const actionBuf = await page.screenshot({ path: frameAction, ...screenshotOpts });
        decodeStandardPngRgba(actionBuf);
        capturedAction = true;
        fallbackScreenshot = frameAction;
        frames.push(frameAction);
        actionHudCapture = {
          png: actionBuf,
          tick: snapInputEnd?.tick ?? 0,
          timestampMs: Math.max(0, Date.now() - vpStartMs),
        };
      } catch (err) {
        if (params.signal?.aborted) throw err;
        pageErrors.push(
          `[${vp.id}] Failed to capture action evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Assertion 5: real_input_moves_player (identical cold-start baseline + zero missing telemetry + exact same-tick!)
      if (params.profile.experienceProbe) {
        if (startOk && hookDetected && !inputInteractionError && !probeError && params.profile.experienceProbe.metric) {
          actionHostAudio = await readHostAudioObservationSafe(page, params.signal);
        }
        const outcome = await assessExperienceResult({
          probe: params.profile.experienceProbe, result: probeResult, error: probeError ?? inputInteractionError,
          control: ctrlDrained, active: inputDrained, deliveryTick: inputDelivery?.tick,
          onMissingControl: tick => { missingOutcomeTick = tick; },
          before: beforeInputFrame, after: capturedAction ? frameAction : undefined,
        });
        if (outcome.passed && actionCadence) env.actionFrameCadence = actionCadence;
        experienceAssertionIndex = assertions.length;
        assertions.push({
          id: "representative_action_replayed", viewportId: vp.id, name: params.profile.experienceProbe.action,
          mandatory: true, ...outcome,
          ...(capturedAction ? { screenshotPath: frameAction } : {}),
        });
      }

      const inputCheck = inputInteractionError
        ? { ok: false, reason: `Input interaction failed: ${inputInteractionError}` }
        : evaluateSameTickDifferential(
            ctrlDrained,
            inputDrained,
            snapCtrlStart,
            snapInputStart,
            inputDelivery,
            gameplayMode,
          );

      const inputAssertionIndex = assertions.length;
      assertions.push({
        id: "real_input_moves_player",
        viewportId: vp.id,
        name: "Real player input demonstrably diverges from identical cold-start baseline at matched simulation tick",
        mandatory: isMandatory("real_input_moves_player"),
        passed: inputCheck.ok,
        ...(capturedAction ? { screenshotPath: frameAction } : {}),
        ...(snapInputEnd ? { tick: snapInputEnd.tick } : {}),
        ...((inputCheck.reason ?? inputCheck.detail) ? { message: inputCheck.reason ?? inputCheck.detail } : {}),
      });

      if (inputCheck.ok && params.profile.visualGateMode === "visual-review-v2") {
        if (params.profile.engineId === "phaser-2d" && snapInputEnd && assertions[experienceAssertionIndex]?.passed) {
          cleanActionPng = await captureActionCanvas(script => page.evaluate(script), snapInputEnd, params.signal);
        }
        await page.evaluate(IN_PAGE_FINISH_ACTION_TIMING_FN);
      }

      const frameRestart = path.join(params.framesDir, `04-${vp.id}-restarted.png`);
      let restartAttempted = false;
      let capturedRestart = false;
      let restartFrame: { png: Buffer; before: GameSnapshot; snapshot: GameSnapshot } | undefined;
      const captureRestart = async () => {
        restartAttempted = true;
        try {
          const canReuse = env.renderMode === "software" && params.profile.experienceProbe && params.profile.engineId === "three-3d";
          const before = canReuse ? await readCheckpoint(page) : null;
          const png = await page.screenshot({ path: frameRestart, ...screenshotOpts });
          const after = before?.ok ? await readCheckpoint(page) : null;
          decodeStandardPngRgba(png);
          if (before?.ok && after?.ok) restartFrame = { png, before: before.snapshot, snapshot: after.snapshot };
          capturedRestart = true;
          frames.push(frameRestart);
        } catch (err) {
          if (params.signal?.aborted) throw err;
          pageErrors.push(
            `[${vp.id}] Failed to capture restarted evidence screenshot: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

      // Phase C: Trigger REAL restart after non-trivial progress & verify clean reset + post-restart determinism!
      let snapBeforeRestart = snapInputEnd;
      let preResetEnd: GameSnapshot | null = null;
      if (startOk && hookDetected && !inputInteractionError) {
        try {
          const before = await readCheckpoint(page);
          if (before.ok) {
            snapBeforeRestart = before.snapshot;
            preResetEnd = before.snapshot;
          }
          if (assertions[experienceAssertionIndex]?.passed && params.profile.experienceProbe?.metric) {
            representativeAudio = observeRepresentativeAudio({
              metric: params.profile.experienceProbe.metric,
              delivery: inputDelivery,
              active: inputDrained,
              idle: ctrlDrained,
              hostAudio: actionHostAudio,
              preInputHostAudio,
              idleHostAudio: ctrlHostAudio,
              preResetEnd,
            });
          }
          await cardCapture?.sample({
            includeControls: params.profile.uiCraftProfile === "advisory",
            evaluate: script => page.evaluate(script),
            capture: () => page.screenshot(screenshotOpts),
          });
          const preRestartTick = snapBeforeRestart?.tick ?? 26;
          await page.evaluate(IN_PAGE_ARM_RESTART_FN);
          await triggerRealRestart(inputContext, page, vp.hasTouch, trace, preRestartTick);
          const waitForReset = (timeout: number) =>
            page
              .waitForFunction(
                (beforeTick: number) => {
                  if ((window as unknown as { __pmRestart?: { observed: boolean } }).__pmRestart?.observed) return true;
                  const hook = (window as unknown as {
                    __PRESSMAKE__?: { getSnapshot?: () => { phase?: string; tick?: number } };
                  }).__PRESSMAKE__;
                  const snap = hook?.getSnapshot?.();
                  if (!snap || typeof snap.tick !== "number") return false;
                  return snap.phase === "menu" || snap.tick < beforeTick || snap.tick <= 2;
                },
                preRestartTick,
                { timeout, polling: 20 },
              )
              .then(() => true, () => false);
          let resetObserved = await waitForReset(vp.hasTouch ? 650 : 250);
          if (!resetObserved && vp.hasTouch) {
            for (const selector of REAL_RESTART_SELECTORS) {
              const button = page.locator(selector).first();
              if (!await isLocatorUnobscured(button)) continue;
              if (await button.isDisabled()) break;
              await button.tap({ timeout: 10_000 }).catch(() => {});
              resetObserved = await waitForReset(800);
              break;
            }
          }
          await waitForPlaytestBootReady(page, true, effectiveBootTimeoutMs);
          if (gameplayMode === "action") await page.waitForTimeout(80);
          const boundary = await page.evaluate<RestartBoundary | null>(IN_PAGE_TAKE_RESTART_FN);
          if (gameplayMode !== "action") await page.waitForTimeout(80);
          const snapAfterRes = await readCheckpoint(page);
          if (!snapAfterRes.ok) {
            postRestartDrained.violations.push(`post-restart snapshot malformed: ${snapAfterRes.error}`);
          } else {
            ({ before: snapBeforeRestart, after: snapAfterRestart } =
              restartCheckpoints(snapBeforeRestart, snapAfterRes.snapshot, boundary, gameplayMode));
          }
          // If restart returns to menu, re-enter playing via the real Start control so post-restart
          // dynamics and seed/scene binding are ALWAYS verified (never skipped!)
          const maxCtrlTick = ctrlDrained.points.at(-1)?.tick;
          const postRestartTimeoutMs = params.softwareWebgl ? 5000 : 3000;
          const recordRestart = async (restart: GameSnapshot) => {
            const target = postRestartRecordingEndTick(restart.tick, maxCtrlTick);
            const controlTicks = gameplayMode === "generic-interactive"
              ? ctrlDrained.points.filter(pt => pt.tick >= target).map(pt => pt.tick) : [];
            // Stop at the first observed shared endpoint, even when one rAF
            // advances several ticks and the next CDP round trip sees a later one.
            if (controlTicks.length) {
              await page.evaluate(ticks => {
                const recorder = window as unknown as { __pmRestartEnds?: Set<number> };
                recorder.__pmRestartEnds = new Set(ticks);
              }, controlTicks);
            }
            if (env.renderMode === "software" && controlTicks.length && restart.elapsedSec !== undefined) {
              // Keep recording through the required restart screenshot. A slow
              // compositor can spend the first paint at tick zero after reset.
              // The recorder still stops exactly at the first shared endpoint.
              await captureRestart();
              await observeIdlePlayback({
                softwareRendering: true, signal: params.signal,
                readSnapshot: async () => {
                  const point = await page.evaluate("window.__pmSamples?.at(-1) ?? window.__PRESSMAKE__?.getSnapshot?.()");
                  return GameSnapshotSchema.safeParse(point).data ?? null;
                },
                pause: ms => page.waitForTimeout(ms),
              }, restart, postRestartTimeoutMs, tick => controlTicks.includes(tick));
            } else await waitForRecordedTick(page, target, postRestartTimeoutMs);
            const drained = await drainRecordedTrajectory(page, gameplayMode);
            postRestartDrained = {
              points: drained.points,
              liveTick: restart.tick,
              ...(controlTicks.length ? { restartTargetTick: controlTicks[0]! } : {}),
              violations: [...postRestartDrained.violations, ...drained.violations],
            };
          };
          if (snapAfterRes.ok && snapAfterRes.snapshot.phase === "menu") {
            await page.evaluate(IN_PAGE_CLEAR_RECORDER_FN);
            await triggerRealStart(inputContext, page, vp, trace);
            const afterMenuStartRes = await readCheckpoint(page);
            if (!afterMenuStartRes.ok) {
              postRestartDrained.violations.push(
                `post-restart start snapshot malformed: ${afterMenuStartRes.error}`,
              );
            } else if (afterMenuStartRes.snapshot.phase !== "playing") {
              postRestartDrained.violations.push(
                `post-restart start did not enter playing phase (got '${afterMenuStartRes.snapshot.phase}')`,
              );
            } else {
              if (
                afterMenuStartRes.snapshot.seed !== params.seed ||
                afterMenuStartRes.snapshot.sceneId !== params.startSceneId
              ) {
                postRestartDrained.violations.push(
                  `post-restart start changed seed/scene: got (seed=${afterMenuStartRes.snapshot.seed}, scene=${afterMenuStartRes.snapshot.sceneId}), expected (seed=${params.seed}, scene=${params.startSceneId})`,
                );
              }
              await recordRestart(afterMenuStartRes.snapshot);
            }
          } else if (snapAfterRes.ok && snapAfterRes.snapshot.phase === "playing") {
            await recordRestart(snapAfterRes.snapshot);
          }
        } catch (err) {
          if (params.signal?.aborted) throw err;
          finalRestartError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!restartAttempted) await captureRestart();

      // Assertion 6: restart_resets_state_cleanly (state reset + seed/scene preserved + zero telemetry drops + matches cold-start zero-input baseline!)
      const restartCheck = finalRestartError
        ? { ok: false, reason: `Restart interaction failed: ${finalRestartError}` }
        : evaluateRestartCleanliness(
            snapInputStart,
            snapBeforeRestart,
            snapAfterRestart,
            ctrlDrained.points,
            postRestartDrained,
            params.seed,
            params.startSceneId,
            gameplayMode,
            representativeAudio?.gestureUnlockProof,
          );
      const restartAssertionIndex = assertions.length;
      assertions.push({
        id: "restart_resets_state_cleanly",
        viewportId: vp.id,
        name: "Real restart resets score, hull, progress, boost, upgrades, tick, position, and baseline dynamics cleanly",
        mandatory: isMandatory("restart_resets_state_cleanly"),
        passed: restartCheck.ok,
        ...(capturedRestart ? { screenshotPath: frameRestart } : {}),
        ...(snapAfterRestart ? { tick: snapAfterRestart.tick } : {}),
        ...((restartCheck.reason ?? restartCheck.detail) ? { message: restartCheck.reason ?? restartCheck.detail } : {}),
      });

      quality = await collectViewportQuality({
        ...(cardCapture ? { cardCapture } : {}),
        viewport: vp.id, hasTouch: vp.hasTouch, profile: params.profile, seed: params.seed,
        ...(params.artifact?.artifactDigestHex ? { artifactDigestHex: params.artifact.artifactDigestHex } : {}),
        ...(vp.hasTouch && inputCheck.ok && inputDelivery?.nativeTouch ? { gameplayTouchProbe: inputDelivery.nativeTouch } : {}),
        ...(gestureEvidence && inputDelivery?.nativeTouch ? { gestureProbeEvidence: { ...gestureEvidence, stateChanged: inputCheck.ok } } : {}),
        verifiedCombatInput: inputCheck.ok && experienceAssertionIndex >= 0 && assertions[experienceAssertionIndex]?.passed === true,
        representativeAudio,
        ...(restartCheck.ok && restartFrame ? { restartFrame } : {}),
        evaluate: script => page.evaluate(script),
        capture: () => page.screenshot(screenshotOpts),
        ...(params.signal ? { signal: params.signal } : {}),
        ...(startOk ? { startGameplay: async () => { await triggerRealStart(inputContext, page, vp, []); } } : {}),
        observeGameplayCanvas: async () => {
          const probe = await page.evaluate<GameplayCanvasProbe | null>(IN_PAGE_READ_GAMEPLAY_CANVAS_FN);
          if (probe) latestCanvasProbe = probe;
          if (probe || params.profile.engineId === "three-3d" || params.profile.requireHardware3D) {
            env = withGameplayCanvasEnvironment(env, probe);
          }
        },
        replayRepresentativeAction: async probe => {
          const cdp = await inputContext.newCDPSession(page);
          try {
            await replayExperience(probe, vp, {
              softwareRendering: env.renderMode === "software",
              signal: params.signal,
              send: (method, args) => cdp.send(method, args),
              evaluate: script => page.evaluate(script),
              readSnapshot: async () => {
                const result = await readSnapshotSafe(page);
                return result.ok ? result.snapshot : null;
              },
              pause: ms => page.waitForTimeout(ms),
            }, []);
          } finally {
            await cdp.detach().catch(() => {});
          }
        },
        withGameplayInput: async observe => {
          const target = await page.evaluate<Parameters<typeof withQualityGameplayInput>[1]>(inPageQualityInputTarget(vp.hasTouch));
          const cdp = await inputContext.newCDPSession(page);
          try {
            await withQualityGameplayInput((method, args) => cdp.send(method, args), target, vp.hasTouch, observe, params.signal);
          } finally {
            await cdp.detach().catch(() => {});
          }
        },
      });
      await persistViewportQualityFrames(quality, params.framesDir, params.evidenceBaseDir, params.signal);
      if (params.profile.visualGateMode === "visual-review-v2" && startOk) {
        const hasPureCanvasClean = Boolean(
          cleanActionPng || (quality.frames.actionPng && quality.frames.actionFrameIncludesDom === false) ||
            (quality.frames.playingPng && quality.frames.playingFrameIncludesDom === false),
        );
        if (!hasPureCanvasClean) {
          try {
            const canvasLocator = page.locator("canvas").first();
            if ((await canvasLocator.count()) > 0 && (await canvasLocator.isVisible())) {
              const canvasPng = await canvasLocator.screenshot(screenshotOpts);
              decodeStandardPngRgba(canvasPng);
              const snapNow = hookDetected ? await readSnapshotSafe(page) : null;
              cleanCanvasCapture = {
                png: canvasPng,
                tick: snapNow?.ok ? snapNow.snapshot.tick : (quality.frames.actionTick ?? 0),
                timestampMs: Math.max(0, Date.now() - vpStartMs),
              };
            }
          } catch {
            // Best-effort canvas element capture when Three audit frame is absent.
          }
        }
        const burstPlan: ReadonlyArray<{ label: string; key: string }> = [
          { label: "launch", key: "ArrowUp" },
          { label: "move", key: "KeyW" },
          { label: "turn", key: "ArrowRight" },
        ];
        for (const step of burstPlan) {
          if (params.signal?.aborted) break;
          try {
            if (vp.hasTouch || vp.isMobile) {
              await nativeTouchTapAt(
                inputContext,
                page,
                Math.round(vp.width * (step.label === "turn" ? 0.72 : 0.5)),
                Math.round(vp.height * 0.55),
              );
              await page.waitForTimeout(80);
            } else {
              await page.keyboard.down(step.key);
              await page.waitForTimeout(80);
              await page.keyboard.up(step.key);
            }
            const burstPng = await page.screenshot(screenshotOpts);
            decodeStandardPngRgba(burstPng);
            const snapBurst = hookDetected ? await readSnapshotSafe(page) : null;
            burstCaptures.push({
              label: step.label,
              tick: snapBurst?.ok ? snapBurst.snapshot.tick : (quality.frames.actionTick ?? 0),
              timestampMs: Math.max(0, Date.now() - vpStartMs),
              png: burstPng,
              cameraLabel: `burst-${step.label}`,
            });
          } catch {
            // Preserve partial burst captures without failing playability if page closed.
            break;
          }
        }
      }
      if (startOk && hookDetected) {
        const selfTestsAssertion = await executeGameSelfTests(
          script => page.evaluate(script),
          vp.id,
          { required: isMandatory("game_self_tests") },
        );
        if (selfTestsAssertion) assertions.push(selfTestsAssertion);
      } else if (earlySelfTestsAssertion) {
        assertions.push(earlySelfTestsAssertion);
      }
      const recoveredInput = await recoverGenericControlCoverage(
        inputCheck, gameplayMode, ctrlDrained, inputDrained, snapCtrlStart, snapInputStart, inputDelivery,
        async targetTick => {
          await inputContext.close().catch(() => {});
          const budgetMs = params.softwareWebgl ? 90_000 : GENERIC_IDLE_REPLAY_BUDGET_MS;
          const budget = AbortSignal.timeout(budgetMs);
          const timeout = Math.min(effectiveBootTimeoutMs, budgetMs);
          try {
            const context = await this.createHardenedContext({
              browser: params.browser,
              viewport: vp,
              allowedOrigin,
              consoleErrors,
              ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
            });
            const onTimeout = () => { void context.close().catch(() => {}); };
            budget.addEventListener("abort", onTimeout, { once: true });
            try {
              budget.throwIfAborted();
              const idlePage = await this.openObservedPage({
                context, viewport: vp, allowedOrigin, profile: params.profile, consoleErrors, waivedConsoleErrors, pageErrors,
              });
              await idlePage.goto(url, { waitUntil: "domcontentloaded", timeout });
              await waitForPlaytestBootReady(idlePage, true, timeout);
              await idlePage.evaluate(inPageInstallRecorder(gameplayMode, hasExtendedProbes || Boolean(params.softwareWebgl)));
              await triggerRealStart(context, idlePage, vp, [], { replayProbe });
              const started = await readSnapshotSafe(idlePage);
              if (!started.ok) return null;
              await waitForRecordedTick(idlePage, targetTick, params.softwareWebgl ? 65_000 : 2800);
              const control = await drainRecordedTrajectory(idlePage, gameplayMode);
              const hostAudio = await readHostAudioObservationSafe(idlePage, params.signal);
              return { start: started.snapshot, control, hostAudio };
            } finally {
              budget.removeEventListener("abort", onTimeout);
              await context.close().catch(() => {});
            }
          } catch (err) {
            if (params.signal?.aborted) throw err;
            return null;
          }
        },
        params.softwareWebgl ? 2400 : 120,
      );
      if (recoveredInput !== inputCheck) {
        const inputAssertion = assertions[inputAssertionIndex]!;
        inputAssertion.passed = recoveredInput.ok;
        if (recoveredInput.reason) inputAssertion.message = recoveredInput.reason;
        else delete inputAssertion.message;
      }
      if (recoveredInput.recoveredControl) {
        baseControl = recoveredInput.recoveredControl;
      }
      if (params.artifact && !inputInteractionError && !probeError && inputTrace.length) {
        const probe = params.profile.experienceProbe;
        behavior = summarizeBehavior({
          artifactDigestHex: params.artifact.artifactDigestHex, viewport: vp,
          input: { trace: inputTrace, ...(probe ? { sequence: resolveExperienceProbeSequence(probe, vp), settleMs: probe.settleMs ?? 100 } : {}) },
          active: inputDrained, control: recoveredInput.recoveredControl ?? ctrlDrained, delivery: inputDelivery,
        });
      }
      // Reuse the idle-only collector after timing and restart captures. A recovered
      // differential already includes a real retry, so never stack another pass.
      const probe = params.profile.experienceProbe;
      const outcomeControl = recoveredInput.recoveredControl ?? (inputCheck.ok && probe && missingOutcomeTick !== undefined
        ? await this.collectRegressionIdleControl({
          browser: params.browser, ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
          viewport: vp, allowedOrigin, url, profile: params.profile, gameplayMode, probe,
          targetTick: missingOutcomeTick + 4, consoleErrors, waivedConsoleErrors, pageErrors,
          ...(params.signal ? { signal: params.signal } : {}),
        }) : undefined);
      if (outcomeControl && probe && experienceAssertionIndex >= 0) {
        const expAssertion = assertions[experienceAssertionIndex]!;
        let expPassedAfterRecovery = expAssertion.passed;
        if (!expAssertion.passed) {
          const reOutcome = await assessExperienceResult({
            probe, result: probeResult, error: probeError ?? inputInteractionError,
            control: outcomeControl, priorControl: ctrlDrained, active: inputDrained, deliveryTick: inputDelivery?.tick,
            before: beforeInputFrame, after: capturedAction ? frameAction : undefined,
          });
          expAssertion.passed = reOutcome.passed;
          expAssertion.message = reOutcome.message;
          expPassedAfterRecovery = reOutcome.passed;
          if (reOutcome.passed && actionCadence) env.actionFrameCadence = actionCadence;
        }
        if (recoveredInput.recoveredControl && expPassedAfterRecovery && probe.metric && !representativeAudio) {
          const recoveredIdleHostAudio = recoveredInput.recoveredIdleHostAudioComplete
            ? mergeHostAudioObservations(ctrlHostAudio, recoveredInput.recoveredIdleHostAudio)
            : undefined;
          const recoveredAudio = observeRepresentativeAudio({
            metric: probe.metric,
            delivery: inputDelivery,
            active: inputDrained,
            idle: recoveredInput.recoveredControl,
            hostAudio: actionHostAudio,
            preInputHostAudio,
            idleHostAudio: recoveredIdleHostAudio,
            preResetEnd,
          });
          if (recoveredAudio) {
            representativeAudio = recoveredAudio;
            applyRepresentativeAudioFallback(quality.runtime, recoveredAudio);
          }
        }
      }
      applyCanvasActionCadence(env, latestCanvasProbe, recoveredInput.ok &&
        (!params.profile.experienceProbe || assertions[experienceAssertionIndex]?.passed === true));
      if (recoveredInput.recoveredControl && !finalRestartError && !assertions[restartAssertionIndex]!.passed) {
        const reRestartCheck = evaluateRestartCleanliness(
          snapInputStart,
          snapBeforeRestart,
          snapAfterRestart,
          recoveredInput.recoveredControl.points,
          postRestartDrained,
          params.seed,
          params.startSceneId,
          gameplayMode,
          representativeAudio?.gestureUnlockProof,
        );
        if (reRestartCheck.ok) {
          const restartAssertion = assertions[restartAssertionIndex]!;
          restartAssertion.passed = true;
          if (reRestartCheck.detail) restartAssertion.message = reRestartCheck.detail;
          else delete restartAssertion.message;
        }
      }
    } finally {
      await inputContext.close().catch(() => {});
    }

    if (params.profile.regressionProbes?.length) {
      const regressionAssertion = await this.replayRegressionProbesForViewport({
        browser: params.browser,
        viewport: vp,
        allowedOrigin,
        url,
        profile: params.profile,
        gameplayMode,
        startOk,
        hookDetected,
        baseControl,
        experienceProbe: params.profile.experienceProbe,
        experienceAssertion: experienceAssertionIndex >= 0 ? assertions[experienceAssertionIndex] : undefined,
        fallbackScreenshot,
        framesDir: params.framesDir,
        frames,
        trace,
        consoleErrors,
        waivedConsoleErrors,
        pageErrors,
        ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      assertions.push(regressionAssertion);
    }

    const openSession = async (targetVp: ViewportPreset,
      reviewAudio?: import("@pressmake/protocol").ExperienceReviewRequest["audio"]): Promise<TerminalProbeSession> => {
      const localConsoleErrors: string[] = [];
      const localWaived: string[] = [];
      const localPageErrors: string[] = [];
      const pendingAssetChecks: Promise<void>[] = [];
      const ctx = await this.createHardenedContext({
        browser: params.browser,
        viewport: targetVp,
        allowedOrigin,
        consoleErrors: localConsoleErrors,
        ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
      });
      if (reviewAudio) await ctx.grantPermissions([]).catch(async err => {
        await ctx.close().catch(() => {});
        throw err;
      });
      const page = await this.openObservedPage({
        context: ctx,
        viewport: targetVp,
        allowedOrigin,
        profile: params.profile,
        ...(reviewAudio ? { reviewAudio } : {}),
        ...(params.artifact ? { artifact: params.artifact } : {}),
        consoleErrors: localConsoleErrors,
        waivedConsoleErrors: localWaived,
        pageErrors: localPageErrors,
        pendingAssetChecks,
      }).catch(async err => { await ctx.close().catch(() => {}); throw err; });
      let cdpSession: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | null = null;
      return {
        consoleErrors: localConsoleErrors,
        waivedConsoleErrors: localWaived,
        pageErrors: localPageErrors,
        navigate: async (targetUrl, timeoutMs) => {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        },
        waitForBootReady: (timeoutMs) => waitForPlaytestBootReady(page, true, timeoutMs),
        triggerRealStart: async (targetTrace) => { await triggerRealStart(ctx, page, targetVp, targetTrace); },
        evaluate: <T = unknown>(expression: string) => page.evaluate(expression) as Promise<T>,
        readSnapshot: async () => {
          const res = await readSnapshotSafe(page);
          return res.ok ? res.snapshot : null;
        },
        sendCdp: async (method, args) => {
          cdpSession ??= await ctx.newCDPSession(page);
          if (reviewAudio && method === "Page.captureScreenshot") {
            return cdpSession.send("Page.captureScreenshot", { ...args, optimizeForSpeed: true });
          }
          return cdpSession.send(method as Parameters<typeof cdpSession.send>[0], args as never);
        },
        pause: (ms) => page.waitForTimeout(ms),
        clickPoint: (x, y) => page.mouse.click(x, y),
        tapPoint: (x, y) => nativeTouchTapAt(ctx, page, x, y),
        capturePngBytes: () => page.screenshot({ scale: "css" }),
        drainPendingChecks: async () => {
          await Promise.allSettled(pendingAssetChecks);
        },
        close: async () => {
          if (cdpSession) {
            await cdpSession.detach().catch(() => {});
            cdpSession = null;
          }
          await ctx.close().catch(() => {});
          await Promise.allSettled(pendingAssetChecks);
        },
      };
    };
    let vpTerminalEvidence: TerminalOutcomeRunEvidence[] = [];
    if (params.profile.terminalPlaytest) {
      const terminalRes = await runTerminalPlaytestForViewport({
        terminalPlaytest: params.profile.terminalPlaytest,
        viewport: vp,
        url,
        seed: params.seed,
        startSceneId: params.startSceneId,
        bootTimeoutMs: effectiveBootTimeoutMs,
        framesDir: params.framesDir,
        ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
        frames,
        trace,
        parentConsoleErrors: consoleErrors,
        parentWaivedConsoleErrors: waivedConsoleErrors,
        parentPageErrors: pageErrors,
        hosts: {
          openIsolatedSession: target => openSession(target),
          observeOutcome: async (session, outcome) => {
            if (!quality || !cardCapture) return;
            const input = await cardCapture.sample({
              evaluate: script => session.evaluate(script),
              capture: () => session.capturePngBytes("outcome"),
            }, outcome);
            if (input) quality.uiCraftViewports = [...(quality.uiCraftViewports ?? []), input];
          },
        },
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (terminalRes.assertion) {
        assertions.push(terminalRes.assertion);
      }
      vpTerminalEvidence = terminalRes.runs;
    }

    let vpWheelRotationEvidence: WheelRotationEvidence | undefined;
    if (params.profile.requiresFourWheelRotation) {
      const wheelCtx = await this.createHardenedContext({
        browser: params.browser,
        viewport: vp,
        allowedOrigin,
        consoleErrors,
        ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
      });
      try {
        const wheelPage = await this.openObservedPage({
          context: wheelCtx,
          viewport: vp,
          allowedOrigin,
          profile: params.profile,
          ...(params.artifact ? { artifact: params.artifact } : {}),
          consoleErrors,
          waivedConsoleErrors,
          pageErrors,
        });
        await wheelPage.goto(url, { waitUntil: "domcontentloaded", timeout: effectiveBootTimeoutMs });
        await waitForPlaytestBootReady(wheelPage, true, effectiveBootTimeoutMs);
        await triggerRealStart(wheelCtx, wheelPage, vp, trace);
        const advanceWheelTicks = async (ticks: number): Promise<void> => {
          const start = await readSnapshotSafe(wheelPage);
          if (!start.ok || start.snapshot.phase !== "playing") throw new Error("Wheel probe requires an active simulation");
          const deadline = Date.now() + effectiveBootTimeoutMs;
          while (Date.now() < deadline) {
            params.signal?.throwIfAborted();
            const current = await readSnapshotSafe(wheelPage);
            if (!current.ok || current.snapshot.phase !== "playing" || current.snapshot.seed !== params.seed ||
              current.snapshot.sceneId !== params.startSceneId) throw new Error("Wheel probe lost the active seed or scene");
            if (current.snapshot.tick >= start.snapshot.tick + ticks) return;
            await wheelPage.waitForTimeout(16);
          }
          throw new Error("Wheel probe simulation stopped advancing");
        };
        await advanceWheelTicks(1);

        const emptySample: SampledWheelRigSnapshot = {
          probeDetected: false,
          heroDetected: false,
          heroWorldPos: [0, 0, 0],
          heroWorldQuat: [0, 0, 0, 1],
          usedFallbackOrAccentOnly: false,
          wheels: [],
        };
        const sampleWheelRig = async (): Promise<SampledWheelRigSnapshot> => {
          try {
            const raw = await wheelPage.evaluate(IN_PAGE_SAMPLE_WHEEL_RIG_FN);
            if (raw && typeof raw === "object" && "probeDetected" in raw) {
              return raw as SampledWheelRigSnapshot;
            }
          } catch {
            // fallback to empty
          }
          return emptySample;
        };

        const baseline = await sampleWheelRig();
        const cdp = vp.hasTouch ? await wheelCtx.newCDPSession(wheelPage) : null;
        const wheelTouchPoint = async (selector: string, id: number) => {
          const target = wheelPage.locator(selector).first();
          const box = await target.boundingBox({ timeout: effectiveBootTimeoutMs });
          if (!box || await target.isDisabled()) throw new Error(`Wheel probe touch target unavailable: ${selector}`);
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          if (!(await target.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), { x, y }))) {
            throw new Error(`Wheel probe touch target obstructed: ${selector}`);
          }
          return { x, y, id };
        };
        const straightSamples: SampledWheelRigSnapshot[] = [];
        let steer: SampledWheelRigSnapshot;
        try {
          const throttle = cdp && await wheelTouchPoint('[data-pm-action="move-forward"], [data-pm-control="throttle"], #touch-gas, #touch-forward', 1);
          if (cdp && throttle) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [throttle] });
          } else {
            await wheelPage.keyboard.down("KeyW");
            await wheelPage.keyboard.down("ArrowUp");
          }
          // Sample by gameplay ticks so a slower software renderer sees comparable motion.
          for (let slice = 0; slice < 4; slice++) {
            await advanceWheelTicks(6);
            straightSamples.push(await sampleWheelRig());
          }
          if (cdp && throttle) {
            const steerRight = await wheelTouchPoint('[data-pm-action="steer-right"], [data-pm-action="move-right"], #touch-right', 2);
            await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [throttle, steerRight] });
          } else {
            await wheelPage.keyboard.down("KeyD");
            await wheelPage.keyboard.down("ArrowRight");
          }
          await advanceWheelTicks(12);
          steer = await sampleWheelRig();
        } finally {
          if (cdp) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => {});
            await cdp.detach().catch(() => {});
          } else {
            for (const key of ["KeyD", "ArrowRight", "KeyW", "ArrowUp"]) await wheelPage.keyboard.up(key).catch(() => {});
          }
        }
        const straight = straightSamples[straightSamples.length - 1] ?? baseline;

        vpWheelRotationEvidence = evaluateWheelRotationSamples({
          viewportId: vp.id,
          baseline,
          straight,
          straightSamples,
          steer,
        });
        assertions.push({
          id: "vehicle_wheel_rotation",
          viewportId: vp.id,
          name: "4 visible wheel pivots spin proportionally with travel, front wheels steer, and calipers stay stationary",
          mandatory: true,
          passed: vpWheelRotationEvidence.passed,
          message: vpWheelRotationEvidence.passed
            ? `displacement=${vpWheelRotationEvidence.straightDisplacementMeters}m, spin=${JSON.stringify(vpWheelRotationEvidence.spinAngleDeltasRad)}, frontSteer=${vpWheelRotationEvidence.frontSteerDeflectionRad}rad`
            : vpWheelRotationEvidence.failureReason ?? "4-wheel rotation check failed",
        });
      } catch (err) {
        if (params.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        vpWheelRotationEvidence = {
          viewportId: vp.id,
          wheelCount: 0,
          detectedRoles: [],
          usedFallbackOrAccentOnly: false,
          straightDisplacementMeters: 0,
          passed: false,
          failureReason: msg.slice(0, 400),
        };
        assertions.push({
          id: "vehicle_wheel_rotation",
          viewportId: vp.id,
          name: "4 visible wheel pivots spin proportionally with travel, front wheels steer, and calipers stay stationary",
          mandatory: true,
          passed: false,
          message: msg,
        });
      } finally {
        await wheelCtx.close().catch(() => {});
      }
    }

    const visualReviewFrames =
      params.profile.visualGateMode === "visual-review-v2"
        ? collectVisualReviewFramesFromViewportRun({
            viewportId: vp.id,
            ...(quality ? { quality } : {}),
            ...(cleanCanvasCapture ? { cleanCanvasPng: cleanCanvasCapture } : {}),
            ...(playingHudCapture ? { playingHudPng: playingHudCapture } : {}),
            ...(actionHudCapture ? { actionHudPng: actionHudCapture } : {}),
            ...(cleanActionPng ? { cleanActionPng } : {}),
            ...(burstCaptures.length ? { burstCaptures } : {}),
          })
        : undefined;

    const gpuCapabilityProbe = buildGpuCapabilityProbe({
      runtimeProbe: latestRuntimeProbe,
      canvasProbe: latestCanvasProbe,
      env,
    });

    return {
      env,
      ...(behavior ? { behavior } : {}),
      ...(quality ? { quality } : {}),
      ...(visualReviewFrames?.length ? { visualReviewFrames } : {}),
      gpuCapabilityProbe,
      assertions,
      ...(hookDetected && startOk ? { reviewSource: {
        viewport: vp, url, bootTimeoutMs: effectiveBootTimeoutMs,
        open: mode => openSession(vp, mode),
      } } : {}),
      ...(vpTerminalEvidence.length ? { terminalEvidence: vpTerminalEvidence } : {}),
      ...(vpWheelRotationEvidence ? { wheelRotationEvidence: vpWheelRotationEvidence } : {}),
      frames,
      consoleErrors,
      waivedConsoleErrors,
      pageErrors,
      trace,
      hookDetected,
    };
  }

  private async replayRegressionProbesForViewport(params: {
    browser: Browser;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    startOk: boolean;
    hookDetected: boolean;
    baseControl: DrainedTrajectory;
    experienceProbe?: ExperienceProbe | undefined;
    experienceAssertion?: AssertionResult | undefined;
    fallbackScreenshot?: string | undefined;
    framesDir: string;
    frames: string[];
    trace: InputTraceStep[];
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    softwareWebgl?: boolean;
    signal?: AbortSignal;
  }): Promise<AssertionResult> {
    const probes = params.profile.regressionProbes ?? [];
    const vp = params.viewport;
    const cachedByCanonical = new Map<
      string,
      { passed: boolean; message: string; screenshotPath?: string | undefined }
    >();
    if (params.experienceProbe && params.experienceAssertion) {
      cachedByCanonical.set(canonicalJson(params.experienceProbe), {
        passed: params.experienceAssertion.passed,
        message:
          params.experienceAssertion.message ??
          (params.experienceAssertion.passed
            ? "Verified via primary experienceProbe"
            : "Primary experienceProbe failed"),
        screenshotPath: params.experienceAssertion.screenshotPath ?? params.fallbackScreenshot,
      });
    }

    const outcomes: Array<{
      index: number;
      action: string;
      passed: boolean;
      message: string;
      screenshotPath?: string | undefined;
    }> = [];

    for (let i = 0; i < probes.length; i++) {
      if (params.signal?.aborted) {
        throw new PlaytestInfraError(
          "PLAYTEST_INFRA_ERROR",
          "Playtest cancelled during regression probe replay",
        );
      }
      const probe = probes[i]!;
      const probeNum = i + 1;
      const key = canonicalJson(probe);
      const cached = cachedByCanonical.get(key);
      if (cached) {
        outcomes.push({
          index: probeNum,
          action: probe.action,
          passed: cached.passed,
          message: cached.message,
          ...(cached.screenshotPath ? { screenshotPath: cached.screenshotPath } : {}),
        });
        continue;
      }

      const result = await this.replaySingleRegressionProbe({
        browser: params.browser,
        viewport: vp,
        allowedOrigin: params.allowedOrigin,
        url: params.url,
        profile: params.profile,
        gameplayMode: params.gameplayMode,
        startOk: params.startOk,
        hookDetected: params.hookDetected,
        baseControl: params.baseControl,
        probe,
        probeNum,
        framesDir: params.framesDir,
        frames: params.frames,
        trace: params.trace,
        consoleErrors: params.consoleErrors,
        waivedConsoleErrors: params.waivedConsoleErrors,
        pageErrors: params.pageErrors,
        ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      cachedByCanonical.set(key, result);
      outcomes.push({
        index: probeNum,
        action: probe.action,
        passed: result.passed,
        message: result.message,
        ...(result.screenshotPath ? { screenshotPath: result.screenshotPath } : {}),
      });
    }

    const failures = outcomes.filter((o) => !o.passed);
    const allPassed = failures.length === 0;
    const passedCount = outcomes.length - failures.length;
    const chosenScreenshot =
      (allPassed
        ? [...outcomes].reverse().find((o) => Boolean(o.screenshotPath))?.screenshotPath
        : failures.find((o) => Boolean(o.screenshotPath))?.screenshotPath ??
          [...outcomes].reverse().find((o) => Boolean(o.screenshotPath))?.screenshotPath) ??
      params.fallbackScreenshot;

    const message = allPassed
      ? `${outcomes.length}/${outcomes.length} locked regression probes passed`
      : `${passedCount}/${outcomes.length} locked regression probes passed; failed: ${failures
          .map((f) => `[#${f.index} "${f.action}"] ${f.message}`)
          .join(" | ")}`;

    return {
      id: "regression_probes_replayed",
      viewportId: vp.id,
      name: `Replay ${outcomes.length} locked regression probe(s)`,
      mandatory: true,
      passed: allPassed,
      message,
      ...(chosenScreenshot ? { screenshotPath: chosenScreenshot } : {}),
    };
  }

  private async replaySingleRegressionProbe(params: {
    browser: Browser;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    startOk: boolean;
    hookDetected: boolean;
    baseControl: DrainedTrajectory;
    probe: ExperienceProbe;
    probeNum: number;
    framesDir: string;
    frames: string[];
    trace: InputTraceStep[];
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    softwareWebgl?: boolean;
    signal?: AbortSignal;
  }): Promise<{ passed: boolean; message: string; screenshotPath?: string | undefined }> {
    const vp = params.viewport;
    const effectiveBootTimeoutMs = params.softwareWebgl
      ? Math.max(params.profile.bootTimeoutMs, 45_000)
      : params.profile.bootTimeoutMs;
    const screenshotTimeoutMs = params.softwareWebgl ? 60_000 : 30_000;
    if (!params.startOk || !params.hookDetected) {
      return {
        passed: false,
        message: !params.hookDetected
          ? "window.__PRESSMAKE__ hook is unavailable to replay locked regression probe"
          : "Game did not enter playing phase before regression probe replay",
      };
    }

    let probeResult: string | undefined;
    let probeError: string | undefined;
    let activeDrained: DrainedTrajectory = { points: [], violations: [] };
    let delivery: InputDeliveryBoundary | null = null;
    const beforePath = path.join(params.framesDir, `05-${vp.id}-reg-${params.probeNum}-before.png`);
    const afterPath = path.join(params.framesDir, `05-${vp.id}-reg-${params.probeNum}-action.png`);
    let capturedBefore = false;
    let capturedAfter = false;

    const probeContext = await this.createHardenedContext({
      browser: params.browser,
      viewport: vp,
      allowedOrigin: params.allowedOrigin,
      consoleErrors: params.consoleErrors,
      ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
    });
    try {
      const page = await this.openObservedPage({
        context: probeContext,
        viewport: vp,
        allowedOrigin: params.allowedOrigin,
        profile: params.profile,
        consoleErrors: params.consoleErrors,
        waivedConsoleErrors: params.waivedConsoleErrors,
        pageErrors: params.pageErrors,
      });
      await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: effectiveBootTimeoutMs });
      await waitForPlaytestBootReady(page, true, effectiveBootTimeoutMs);
      await page.waitForTimeout(160);
      await page.evaluate(inPageInstallRecorder(params.gameplayMode, true));

      await triggerRealStart(probeContext, page, vp, params.trace, { replayProbe: params.probe });

      const startSnapRes = await readSnapshotSafe(page);
      if (!startSnapRes.ok) {
        activeDrained.violations.push(`regression probe start snapshot malformed: ${startSnapRes.error}`);
      } else {
        const missing = missingRequiredMetrics(startSnapRes.snapshot, params.gameplayMode);
        if (missing.length > 0) {
          activeDrained.violations.push(`regression probe start snapshot missing metrics: ${missing.join(", ")}`);
        }
      }

      await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
      try {
        decodeStandardPngRgba(await page.screenshot({ path: beforePath, timeout: screenshotTimeoutMs }));
        capturedBefore = true;
      } catch (err) {
        if (params.signal?.aborted) throw err;
      }

      const cdp = await probeContext.newCDPSession(page);
      try {
        probeResult = await replayExperience(
          params.probe,
          vp,
          {
            softwareRendering: Boolean(params.softwareWebgl),
            signal: params.signal,
            send: (method, args) => cdp.send(method, args),
            evaluate: (script) => page.evaluate(script),
            readSnapshot: async () => {
              const r = await readSnapshotSafe(page);
              return r.ok ? r.snapshot : null;
            },
            pause: (ms) => page.waitForTimeout(ms),
          },
          params.trace,
        );
      } catch (err) {
        if (params.signal?.aborted) throw err;
        probeError = err instanceof Error ? err.message : String(err);
      } finally {
        await cdp.detach().catch(() => {});
      }

      // As in the primary replay, dispatch completion alone does not imply a
      // simulation step. Wait for a post-delivery tick before draining and capturing.
      delivery = await page
        .evaluate<InputDeliveryBoundary | null>(IN_PAGE_READ_INPUT_DELIVERY_FN)
        .catch(() => null);
      if (!probeError && delivery) {
        await waitForRecordedTick(page, delivery.tick + 1, params.softwareWebgl ? 5000 : 3500);
      }
      const drained = await drainRecordedTrajectory(page, params.gameplayMode);
      activeDrained = {
        points: drained.points,
        violations: [...activeDrained.violations, ...drained.violations],
      };

      try {
        decodeStandardPngRgba(await page.screenshot({ path: afterPath, timeout: screenshotTimeoutMs }));
        capturedAfter = true;
        params.frames.push(afterPath);
      } catch (err) {
        if (params.signal?.aborted) throw err;
      }
    } catch (err) {
      if (params.signal?.aborted) throw err;
      probeError ??= err instanceof Error ? err.message : String(err);
    } finally {
      await probeContext.close().catch(() => {});
    }

    let missingTick: number | undefined;
    const sample = {
      probe: params.probe, result: probeResult, error: probeError,
      active: activeDrained, deliveryTick: delivery?.tick,
      before: capturedBefore ? beforePath : undefined, after: capturedAfter ? afterPath : undefined,
    };
    let outcome = await assessExperienceResult({
      ...sample, control: params.baseControl, onMissingControl: tick => { missingTick = tick; },
    });
    if (missingTick !== undefined) {
      const idleControl = await this.collectRegressionIdleControl({
        browser: params.browser,
        viewport: vp,
        allowedOrigin: params.allowedOrigin,
        url: params.url,
        profile: params.profile,
        gameplayMode: params.gameplayMode,
        probe: params.probe,
        targetTick: missingTick + 4,
        consoleErrors: params.consoleErrors,
        waivedConsoleErrors: params.waivedConsoleErrors,
        pageErrors: params.pageErrors,
        ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (idleControl) {
        outcome = await assessExperienceResult({ ...sample, control: idleControl, priorControl: params.baseControl });
      }
    }

    return {
      ...outcome,
      ...(capturedAfter ? { screenshotPath: afterPath } : capturedBefore ? { screenshotPath: beforePath } : {}),
    };
  }

  private async collectRegressionIdleControl(params: {
    browser: Browser;
    viewport: ViewportPreset;
    allowedOrigin: string;
    url: string;
    profile: PlaytestProfile;
    gameplayMode: GameplayVerificationMode;
    probe: ExperienceProbe;
    targetTick: number;
    consoleErrors: string[];
    waivedConsoleErrors: string[];
    pageErrors: string[];
    softwareWebgl?: boolean;
    signal?: AbortSignal;
  }): Promise<DrainedTrajectory | null> {
    const context = await this.createHardenedContext({
      browser: params.browser,
      viewport: params.viewport,
      allowedOrigin: params.allowedOrigin,
      consoleErrors: params.consoleErrors,
      ...(params.softwareWebgl ? { softwareWebgl: true } : {}),
    });
    try {
      const page = await this.openObservedPage({
        context,
        viewport: params.viewport,
        allowedOrigin: params.allowedOrigin,
        profile: params.profile,
        consoleErrors: params.consoleErrors,
        waivedConsoleErrors: params.waivedConsoleErrors,
        pageErrors: params.pageErrors,
      });
      await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: params.profile.bootTimeoutMs });
      await waitForPlaytestBootReady(page, true, params.profile.bootTimeoutMs);
      await page.waitForTimeout(160);
      await page.evaluate(inPageInstallRecorder(params.gameplayMode, true, true));
      await triggerRealStart(context, page, params.viewport, [], { replayProbe: params.probe });
      await waitForRecordedTick(
        page,
        params.targetTick,
        Math.max(4000, replayControlDuration(params.probe, params.viewport) + 2000),
      );
      return await drainRecordedTrajectory(page, params.gameplayMode);
    } catch (err) {
      if (params.signal?.aborted) throw err;
      return null;
    } finally {
      await context.close().catch(() => {});
    }
  }
}

async function nativeTouchTapAt(
  context: BrowserContext,
  page: Page,
  x: number,
  y: number,
): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
    });
    await page.waitForTimeout(40);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function nativeTouchTap(
  context: BrowserContext,
  page: Page,
  locator: Locator,
): Promise<void> {
  if (await locator.isDisabled()) {
    throw new Error("Touch target element is disabled");
  }
  const box = await locator.boundingBox({ timeout: 30_000 });
  if (!box) {
    throw new Error("Touch target element has no visible bounding box");
  }
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await nativeTouchTapAt(context, page, x, y);
}

async function nativeTouchHoldForTicks(
  context: BrowserContext,
  page: Page,
  locator: Locator,
  heldTicks: number,
  maxMs: number,
): Promise<void> {
  const box = await locator.boundingBox({ timeout: 12_000 });
  if (!box) return;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 14, radiusY: 14, force: 1, id: 1 }],
    });
    try {
      // Hit testing and CDP scheduling may consume many ticks before the touch starts.
      // Measure the hold from a snapshot taken after dispatch.
      const started = await readSnapshotSafe(page);
      const minHoldEnd = Date.now() + 180;
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        const snap = await readSnapshotSafe(page);
        if (snap.ok && Date.now() >= minHoldEnd && (
          snap.snapshot.phase !== "playing" ||
          (started.ok && snap.snapshot.tick >= started.snapshot.tick + heldTicks)
        )) break;
        await page.waitForTimeout(25);
      }
    } finally {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function findGenericMobileTouchTarget(
  page: Page,
): Promise<{ selectorLabel: string; locator: Locator } | null> {
  const candidates: Array<{ label: string; selector: string }> = [
    { label: "[data-touch='right']", selector: "[data-touch='right'], [data-dir='right'], [data-direction='right']" },
    { label: ".touch-right", selector: ".touch-right, .dpad-right, .touch-btn.right, button[class*='right']" },
    { label: ".touch-pad button", selector: ".touch-pad button, .dpad button, .mobile-controls button, [data-mobile-controls] button" },
  ];
  for (const cand of candidates) {
    const loc = page.locator(cand.selector);
    const count = await loc.count().catch(() => 0);
    if (count === 0) continue;
    let fallbackIdx = -1;
    for (let i = 0; i < Math.min(count, 12); i += 1) {
      const item = loc.nth(i);
      if (!(await isLocatorUnobscured(item))) continue;
      const meta = await item
        .evaluate((el) => `${el.id} ${el.className} ${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`)
        .catch(() => "");
      if (/pause|mute|audio|sound|setting|restart|menu|close/i.test(meta)) continue;
      if (/right|east|→|▶|►|右|\bd\b/i.test(meta)) {
        return { selectorLabel: cand.label, locator: item };
      }
      if (fallbackIdx === -1) fallbackIdx = i;
    }
    if (fallbackIdx !== -1) {
      return { selectorLabel: cand.label, locator: loc.nth(fallbackIdx) };
    }
  }
  return null;
}

async function nativeTouchDragHoldUntilTick(
  context: BrowserContext,
  page: Page,
  targetTick: number,
  maxMs: number,
): Promise<CanvasTouchDrag> {
  const canvas = page.locator("canvas").first();
  const box = (await canvas.count().catch(() => 0)) > 0
    ? await canvas.boundingBox({ timeout: 4_000 }).catch(() => null)
    : null;
  const vpSize = page.viewportSize() ?? { width: 390, height: 844 };
  const startX = Math.round(box ? box.x + box.width * 0.42 : vpSize.width * 0.42);
  const startY = Math.round(box ? box.y + box.height * 0.56 : vpSize.height * 0.56);
  const endX = Math.min(vpSize.width - 20, startX + 84);
  const endY = Math.max(40, startY - 26);

  const cdp = await context.newCDPSession(page);
  let started = false;
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: startX, y: startY, radiusX: 14, radiusY: 14, force: 1, id: 1 }],
    });
    started = true;
    const steps = 6;
    for (let s = 1; s <= steps; s += 1) {
      const frac = s / steps;
      const x = Math.round(startX + (endX - startX) * frac);
      const y = Math.round(startY + (endY - startY) * frac);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, radiusX: 14, radiusY: 14, force: 1, id: 1 }],
      });
      await page.waitForTimeout(24);
    }
    // A queued touchStart and the move sequence can already have consumed
    // the entire pre-dispatch target. Observe progress with the drag held.
    const moved = await readSnapshotSafe(page);
    const holdThrough = moved.ok ? Math.max(targetTick, moved.snapshot.tick + 2) : targetTick;
    const minHoldEnd = Date.now() + 240;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      const snap = await readSnapshotSafe(page);
      if (snap.ok && (snap.snapshot.phase !== "playing" || snap.snapshot.tick >= holdThrough) && Date.now() >= minHoldEnd) {
        break;
      }
      await page.waitForTimeout(25);
    }
  } finally {
    if (started) await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd", touchPoints: [],
    }).catch(() => {});
    await cdp.detach().catch(() => {});
  }
  return { startX, startY, endX, endY };
}

async function isLocatorUnobscured(locator: Locator): Promise<boolean> {
  try {
    if ((await locator.count()) === 0 || !(await locator.first().isVisible())) return false;
    return await locator.first().evaluate((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return false;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === el || el.contains(hit)));
    });
  } catch {
    return false;
  }
}

async function triggerRealRestart(
  context: BrowserContext,
  page: Page,
  hasTouch: boolean,
  trace: InputTraceStep[],
  tick: number,
): Promise<void> {
  await page.evaluate(IN_PAGE_RELEASE_POINTER_LOCK_FN);
  let restartedViaControl = false;
  for (const selector of REAL_RESTART_SELECTORS) {
    const button = page.locator(selector).first();
    if (!await isLocatorUnobscured(button)) continue;
    if (await button.isDisabled()) throw new Error(`Restart control ${selector} is disabled`);
    trace.push({ tick, action: "click_selector", selector });
    if (hasTouch) {
      await nativeTouchTap(context, page, button);
    } else {
      await button.click({ timeout: 30_000 });
    }
    restartedViaControl = true;
    break;
  }
  if (!restartedViaControl) {
    trace.push({ tick, action: "key_down", key: "KeyR" });
    await page.keyboard.press("KeyR");
  }
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.tagName === "BUTTON") active.blur();
    })
    .catch(() => {});
}

async function readSnapshotSafe(
  page: Page,
): Promise<{ ok: true; snapshot: GameSnapshot } | { ok: false; error: string }> {
  try {
    const raw = await page.evaluate(() => {
      const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } })
        .__PRESSMAKE__;
      return hook?.getSnapshot ? hook.getSnapshot() : null;
    });
    if (!raw) return { ok: false, error: "getSnapshot() returned null" };
    const parsed = GameSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; "),
      };
    }
    return { ok: true, snapshot: parsed.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function triggerRealStart(
  context: BrowserContext,
  page: Page,
  vp: ViewportPreset,
  trace: InputTraceStep[],
  { requirePlaying = true, replayProbe }: { requirePlaying?: boolean; replayProbe?: ExperienceProbe | undefined } = {},
): Promise<boolean> {
  const touch = vp.hasTouch || vp.isMobile;
  return runStartProbe({
    hasReplayInput: !!replayProbe && resolveExperienceProbeSequence(replayProbe, vp).some(step => step.type !== "wait"),
    locate: () => page.evaluate<StartTarget>(IN_PAGE_FIND_START_TARGET),
    tap: (x, y) => touch ? nativeTouchTapAt(context, page, x, y) : page.mouse.click(x, y),
    space: () => page.keyboard.press("Space"),
    isPlaying: async () => {
      const state = await readSnapshotSafe(page);
      return state.ok && state.snapshot.phase === "playing";
    },
    delay: ms => page.waitForTimeout(ms),
    touch, trace, requirePlaying, width: vp.width, height: vp.height,
  });
}

let bootReadyProbeSeq = 0;

interface BootReadyAsyncProbe {
  hook: object;
  probeId: number;
  fn: () => unknown;
  pending: boolean;
  ready: boolean;
}

interface ReadySnapshotCapture {
  snapshot?: GameSnapshot;
  signal?: AbortSignal | undefined;
}

export async function waitForPlaytestBootReady(
  page: Pick<Page, "waitForFunction">,
  requireHook: boolean,
  timeoutMs: number,
  startup?: ReadySnapshotCapture,
): Promise<void> {
  const probeId = ++bootReadyProbeSeq;
  try {
    // Playwright's waitForFunction checks predicate() truthiness synchronously (`if (predicate()) fulfill(...)`):
    // passing an `async` callback returns a truthy Promise on poll #1 and silently bypasses isReady()/awaitAssetsReady.
    const handle = await page.waitForFunction(
      ({ needsHook, probeId: id, observe }: { needsHook: boolean; probeId: number; observe: boolean }) => {
        const win = window as unknown as {
          __PRESSMAKE__?: { isReady?: () => boolean | Promise<boolean>; getSnapshot?: unknown };
          __pmBootReadyProbe?: BootReadyAsyncProbe;
        };
        const hook = win.__PRESSMAKE__;
        // A separate CDP round-trip can sit behind the next WebGL upload
        // for several seconds. Return a primitive with the ready response,
        // before an auto-running game can miss its first audio gesture.
        const ready = () => {
          if (!observe || typeof hook?.getSnapshot !== "function") return true;
          try {
            const sample = hook.getSnapshot();
            if (sample?.then) void Promise.resolve(sample).catch(() => {});
            else if (sample?.phase === "playing") return JSON.stringify(sample) || true;
          } catch { /* Optional. The normal bounded checkpoint still validates the hook. */ }
          return true;
        };
        if (hook && typeof hook.isReady === "function") {
          const isReadyFn = hook.isReady;
          const existing = win.__pmBootReadyProbe;
          if (existing && existing.probeId === id && existing.hook === hook && existing.fn === isReadyFn) {
            if (existing.pending) return false;
            if (existing.ready) {
              const hookReady = typeof hook.getSnapshot === "function";
              const fallbackReady = !needsHook && Boolean(document.querySelector("canvas"));
              delete win.__pmBootReadyProbe;
              return hookReady ? ready() : fallbackReady;
            }
          }
          const result = isReadyFn.call(hook);
          if (win.__PRESSMAKE__ !== hook) return false;
          if (result === true) {
            if (win.__pmBootReadyProbe) delete win.__pmBootReadyProbe;
          } else if (
            result !== null &&
            (typeof result === "object" || typeof result === "function") &&
            typeof (result as PromiseLike<unknown>).then === "function"
          ) {
            const probe: BootReadyAsyncProbe = { hook, probeId: id, fn: isReadyFn, pending: true, ready: false };
            win.__pmBootReadyProbe = probe;
            Promise.resolve(result).then(
              (resolved) => {
                if (win.__pmBootReadyProbe === probe) {
                  probe.pending = false;
                  probe.ready = resolved === true;
                }
              },
              () => {
                if (win.__pmBootReadyProbe === probe) {
                  probe.pending = false;
                  probe.ready = false;
                }
              },
            );
            return false;
          } else {
            if (win.__pmBootReadyProbe) delete win.__pmBootReadyProbe;
            return false;
          }
        }
        if (hook && typeof hook.getSnapshot === "function") return ready();
        return !needsHook && Boolean(document.querySelector("canvas"));
      },
      { needsHook: requireHook, probeId, observe: Boolean(startup) },
      { timeout: timeoutMs },
    );
    try {
      if (startup) {
        const data = await readWithin({ readSnapshot: () => handle.jsonValue(), signal: startup.signal }, 5000);
        if (typeof data === "string") {
          const result = GameSnapshotSchema.safeParse(JSON.parse(data));
          if (result.success && result.data.phase === "playing") startup.snapshot = result.data;
        }
      }
    } finally {
      await handle.dispose();
    }
  } catch (cause) {
    startup?.signal?.throwIfAborted();
    throw new Error(`Game did not become ready within the ${timeoutMs} ms boot budget`, { cause });
  }
}

async function waitForRecordedTick(
  page: Page,
  targetTick: number,
  maxWaitMs: number,
): Promise<void> {
  await page
    .waitForFunction(
      (t: number) => {
        const w = window as unknown as { __pmSamples?: Array<{ tick: number; phase: string }> };
        const last = w.__pmSamples?.at(-1);
        const ends = (window as unknown as { __pmRestartEnds?: Set<number> }).__pmRestartEnds;
        return Boolean(last && (last.phase !== "playing" || (ends ? ends.has(last.tick) : last.tick >= t)));
      },
      targetTick,
      { timeout: maxWaitMs, polling: 16 },
    )
    .catch(() => {});
}

async function drainRecordedTrajectory(
  page: Page,
  gameplayMode: GameplayVerificationMode = "action",
): Promise<DrainedTrajectory> {
  const drained = await page
    .evaluate<{ samples: unknown[]; errors: string[] }>(IN_PAGE_DRAIN_RECORDER_FN)
    .catch(() => ({ samples: [] as unknown[], errors: [] as string[] }));

  return parseDrainedTrajectory(drained.samples, drained.errors, gameplayMode);
}

export interface VerifyAdoptedAssetParams {
  artifact: BuiltArtifact;
  assetRelPath: string;
  expectedSha256: string;
  expectedRgb: [number, number, number];
  /** Required non-empty objectId whose in-viewport screenBounds constrain pixel sampling. */
  targetObjectId: string;
  seed?: number;
  startSceneId?: string;
  executablePath?: string;
}

export interface VerifyAdoptedAssetResult {
  ok: boolean;
  fetchedStatus: number | null;
  fetchedSha256Matched: boolean;
  heroTextureLoaded: boolean;
  heroAssetHashMatched: boolean;
  matchingVisiblePixels: number;
  error?: string;
}

/**
 * Verifies in a real sandboxed Chromium browser that an adopted static asset is:
 * 1. Fetched from the sealed artifact server with HTTP 200 & exact SHA-256 bytes,
 * 2. Loaded as a live Phaser texture (`heroTextureLoaded === true` & matching `heroAssetHash`), AND
 * 3. Visibly rendered with matching RGB pixels onto the live playing viewport around the target object!
 */
export async function verifyAdoptedAssetRendered(
  params: VerifyAdoptedAssetParams,
): Promise<VerifyAdoptedAssetResult> {
  const trimmedTargetId =
    typeof params.targetObjectId === "string" ? params.targetObjectId.trim() : "";
  if (trimmedTargetId.length === 0) {
    return {
      ok: false,
      fetchedStatus: null,
      fetchedSha256Matched: false,
      heroTextureLoaded: false,
      heroAssetHashMatched: false,
      matchingVisiblePixels: 0,
      error: "targetObjectId must be a non-empty object identifier",
    };
  }
  const resolvedBin = await resolveChromiumBinary(params.executablePath);
  const server = await startSealedArtifactServer(params.artifact);
  const expectedRoute = canonicalArtifactRoute(params.assetRelPath);
  let browser: Browser | null = null;
  try {
    ensureLauncherTempDir();
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
      args: [
        "--no-first-run",
        "--mute-audio",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-background-networking",
        "--disable-preconnect",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        `--proxy-server=http://127.0.0.1:${server.port}`,
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
        ...chromiumPlatformArgs(),
        ...(process.platform === "win32" || process.env.PRESSMAKE_DISABLE_WEBGL === "1"
          ? ["--disable-gpu", "--disable-webgl", "--disable-webgl2"]
          : []),
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      let fetchedStatus: number | null = null;
      let fetchedSha256Matched = false;

      page.on("response", (res) => {
        try {
          const pathname = new URL(res.url()).pathname;
          if (pathname === expectedRoute) {
            fetchedStatus = res.status();
            void res
              .body()
              .then((buf) => {
                if (sha256Hex(buf) === params.expectedSha256) {
                  fetchedSha256Matched = true;
                }
              })
              .catch(() => {});
          }
        } catch {
          // ignore
        }
      });

      const seed = params.seed ?? 42;
      const scene = params.startSceneId ?? "cove-main";
      await page.goto(`${server.baseUrl}/?seed=${seed}&scene=${encodeURIComponent(scene)}`, {
        waitUntil: "networkidle",
        timeout: 15_000,
      });
      await page
        .waitForFunction(
          () => Boolean((window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__),
          undefined,
          { timeout: 5000 },
        )
        .catch(() => {});
      await page.locator("#btn-start").first().click({ timeout: 12_000 });
      await page.waitForTimeout(350);

      const snapRes = await readSnapshotSafe(page);
      if (!snapRes.ok) {
        return {
          ok: false,
          fetchedStatus,
          fetchedSha256Matched,
          heroTextureLoaded: false,
          heroAssetHashMatched: false,
          matchingVisiblePixels: 0,
          error: snapRes.error,
        };
      }
      const snap = snapRes.snapshot;
      const heroTextureLoaded = snap.metrics.heroTextureLoaded === true;
      const heroAssetHashMatched = snap.metrics.heroAssetHash === params.expectedSha256;

      const shotPng = await page.screenshot({ type: "png" });
      const decoded = decodeStandardPngRgba(shotPng);

      // Strictly require target object's valid in-viewport screenBounds (never full-screen scan!)
      const targetObj = snap.objects.find((o) => o.objectId === trimmedTargetId);
      const b = targetObj?.screenBounds;
      const validBounds = Boolean(
        b &&
          Number.isFinite(b.x) &&
          Number.isFinite(b.y) &&
          Number.isFinite(b.w) &&
          Number.isFinite(b.h) &&
          b.w > 0 &&
          b.h > 0 &&
          b.x >= 0 &&
          b.y >= 0 &&
          b.x + b.w <= 1 &&
          b.y + b.h <= 1,
      );
      if (!validBounds || !b) {
        return {
          ok: false,
          fetchedStatus,
          fetchedSha256Matched,
          heroTextureLoaded,
          heroAssetHashMatched,
          matchingVisiblePixels: 0,
          error: `Target object "${trimmedTargetId}" missing valid in-viewport screenBounds`,
        };
      }

      const pad = 12;
      const minX = Math.max(0, Math.floor(b.x * decoded.width) - pad);
      const minY = Math.max(0, Math.floor(b.y * decoded.height) - pad);
      const maxX = Math.min(decoded.width - 1, Math.ceil((b.x + b.w) * decoded.width) + pad);
      const maxY = Math.min(decoded.height - 1, Math.ceil((b.y + b.h) * decoded.height) + pad);

      const [tr, tg, tb] = params.expectedRgb;
      const tol = 36;
      let matchingVisiblePixels = 0;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const idx = (y * decoded.width + x) * decoded.channels;
          const r = decoded.pixels[idx]!;
          const g = decoded.pixels[idx + 1]!;
          const bl = decoded.pixels[idx + 2]!;
          if (Math.abs(r - tr) <= tol && Math.abs(g - tg) <= tol && Math.abs(bl - tb) <= tol) {
            matchingVisiblePixels++;
          }
        }
      }

      const ok =
        fetchedStatus === 200 &&
        fetchedSha256Matched &&
        heroTextureLoaded &&
        heroAssetHashMatched &&
        matchingVisiblePixels >= 100;

      return {
        ok,
        fetchedStatus,
        fetchedSha256Matched,
        heroTextureLoaded,
        heroAssetHashMatched,
        matchingVisiblePixels,
      };
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser?.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
