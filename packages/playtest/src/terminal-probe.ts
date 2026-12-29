import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  GameSnapshotSchema,
  terminalControlTicks,
  type AssertionResult,
  type GameSnapshot,
  type InputTraceStep,
  type TerminalOutcomeProbeSpec,
  type TerminalOutcomeRunEvidence,
  type TerminalReplayEvidence,
  type TerminalPlaytest,
  type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { replayExperience } from "./experience-replay.js";
import { formatStoredEvidencePath } from "./core-assertions.js";
import { decodeStandardPngRgba } from "./png.js";

export interface InspectedOutcomeDialog {
  readonly visibleOutcomeDialogCount: number;
  readonly outcomeOwner: "shell" | "custom" | "unknown";
  readonly visibleErrorOverlay: boolean;
  readonly restartButton: {
    readonly found: boolean;
    readonly clickable: boolean;
    readonly x: number;
    readonly y: number;
    readonly selectorHint: string;
    readonly reason?: string;
  };
  readonly dialogTags: readonly string[];
}

/**
 * Inspects visible top-level outcome dialogs and the real restart button inside the single visible dialog.
 * Counts top-level visible outcome roots (ignoring descendants nested inside an already counted root) so
 * shell `.pm-orig-outcome` + a separate visible custom finish modal counts as 2 (duplicate UI rejection).
 */
export const IN_PAGE_INSPECT_OUTCOME_UI_FN = `(() => {
  const isVis = (el) => {
    if (!el || el.hidden) return false;
    let cur = el;
    while (cur && cur !== document.documentElement) {
      if (cur.hidden || cur.getAttribute?.("aria-hidden") === "true") return false;
      const st = window.getComputedStyle?.(cur);
      if (st && (st.display === "none" || st.visibility === "hidden" || Number.parseFloat(st.opacity || "1") <= 0.05)) {
        return false;
      }
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect?.();
    if (!r || r.width < 32 || r.height < 32) return false;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;
    return r.right > 4 && r.left < vw - 4 && r.bottom > 4 && r.top < vh - 4;
  };

  const errorEls = Array.from(document.querySelectorAll('[data-pm-error="true"], [data-pm-shell-error="true"], .pm-orig-error'));
  const visibleErrorOverlay = errorEls.some((el) => isVis(el));

  const selector = [
    '[data-pm-outcome="true"]',
    '[data-pm-outcome-owner]',
    '.pm-orig-outcome',
    'dialog[open]',
    '[role="dialog"]',
    '[aria-modal="true"]',
    '#end',
    '#result',
    '.outcome-modal',
    '.result-modal',
    '.victory-modal',
    '.game-over-modal',
  ].join(', ');

  const rawMatches = Array.from(document.querySelectorAll(selector)).filter((el) => {
    if (!isVis(el)) return false;
    if (el.matches?.('[data-pm-menu="true"], .pm-orig-menu, #menu, [data-pm-error="true"], .pm-orig-error')) return false;
    // Skip hidden/unrelated menu containers that reuse role=dialog before terminal phase.
    if (el.querySelector?.('#btn-start, [data-pressmake-start="true"]') && !el.matches?.('[data-pm-outcome="true"], [data-pm-outcome-owner], .pm-orig-outcome')) {
      return false;
    }
    return true;
  });

  // Deduplicate nested descendants inside an already matched visible dialog root.
  const topRoots = rawMatches.filter((el) => !rawMatches.some((other) => other !== el && other.contains(el)));

  let outcomeOwner = "unknown";
  if (topRoots.length === 1) {
    const ownerAttr = topRoots[0].getAttribute?.("data-pm-outcome-owner");
    if (ownerAttr === "shell" || ownerAttr === "custom") {
      outcomeOwner = ownerAttr;
    } else if (topRoots[0].classList?.contains("pm-orig-outcome")) {
      outcomeOwner = "shell";
    } else {
      outcomeOwner = "custom";
    }
  }

  let restartButton = { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "no single outcome dialog" };
  if (topRoots.length === 1) {
    const dialogRoot = topRoots[0];
    const preferredSelectors = [
      '#btn-restart',
      '[data-pm-control="restart"]',
      '[data-pressmake-restart]',
      '[data-pm-action="restart"]',
    ];
    let btn = null;
    for (const sel of preferredSelectors) {
      const candidate = dialogRoot.querySelector(sel);
      if (candidate && isVis(candidate)) {
        btn = candidate;
        break;
      }
    }
    if (!btn) {
      const buttons = Array.from(dialogRoot.querySelectorAll('button, [role="button"]')).filter((el) => isVis(el));
      btn =
        buttons.find((el) => /restart|replay|again|retry|重开|再来|重新开始|再玩/i.test((el.textContent || "") + " " + (el.id || ""))) ||
          null;
    }
    if (!btn) {
      restartButton = { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "no visible restart button inside outcome dialog" };
    } else {
      const disabled = Boolean(btn.disabled || btn.getAttribute?.("aria-disabled") === "true");
      const r = btn.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : btn;
      const unobstructed = Boolean(hit && (hit === btn || btn.contains(hit)));
      const selectorHint = btn.id ? "#" + btn.id : (btn.getAttribute?.("data-pm-control") ? '[data-pm-control="' + btn.getAttribute("data-pm-control") + '"]' : "dialog button");
      restartButton = {
        found: true,
        clickable: !disabled && unobstructed && r.width >= 20 && r.height >= 20,
        x,
        y,
        selectorHint,
        ...(!unobstructed ? { reason: "restart button obstructed at (" + x + "," + y + ")" } : disabled ? { reason: "restart button disabled" } : {}),
      };
    }
  }

  return {
    visibleOutcomeDialogCount: topRoots.length,
    outcomeOwner,
    visibleErrorOverlay,
    restartButton,
    dialogTags: topRoots.map((el) => (el.id ? "#" + el.id : el.className ? "." + String(el.className).trim().split(/\\s+/).slice(0, 2).join(".") : el.tagName.toLowerCase())),
  };
})()`;

export interface TerminalProbeSession {
  readonly consoleErrors: string[];
  readonly waivedConsoleErrors: string[];
  readonly pageErrors: string[];
  readonly navigate: (url: string, timeoutMs: number) => Promise<void>;
  readonly waitForBootReady: (timeoutMs: number) => Promise<void>;
  readonly triggerRealStart: (trace: InputTraceStep[]) => Promise<void>;
  readonly evaluate: <T = unknown>(expression: string) => Promise<T>;
  readonly readSnapshot: () => Promise<GameSnapshot | null>;
  readonly sendCdp: (method: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly pause: (ms: number) => Promise<void>;
  readonly clickPoint: (x: number, y: number) => Promise<void>;
  readonly tapPoint: (x: number, y: number) => Promise<void>;
  readonly capturePngBytes: (label: "before" | "outcome" | "restart") => Promise<Buffer | undefined>;
  readonly drainPendingChecks?: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface TerminalProbeHostHooks {
  readonly observeOutcome?: (session: TerminalProbeSession, outcome: { png: Buffer; path: string; state: GameSnapshot }) => Promise<void>;
  readonly openIsolatedSession: (
    viewport: ViewportPreset,
    role: "active" | "idle",
    outcome: TerminalOutcomeProbeSpec["outcome"],
  ) => Promise<TerminalProbeSession>;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err instanceof Error && err.name === "AbortError"));
}

// Closing the page also interrupts an in-flight browser call, including a pending setup hook.
function closeOnAbort(session: TerminalProbeSession, signal?: AbortSignal) {
  let closing: Promise<void> | undefined;
  const close = () => closing ??= session.close();
  const abort = () => { void close().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  return () => {
    signal?.removeEventListener("abort", abort);
    return close();
  };
}

function buildInPageRunTerminalSetupScript(
  setup: NonNullable<TerminalOutcomeProbeSpec["setup"]>,
): string {
  const serializedHookId = JSON.stringify(setup.hookId);
  const serializedParams = setup.params !== undefined ? JSON.stringify(setup.params) : "undefined";
  return `(async () => {
    const hookId = ${serializedHookId};
    const hookParams = ${serializedParams};
    const win = window;
    let result;
    if (typeof win.__PRESSMAKE__?.prepareTerminalScenario === "function") {
      result = await win.__PRESSMAKE__.prepareTerminalScenario(hookId, hookParams);
    } else {
      const fn = win.__PRESSMAKE_TERMINAL_SCENARIOS__?.[hookId];
      if (typeof fn !== "function") return { invoked: false };
      result = await fn(hookParams);
    }
    // Read the origin tick in the same browser turn as setup. A separate
    // CDP call can land several frames later under SwiftShader.
    return { invoked: result !== false, snapshot: win.__PRESSMAKE__?.getSnapshot?.() };
  })()`;
}

async function readSnapshotSafe(session: TerminalProbeSession, signal?: AbortSignal): Promise<GameSnapshot | null> {
  try {
    const raw = await session.readSnapshot();
    if (!raw) return null;
    const parsed = GameSnapshotSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    return null;
  }
}

async function inspectOutcomeUi(session: TerminalProbeSession, signal?: AbortSignal): Promise<InspectedOutcomeDialog> {
  try {
    const raw = await session.evaluate<unknown>(IN_PAGE_INSPECT_OUTCOME_UI_FN);
    if (raw && typeof raw === "object") {
      return raw as InspectedOutcomeDialog;
    }
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    // Fall through to empty result
  }
  return {
    visibleOutcomeDialogCount: 0,
    outcomeOwner: "unknown",
    visibleErrorOverlay: false,
    restartButton: { found: false, clickable: false, x: 0, y: 0, selectorHint: "", reason: "DOM inspection failed" },
    dialogTags: [],
  };
}

async function captureTerminalCheckpointPng(params: {
  session: TerminalProbeSession;
  label: "before" | "outcome" | "restart";
  outPath: string;
  viewport: ViewportPreset;
  evidenceBaseDir?: string | undefined;
  frames: string[];
  signal?: AbortSignal | undefined;
}): Promise<{ storedPath: string; sha256Hex: string; png: Buffer } | null> {
  params.signal?.throwIfAborted();
  const pngBytes = await params.session.capturePngBytes(params.label);
  if (!pngBytes || pngBytes.byteLength === 0) return null;
  const decoded = decodeStandardPngRgba(pngBytes);
  if (decoded.width !== params.viewport.width || decoded.height !== params.viewport.height) return null;
  await writeFile(params.outPath, pngBytes, params.signal ? { signal: params.signal } : undefined);
  const digest = sha256Hex(pngBytes);
  params.frames.push(params.outPath);
  return {
    png: pngBytes,
    storedPath: formatStoredEvidencePath(params.outPath, params.evidenceBaseDir),
    sha256Hex: digest,
  };
}

interface TerminalProbeParams {
  readonly viewport: ViewportPreset;
  readonly spec: TerminalOutcomeProbeSpec;
  readonly url: string;
  readonly seed: number;
  readonly startSceneId: string;
  readonly bootTimeoutMs: number;
  readonly framesDir: string;
  readonly evidenceBaseDir?: string;
  readonly frames: string[];
  readonly trace: InputTraceStep[];
  readonly parentConsoleErrors: string[];
  readonly parentWaivedConsoleErrors: string[];
  readonly parentPageErrors: string[];
  readonly hosts: TerminalProbeHostHooks;
  readonly signal?: AbortSignal;
}

async function prepareTerminalRun(
  session: TerminalProbeSession,
  params: TerminalProbeParams,
  trace: InputTraceStep[],
): Promise<GameSnapshot> {
  const { seed, startSceneId, bootTimeoutMs, signal } = params;
  signal?.throwIfAborted();
  await session.navigate(params.url, bootTimeoutMs);
  await session.waitForBootReady(bootTimeoutMs);
  if ((await readSnapshotSafe(session, signal))?.phase !== "menu") {
    throw new Error("Terminal probe requires a menu state before sending real Start input");
  }
  await session.triggerRealStart(trace);
  const startDeadline = Date.now() + 2500;
  let playing = await readSnapshotSafe(session, signal);
  while (Date.now() < startDeadline && playing?.phase !== "playing") {
    signal?.throwIfAborted();
    await session.pause(40);
    playing = await readSnapshotSafe(session, signal);
  }
  if (!playing || playing.phase !== "playing" || playing.seed !== seed || playing.sceneId !== startSceneId) {
    throw new Error("Terminal probe could not start the requested seed and scene");
  }
  return prepareTerminalBaseline(session, params, playing);
}

async function prepareTerminalBaseline(session: TerminalProbeSession, params: TerminalProbeParams, playing: GameSnapshot) {
  const { spec, seed, startSceneId, signal } = params;
  signal?.throwIfAborted();
  let baseline: GameSnapshot | null = playing;
  if (spec.setup) {
    const prepared = await session.evaluate<{ invoked?: boolean; snapshot?: unknown }>(
      buildInPageRunTerminalSetupScript(spec.setup),
    );
    if (!prepared?.invoked) throw new Error(`Missing or failed terminal setup hook "${spec.setup.hookId}"`);
    const parsed = GameSnapshotSchema.safeParse(prepared.snapshot);
    baseline = parsed.success ? parsed.data : null;
  }
  const ui = await inspectOutcomeUi(session, signal);
  if (ui.visibleOutcomeDialogCount > 0 && baseline?.phase === "playing") {
    throw new Error("Terminal outcome UI appeared without real gameplay input");
  }
  if (!baseline || baseline.phase !== "playing" || baseline.seed !== seed ||
    baseline.sceneId !== startSceneId || baseline.tick < playing.tick ||
    ui.visibleOutcomeDialogCount > 0 || ui.visibleErrorOverlay) {
    throw new Error("Terminal setup must leave the same simulation playing before input and without an outcome dialog");
  }
  return baseline;
}

async function replayTerminalRound(session: TerminalProbeSession, params: TerminalProbeParams, baseline: GameSnapshot) {
  const { spec, viewport, trace, signal, seed, startSceneId } = params;
  const firstInput = trace.length;
  let atInput: GameSnapshot | undefined;
  let observableDetail: string | undefined;
  let failureReason: string | undefined;
  try {
    observableDetail = await replayExperience(spec, viewport, {
      signal,
      send: (method, args) => session.sendCdp(method, args),
      evaluate: (script) => session.evaluate(script),
      readSnapshot: () => readSnapshotSafe(session, signal),
      pause: (ms) => {
        signal?.throwIfAborted();
        return session.pause(ms);
      },
      onOutcome: (before) => { atInput = before; },
    }, trace);
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    failureReason = `Terminal real input replay failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const inputs = trace.slice(firstInput).filter(step =>
    step.action === "key_down" || step.action === "pointer_tap" || step.action === "pointer_drag" ||
    (step.action === "mouse_button" && step.down));
  if (!atInput || !inputs.length) {
    failureReason ??= "Terminal probe did not deliver any gameplay input";
  } else if (atInput.phase !== "playing" || atInput.seed !== seed || atInput.sceneId !== startSceneId ||
    atInput.tick < baseline.tick) {
    failureReason ??= "Terminal simulation changed before real gameplay input";
  }

  let endSnap = await readSnapshotSafe(session, signal);
  const deadline = Date.now() + Math.max(500, spec.settleMs ?? 600);
  while (!failureReason && endSnap?.phase === "playing" && Date.now() < deadline) {
    signal?.throwIfAborted();
    await session.pause(40);
    endSnap = await readSnapshotSafe(session, signal);
  }

  let replay: TerminalReplayEvidence | undefined;
  if (!endSnap) {
    failureReason ??= "Snapshot unavailable after terminal input replay";
  } else if (atInput) {
    const { tick, phase, sceneId } = endSnap;
    const before = spec.metric && atInput.metrics[spec.metric.name];
    const after = spec.metric && endSnap.metrics[spec.metric.name];
    const priorEvents = new Set([...baseline.recentEvents, ...atInput.recentEvents].map(event => event.trim()));
    const newEvents = endSnap.recentEvents.map(event => event.trim()).filter(event => event && !priorEvents.has(event))
      .slice(0, 8).map(event => event.slice(0, 160));
    replay = {
      startTick: baseline.tick, inputTick: atInput.tick, endTick: tick, seed: endSnap.seed, sceneId, phase, inputs, newEvents,
      ...(spec.metric && before !== undefined && after !== undefined
        ? { metric: { name: spec.metric.name, before, after } } : {}),
    };
    if (endSnap.seed !== seed || sceneId !== startSceneId) {
      failureReason ??= `Terminal outcome switched seed/scene: got (${endSnap.seed}, ${sceneId}), expected (${seed}, ${startSceneId})`;
    } else if (phase !== spec.outcome) {
      failureReason ??= `Expected terminal phase "${spec.outcome}", observed "${phase}" at tick ${tick}`;
    } else if (tick <= baseline.tick || tick < atInput.tick) {
      failureReason ??= `Terminal phase "${spec.outcome}" did not advance simulation tick (baseline=${baseline.tick}, end=${tick})`;
    } else if (spec.metric) {
      if (baseline.metrics[spec.metric.name] === spec.metric.equals || after !== spec.metric.equals) {
        failureReason ??= `Terminal gameplay metric "${spec.metric.name}" must change and hold through the outcome`;
      }
    } else if (newEvents.length) {
      observableDetail = `Gameplay events: ${newEvents.join(", ")}`;
    } else if (spec.setup) {
      failureReason ??= "A near-finish probe requires a changed gameplay metric or a new gameplay event";
    }
  }
  return { endSnap, replay, observableDetail, failureReason };
}

function outcomeUiFailure(ui: InspectedOutcomeDialog, outcome: TerminalOutcomeProbeSpec["outcome"]) {
  if (ui.visibleErrorOverlay) return "Shell error overlay appeared during terminal outcome";
  if (ui.visibleOutcomeDialogCount === 0) return `Reached phase "${outcome}" but no visible outcome dialog was rendered`;
  if (ui.visibleOutcomeDialogCount > 1) {
    return `Duplicate visible outcome dialogs detected (${ui.visibleOutcomeDialogCount}: ${ui.dialogTags.join(", ")}); single outcome owner required`;
  }
  if (!ui.restartButton.found || !ui.restartButton.clickable) {
    return `Outcome dialog restart button is not clickable (${ui.restartButton.reason ?? "unavailable"})`;
  }
  return undefined;
}

async function verifyIdleControl(
  params: TerminalProbeParams,
  elapsedTicks: number,
): Promise<number> {
  params.signal?.throwIfAborted();
  const control = await params.hosts.openIsolatedSession(params.viewport, "idle", params.spec.outcome);
  const close = closeOnAbort(control, params.signal);
  let idleComparedTicks: number | undefined;
  let idleError: unknown;
  try {
    const baseline = await prepareTerminalRun(control, params, []);
    const originTick = params.spec.setup ? baseline.tick : 0;
    let current = baseline;
    const deadline = Date.now() + params.bootTimeoutMs;
    do {
      params.signal?.throwIfAborted();
      if (current.phase !== "playing" || current.seed !== params.seed || current.sceneId !== params.startSceneId) {
        throw new Error("Terminal outcome or scene change occurred without real gameplay input");
      }
      if (params.spec.metric && current.metrics[params.spec.metric.name] === params.spec.metric.equals) {
        throw new Error("Terminal gameplay metric also changed without input");
      }
      if (current.tick >= originTick + elapsedTicks) {
        const ui = await inspectOutcomeUi(control, params.signal);
        const atComparison = await readSnapshotSafe(control, params.signal);
        if (atComparison?.phase !== "playing" || ui.visibleOutcomeDialogCount || ui.visibleErrorOverlay) {
          throw new Error("Terminal UI appeared without real gameplay input");
        }
        await control.pause(60);
        await control.drainPendingChecks?.();
        idleComparedTicks = current.tick - originTick;
        break;
      }
      await control.pause(25);
      const next = await readSnapshotSafe(control, params.signal);
      if (!next || next.tick < current.tick) throw new Error("Idle terminal control lost simulation state");
      current = next;
    } while (Date.now() < deadline);
    if (idleComparedTicks === undefined) {
      throw new Error("Idle terminal control could not advance to the active run’s transition tick");
    }
  } catch (err) {
    idleError = err;
  } finally {
    if (!params.signal?.aborted) {
      await control.drainPendingChecks?.().catch(() => {});
    }
    await close();
    params.parentConsoleErrors.push(...control.consoleErrors);
    params.parentWaivedConsoleErrors.push(...control.waivedConsoleErrors);
    params.parentPageErrors.push(...control.pageErrors);
  }
  params.signal?.throwIfAborted();
  if (idleError !== undefined) throw idleError;
  if (!params.signal?.aborted && (control.consoleErrors.length || control.pageErrors.length)) {
    throw new Error("Runtime errors in idle terminal control");
  }
  return idleComparedTicks!;
}

async function runSingleTerminalOutcomeProbe(params: TerminalProbeParams): Promise<TerminalOutcomeRunEvidence> {
  const { viewport, spec, seed, startSceneId, signal } = params;
  const session = await params.hosts.openIsolatedSession(viewport, "active", spec.outcome);
  const close = closeOnAbort(session, signal);
  const { consoleErrors, waivedConsoleErrors, pageErrors } = session;

  const beforeFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-before.png`);
  const outcomeFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-outcome.png`);
  const restartFile = path.join(params.framesDir, `06-${viewport.id}-terminal-${spec.outcome}-restart.png`);

  let beforeScreenshotPath: string | undefined;
  let beforeScreenshotSha256Hex: string | undefined;
  let outcomeScreenshotPath: string | undefined;
  let outcomeScreenshotSha256Hex: string | undefined;
  let postRestartScreenshotPath: string | undefined;
  let postRestartScreenshotSha256Hex: string | undefined;
  let baselineTick = 0;
  let idleComparedTicks: number | undefined;
  let transitionTick = 0;
  let reachedPhase: "cleared" | "failed" = spec.outcome;
  let visibleOutcomeDialogCount = 0;
  let outcomeOwner: "shell" | "custom" | "unknown" = "unknown";
  let outcomeRestartClickable = false;
  let restartedCleanly = false;
  let postRestartSeed: number | undefined;
  let postRestartTickAfterReset: number | undefined;
  let advanced: GameSnapshot | undefined;
  let postRestartReplay: TerminalReplayEvidence | undefined;
  let setupHookUsed: string | undefined;
  let observableDetail: string | undefined;
  let failureReason: string | undefined;

  try {
    const baseline = await prepareTerminalRun(session, params, params.trace);
    baselineTick = baseline.tick;
    setupHookUsed = spec.setup?.hookId;
    try {
      const capturedBefore = await captureTerminalCheckpointPng({
        session,
        label: "before",
        outPath: beforeFile,
        viewport,
        evidenceBaseDir: params.evidenceBaseDir,
        frames: params.frames,
        signal,
      });
      if (capturedBefore) {
        beforeScreenshotPath = capturedBefore.storedPath;
        beforeScreenshotSha256Hex = capturedBefore.sha256Hex;
      } else {
        failureReason = "Failed to capture terminal before-input PNG screenshot";
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      failureReason = `Failed to capture terminal before-input PNG screenshot: ${err instanceof Error ? err.message : String(err)}`;
    }

    const firstRound = !failureReason ? await replayTerminalRound(session, params, baseline) : undefined;
    const endSnap = firstRound ? firstRound.endSnap : await readSnapshotSafe(session, signal);
    failureReason ??= firstRound?.failureReason;
    observableDetail = firstRound?.observableDetail;
    if (!failureReason && endSnap?.phase === spec.outcome) {
      reachedPhase = endSnap.phase;
      transitionTick = endSnap.tick;
    }

    const uiInspection = await inspectOutcomeUi(session, signal);
    visibleOutcomeDialogCount = uiInspection.visibleOutcomeDialogCount;
    outcomeOwner = uiInspection.outcomeOwner;
    outcomeRestartClickable = uiInspection.restartButton.clickable;
    failureReason ??= outcomeUiFailure(uiInspection, spec.outcome);

    // Capture outcome screenshot even on failure for visual diagnosis
    try {
      const capturedOutcome = await captureTerminalCheckpointPng({
        session,
        label: "outcome",
        outPath: outcomeFile,
        viewport,
        evidenceBaseDir: params.evidenceBaseDir,
        frames: params.frames,
        signal,
      });
      if (capturedOutcome) {
        outcomeScreenshotPath = capturedOutcome.storedPath;
        outcomeScreenshotSha256Hex = capturedOutcome.sha256Hex;
        if (endSnap?.phase === spec.outcome && endSnap.sceneId === startSceneId && endSnap.seed === seed) {
          await params.hosts.observeOutcome?.(session, {
            png: capturedOutcome.png, path: capturedOutcome.storedPath, state: endSnap,
          });
        }
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      // Missing outcome capture is enforced explicitly below.
    }

    // Click/tap the dialog's own real restart button and verify clean reset + forward tick advancement
    if (!failureReason) {
      const { x, y, selectorHint } = uiInspection.restartButton;
      params.trace.push({ tick: transitionTick, action: "click_selector", selector: selectorHint || "#btn-restart" });
      if (viewport.hasTouch) {
        await session.tapPoint(x, y);
      } else {
        await session.clickPoint(x, y);
      }

      const resetDeadline = Date.now() + 2200;
      let resetSnap = await readSnapshotSafe(session, signal);
      while (
        Date.now() < resetDeadline &&
        (!resetSnap || resetSnap.phase !== "playing" || resetSnap.tick >= transitionTick)
      ) {
        signal?.throwIfAborted();
        await session.pause(35);
        resetSnap = await readSnapshotSafe(session, signal);
      }

      const uiAfterRestart = await inspectOutcomeUi(session, signal);
      if (!resetSnap || resetSnap.phase !== "playing") {
        failureReason = `Clicking outcome restart button did not return to playing phase (got "${resetSnap?.phase ?? "null"}")`;
      } else if (resetSnap.seed !== seed || resetSnap.sceneId !== startSceneId) {
        failureReason = `Outcome restart changed seed/scene: got (${resetSnap.seed}, ${resetSnap.sceneId}), expected (${seed}, ${startSceneId})`;
      } else if (resetSnap.tick >= transitionTick || resetSnap.tick > 12 ||
        (resetSnap.elapsedSec !== undefined && resetSnap.elapsedSec > 0.25)) {
        failureReason = `Outcome restart did not reset simulation tick (before=${transitionTick}, after=${resetSnap.tick})`;
      } else if (spec.metric && resetSnap.metrics[spec.metric.name] === spec.metric.equals) {
        failureReason = `Outcome restart retained terminal gameplay metric "${spec.metric.name}"`;
      } else if (uiAfterRestart.visibleOutcomeDialogCount > 0) {
        failureReason = `Stale outcome dialog remained visible after restart (${uiAfterRestart.dialogTags.join(", ")})`;
      } else if (uiAfterRestart.visibleErrorOverlay) {
        failureReason = "Shell error overlay appeared after clicking outcome restart";
      } else {
        postRestartSeed = resetSnap.seed;
        postRestartTickAfterReset = resetSnap.tick;

        // Confirm simulation advances forward cleanly after dialog closes
        const advanceDeadline = Date.now() + 1800;
        let advSnap = resetSnap;
        while (Date.now() < advanceDeadline && advSnap.phase === "playing" && advSnap.tick <= resetSnap.tick + 2) {
          signal?.throwIfAborted();
          await session.pause(45);
          advSnap = (await readSnapshotSafe(session, signal)) ?? advSnap;
        }
        if (advSnap.seed !== seed || advSnap.sceneId !== startSceneId) {
          failureReason = "Outcome restart switched seed or scene while advancing";
        } else if (advSnap.phase !== "playing" || advSnap.tick <= resetSnap.tick) {
          failureReason = `Simulation ticks did not advance after outcome restart (resetTick=${resetSnap.tick}, laterTick=${advSnap.tick})`;
        } else {
          advanced = advSnap;
          restartedCleanly = true;
          try {
            const capturedRestart = await captureTerminalCheckpointPng({
              session,
              label: "restart",
              outPath: restartFile,
              viewport,
              evidenceBaseDir: params.evidenceBaseDir,
              frames: params.frames,
              signal,
            });
            if (capturedRestart) {
              postRestartScreenshotPath = capturedRestart.storedPath;
              postRestartScreenshotSha256Hex = capturedRestart.sha256Hex;
            }
          } catch (err) {
            if (isAbortError(err, signal)) throw err;
            // Missing restart capture is enforced explicitly below.
          }
        }
      }
    }

    if (!failureReason && (!beforeScreenshotSha256Hex || !outcomeScreenshotSha256Hex || !postRestartScreenshotSha256Hex)) {
      failureReason = "Missing terminal before, outcome, or restart screenshot";
    }
    if (!failureReason && (outcomeScreenshotSha256Hex === beforeScreenshotSha256Hex ||
        outcomeScreenshotSha256Hex === postRestartScreenshotSha256Hex)) {
      failureReason = "Terminal outcome screenshot repeats a playing frame";
    }
    if (!failureReason && advanced) {
      // Reuse the restarted page. Only cold starts go through navigation and Start.
      try {
        const restartBaseline = await prepareTerminalBaseline(session, params, advanced);
        const secondRound = await replayTerminalRound(session, params, restartBaseline);
        postRestartReplay = secondRound.replay;
        const reason = secondRound.failureReason ?? outcomeUiFailure(await inspectOutcomeUi(session, signal), spec.outcome);
        if (reason) failureReason = `Post-restart replay failed: ${reason}`;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        failureReason = `Post-restart replay failed: ${err instanceof Error ? err.message : String(err)}`;
      }

      // Keep the independent first-round control even when the second attempt fails.
      idleComparedTicks = await verifyIdleControl(params, terminalControlTicks(spec, baselineTick, transitionTick, postRestartReplay));
    }

    // Drain any pending asset checks and trailing CDP error events before deciding
    await session.pause(60);
    await session.drainPendingChecks?.();
    if (!failureReason && (pageErrors.length > 0 || consoleErrors.length > 0)) {
      const sample = pageErrors[0] ?? consoleErrors[0] ?? "runtime error";
      failureReason = `Runtime errors during terminal outcome window (pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}): ${sample.slice(0, 180)}`;
    }
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    failureReason = failureReason ?? (err instanceof Error ? err.message : String(err));
  } finally {
    if (!signal?.aborted) {
      await session.drainPendingChecks?.().catch(() => {});
    }
    await close();
    signal?.throwIfAborted();
  }

  // Fold errors from the terminal window into the main runner so shell/page faults can NEVER be washed away.
  params.parentConsoleErrors.push(...consoleErrors);
  params.parentWaivedConsoleErrors.push(...waivedConsoleErrors);
  params.parentPageErrors.push(...pageErrors);

  const passed = !failureReason && pageErrors.length === 0 && consoleErrors.length === 0;
  return {
    viewportId: viewport.id,
    outcome: spec.outcome,
    seed,
    sceneId: startSceneId,
    ...(setupHookUsed ? { setupHookUsed } : {}),
    baselineTick,
    ...(idleComparedTicks !== undefined ? { idleComparedTicks } : {}),
    transitionTick,
    reachedPhase,
    visibleOutcomeDialogCount,
    outcomeOwner,
    outcomeRestartClickable,
    restartedCleanly,
    ...(postRestartSeed !== undefined ? { postRestartSeed } : {}),
    ...(postRestartTickAfterReset !== undefined ? { postRestartTickAfterReset } : {}),
    ...(advanced ? { postRestartAdvancedTick: advanced.tick } : {}),
    ...(postRestartReplay ? { postRestartReplay } : {}),
    ...(beforeScreenshotPath ? { beforeScreenshotPath } : {}),
    ...(beforeScreenshotSha256Hex ? { beforeScreenshotSha256Hex } : {}),
    ...(outcomeScreenshotPath ? { outcomeScreenshotPath } : {}),
    ...(outcomeScreenshotSha256Hex ? { outcomeScreenshotSha256Hex } : {}),
    ...(postRestartScreenshotPath ? { postRestartScreenshotPath } : {}),
    ...(postRestartScreenshotSha256Hex ? { postRestartScreenshotSha256Hex } : {}),
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
    ...(observableDetail ? { observableDetail: observableDetail.slice(0, 320) } : {}),
    passed,
    ...(failureReason ? { failureReason: failureReason.slice(0, 400) } : {}),
  };
}

/**
 * Executes the `terminalPlaytest` contract for one viewport.
 * - `endless`: cleanly skips terminal assertion (returns null assertion + empty runs).
 * - `finite`: executes every required outcome in an isolated browser context, returning a mandatory
 *   digest-bound `terminal_outcome_reachable` assertion and structured `TerminalOutcomeRunEvidence[]`.
 */
export async function runTerminalPlaytestForViewport(params: {
  readonly terminalPlaytest: TerminalPlaytest;
  readonly viewport: ViewportPreset;
  readonly url: string;
  readonly seed: number;
  readonly startSceneId: string;
  readonly bootTimeoutMs: number;
  readonly framesDir: string;
  readonly evidenceBaseDir?: string;
  readonly frames: string[];
  readonly trace: InputTraceStep[];
  readonly parentConsoleErrors: string[];
  readonly parentWaivedConsoleErrors: string[];
  readonly parentPageErrors: string[];
  readonly hosts: TerminalProbeHostHooks;
  readonly signal?: AbortSignal;
}): Promise<{ assertion: AssertionResult | null; runs: TerminalOutcomeRunEvidence[] }> {
  if (params.terminalPlaytest.kind === "endless") {
    return { assertion: null, runs: [] };
  }

  const runs: TerminalOutcomeRunEvidence[] = [];
  for (const spec of params.terminalPlaytest.outcomes) {
    params.signal?.throwIfAborted();
    const run = await runSingleTerminalOutcomeProbe({
      viewport: params.viewport,
      spec,
      url: params.url,
      seed: params.seed,
      startSceneId: params.startSceneId,
      bootTimeoutMs: params.bootTimeoutMs,
      framesDir: params.framesDir,
      ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
      frames: params.frames,
      trace: params.trace,
      parentConsoleErrors: params.parentConsoleErrors,
      parentWaivedConsoleErrors: params.parentWaivedConsoleErrors,
      parentPageErrors: params.parentPageErrors,
      hosts: params.hosts,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    runs.push(run);
  }

  const failedRuns = runs.filter((r) => !r.passed);
  const allPassed = failedRuns.length === 0 && runs.length === params.terminalPlaytest.outcomes.length;
  const primaryRun = failedRuns[0] ?? runs[0];
  const message = allPassed
    ? `${runs.length}/${runs.length} finite terminal outcome(s) reached before and after restart with single dialog and 0 errors (${runs.map((r) => `${r.outcome}@t${r.transitionTick}/t${r.postRestartReplay?.endTick}`).join(", ")})`
    : failedRuns.map((r) => `[${r.outcome}] ${r.failureReason ?? "failed"}`).join(" | ");

  const assertion: AssertionResult = {
    id: "terminal_outcome_reachable",
    viewportId: params.viewport.id,
    name: "Finite game reaches the declared outcome via real input before and after restart",
    mandatory: true,
    passed: allPassed,
    message,
    ...(primaryRun?.outcomeScreenshotPath
      ? { screenshotPath: path.join(params.framesDir, `06-${params.viewport.id}-terminal-${primaryRun.outcome}-outcome.png`) }
      : {}),
    ...(primaryRun?.outcomeScreenshotSha256Hex ? { screenshotSha256Hex: primaryRun.outcomeScreenshotSha256Hex } : {}),
    ...(primaryRun ? { tick: primaryRun.transitionTick } : {}),
  };

  return { assertion, runs };
}
