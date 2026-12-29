import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodePngRgba,
  generateProceduralGlbBuffer,
  LocalCasStore,
  synthesizeProceduralWavBuffer,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  CREATOR_EXPERIENCE_PROBE_EXAMPLE,
  DESKTOP_VIEWPORT_PRESET,
  MOBILE_PORTRAIT_VIEWPORT_PRESET,
  LiveGrowthEventSchema,
  PlaytestEvidenceSchema,
  type CodingRunRequest,
  type LiveGrowthEvent,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { MAX_IN_TURN_CANDIDATES, StudioHost, type SequencedStudioEvent } from "../../host.js";
import {
  classifyLiveGrowthChange,
  classifyLiveGrowthTool,
  computeEntrySemanticDigest,
  computeWallClockPercentiles,
  extractDirtyRelativePath,
  LiveGrowthWatcher,
  type FirstPlayableTimelineSnapshot,
  type LiveGrowthWatcherOptions,
} from "./live-growth-watcher.js";
import {
  clearFirstPlayableTimelineHistoryForTest,
  getFirstPlayableTimelineByTurnToken,
  registerPrepareOriginalClockSample,
} from "./agent-turn.js";
import type { BuiltInteractiveCandidate } from "../types.js";
import { LiveGrowthMedia } from "./live-growth-media.js";
import { buildCandidateInspectionOp } from "./candidate-build.js";
import { hasDesktopControlEvidence } from "./first-control-preview.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Other test files can be running a real browser probe in the same temp root.
function trackLiveDirectories(host: StudioHost) {
  const compiles = vi.spyOn(host["compilationCache"], "validateAndBuildWithReceipt");
  return () => compiles.mock.calls.map(([, work]) => path.dirname(work))
    .filter(dir => path.basename(dir).startsWith("pm-live-growth-") && existsSync(dir));
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-lg",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makePassingPlaytestExecutor(): Required<PlaytestExecutor> {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 180, 250, 255]) });
  return {
    suiteVersion: "2.0.0",
    async probeBoot(params) {
      const desktop = params.profile.viewports[0]!;
      const frame = path.join(params.evidenceOutputDir, "frame.png");
      await mkdir(params.evidenceOutputDir, { recursive: true });
      await writeFile(frame, png1x1);
      return {
        artifactDigestHex: params.artifact.artifactDigestHex, testSuiteVersion: "2.0.0",
        seed: params.seed, startSceneId: params.startSceneId, hookDetected: true,
        navigationSucceeded: true, sceneMatched: true, rendered: true, contextLost: false,
        pageErrors: [], consoleErrors: [], waivedConsoleErrors: [], missingAssets: [],
        screenshotPath: frame, screenshotSha256Hex: sha256Hex(png1x1),
        environment: {
          browserName: "chromium", browserVersion: "136", gpuBackend: "angle-metal",
          renderMode: "hardware", webgl2Available: true, viewportId: desktop.id,
          viewportWidth: desktop.width, viewportHeight: desktop.height,
        },
      };
    },
    async run(params) {
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const rel = (abs: string) =>
        params.evidenceBaseDir
          ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(abs)).split(path.sep).join("/")
          : abs;
      const pathsByVp = new Map<string, string>();
      for (const vp of params.profile.viewports) {
        const abs = path.join(params.evidenceOutputDir, `${vp.id}.png`);
        await writeFile(abs, png1x1);
        pathsByVp.set(vp.id, rel(abs));
      }
      const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(traceAbs, "{}");
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-lg-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
        hookDetected: true,
        smokePromotionAuthorized: false,
        uiLayoutAudit: params.profile.viewports.map(view => ({
          viewportId: view.id, phase: "playing",
          dimensions: {
            geometryAndClipping: "passed", hitOcclusion: "passed", touchErgonomics: "unverified",
            safeArea: "passed", canvasCredibility: "passed", contractDeclaration: "passed",
          },
        })),
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          [
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: pathsByVp.get(vp.id)!,
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => pathsByVp.get(vp.id)!),
        tracePath: rel(traceAbs),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeToolFinishedEvent(attemptId: string, toolName = "write_file"): RuntimeEvent {
  return {
    type: "tool_finished",
    attemptId,
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    toolName,
    ok: true,
    durationMs: 12,
    timestamp: new Date().toISOString(),
  };
}

async function waitForCondition<T>(
  predicate: () => T | undefined,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

afterEach(async () => {
  clearFirstPlayableTimelineHistoryForTest();
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function previewPolicy(engineId: string) {
  return {
    expectedSuiteVersion: "2.0.0",
    profile: {
      engineId, defaultSceneId: "main", defaultSeed: 0, requiresWebGL: engineId === "three-3d",
      requiresPressMakeHook: true, bootTimeoutMs: 30_000,
      viewports: [DESKTOP_VIEWPORT_PRESET, MOBILE_PORTRAIT_VIEWPORT_PRESET],
      mandatoryAssertions: ["boot_no_errors", "seed_and_scene_bound", "start_transitions_to_playing", "real_input_moves_player"],
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function watchPreview(engineId: "three-3d" | "phaser-2d", playtest: PlaytestExecutor = makePassingPlaytestExecutor()) {
  const workspaceDir = await makeTempDir("pm-lg-race-");
  const entry = path.join(workspaceDir, "src/main.ts");
  await mkdir(path.dirname(entry));
  await writeFile(entry, "export const v = 0;");
  await copyFile(path.resolve(import.meta.dirname, `../../../../engines/${engineId}/templates/blank/design-constraints.json`),
    path.join(workspaceDir, "design-constraints.json"));
  const store = new LocalCasStore(path.join(workspaceDir, ".cas-test"));
  const sync = { casVersion: 1, workerEpoch: 2 };
  const turn = { state: { attemptId: "race", phase: "running", sqlCommitted: false },
    turnToken: "token", abortController: new AbortController() };
  const ctx = {
    project: { projectId: "project", engineId, skeletonId: "blank" }, engine: { id: engineId }, store,
    ledger: { getProjectPolicy: () => previewPolicy(engineId), getProjectSyncState: () => sync },
  } as unknown as LiveGrowthWatcherOptions["ctx"];
  const active = { project: ctx as typeof ctx | null, turn, sync };
  const dirs: string[] = [];
  const events: LiveGrowthEvent[] = [];
  const ready: string[] = [];
  const retained: BuiltInteractiveCandidate[] = [];
  const timeline: FirstPlayableTimelineSnapshot[] = [];
  const lastGood = { value: null as string | null };
  const abort = new AbortController();
  const host = {
    playtest, getActiveProject: () => active.project, getActiveTurnCtx: () => active.turn,
    emit: (event: LiveGrowthEvent) => events.push(event),
    compilationCache: {
      async validateAndBuildWithReceipt(_engine: unknown, work: string, outDir: string) {
        dirs.push(path.dirname(outDir));
        await mkdir(outDir);
        const artifactDigestHex = sha256Hex(await readFile(path.join(work, "src/main.ts")));
        return { validation: { ok: true }, artifact: { artifactDigestHex, outDir }, receipt: {} };
      },
    },
  } as unknown as LiveGrowthWatcherOptions["host"];
  const watcher = new LiveGrowthWatcher({
    host, ctx, workspaceDir, attemptId: turn.state.attemptId, turnToken: turn.turnToken,
    expectedRevision: 0, baseSync: { ...sync }, signal: abort.signal, debounceMs: 1,
    checkFirstControls: engineId === "three-3d", lastGoodDigestRef: lastGood,
    onFirstPlayableTimelineUpdate: frame => timeline.push(frame),
    beginCandidate: () => candidate => {
      // Mirror the host's ready notification only for a desktop control replay.
      if (candidate.desktopControlsChecked) ready.push(candidate.artifact.artifactDigestHex);
      retained.push(candidate);
      return "11111111-1111-4111-8111-111111111111";
    },
  });
  await watcher.start();
  async function write(version: number, notify = true) {
    const source = `export const v = ${version};`;
    await writeFile(entry, source);
    if (notify) watcher.handleRuntimeEvent(makeToolFinishedEvent("race"));
    return sha256Hex(source);
  }
  const updates = () => events.filter(event => event.type === "live_preview_updated");
  const failures = () => events.filter(event => event.type === "live_preview_building" && event.probeState === "editing_in_progress");
  async function close() {
    await watcher.stop();
    for (const candidate of retained) {
      expect(await readdir(candidate.tmpDir)).toEqual(["out"]);
      await rm(candidate.tmpDir, { recursive: true, force: true });
    }
    expect(dirs.filter(dir => existsSync(dir))).toEqual([]);
  }
  const idle = () => vi.waitUntil(() => !watcher["debounceTimer"] && !watcher["inFlight"] &&
    !watcher["checkpointQueued"], { interval: 10, timeout: 3000 });
  return { idle, watcher, active, abort, dirs, ready, timeline, lastGood, write, updates, failures, close, store, workspaceDir };
}

describe("live preview freshness", () => {
  it.each(["new write", "silent write", "same bytes after stale failure"])(
    "reserves the first milestone for a fresh replay (%s)", async scenario => {
      const executor = makePassingPlaytestExecutor();
      const run = executor.run;
      const gate = deferred();
      const replay = vi.spyOn(executor, "run").mockImplementationOnce(async params => {
        const evidence = await run(params);
        await gate.promise;
        return scenario === "same bytes after stale failure" ? { ...evidence, hookDetected: false } : evidence;
      });
      const boot = vi.spyOn(executor, "probeBoot");
      const fixture = await watchPreview("three-3d", executor);
      try {
        const stale = await fixture.write(1);
        await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
        const latest = await fixture.write(scenario === "same bytes after stale failure" ? 1 : 2,
          scenario !== "silent write");
        gate.resolve();
        await vi.waitFor(() => expect(fixture.updates().some(event => event.artifactDigestHex === latest)).toBe(true),
          { timeout: 3000 });
        expect(fixture.updates().map(event => [event.artifactDigestHex, event.milestoneIndex])).toEqual([[latest, 1]]);
        expect(fixture.ready).toEqual([latest]);
        expect(fixture.failures()).toEqual([]);
        expect(fixture.lastGood.value).toBe(latest);
        expect(fixture.timeline.find(frame => frame.candidateReadyAtMs !== null)?.candidateArtifactDigestHex).toBe(latest);
        expect(replay.mock.calls.map(([call]) => call.artifact.artifactDigestHex)).toEqual([stale, latest]);
        expect(boot).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
        await fixture.close();
      }
    },
  );

  it.each(["abort", "project", "turn", "workerEpoch", "casVersion"] as const)(
    "drops an in-flight replay after a change to %s", async change => {
      const executor = makePassingPlaytestExecutor();
      const run = executor.run;
      const gate = deferred();
      const replay = vi.spyOn(executor, "run").mockImplementationOnce(async params => {
        const result = await run(params);
        await gate.promise;
        return result;
      });
      const fixture = await watchPreview("three-3d", executor);
      try {
        await fixture.write(1);
        await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
        if (change === "abort") fixture.abort.abort();
        else if (change === "project") fixture.active.project = null;
        else if (change === "turn") fixture.active.turn.turnToken = "replacement";
        else fixture.active.sync[change]++;
        gate.resolve();
        await vi.waitFor(() => expect(existsSync(fixture.dirs[0]!)).toBe(false));
        expect(fixture.ready).toEqual([]);
        expect(fixture.updates()).toEqual([]);
        expect(fixture.failures()).toEqual([]);
        expect(fixture.lastGood.value).toBeNull();
        expect(fixture.watcher.getFirstPlayableTimeline().candidateReadyAtMs).toBeNull();
      } finally {
        gate.resolve();
        await fixture.close();
      }
    },
  );

  it.each(["new write", "silent failure", "formal verification"])(
    "discards a deferred boot on %s and drains the queued edit once", async scenario => {
      const executor = makePassingPlaytestExecutor();
      const sample = executor.probeBoot;
      const gate = deferred();
      const boot = vi.spyOn(executor, "probeBoot").mockImplementationOnce(async params => {
        const observation = await sample(params);
        await gate.promise;
        return { ...observation, contextLost: scenario === "silent failure" };
      });
      const fixture = await watchPreview("phaser-2d", executor);
      try {
        await fixture.write(1);
        await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
        const { evidenceOutputDir, signal, artifact } = boot.mock.calls[0]![0];
        await vi.waitFor(() => expect(existsSync(path.join(evidenceOutputDir, "frame.png"))).toBe(true));
        const release = scenario === "formal verification" ? fixture.watcher.prioritizeVerification() : undefined;
        const latest = await fixture.write(2, scenario !== "silent failure");
        expect(signal?.aborted).toBe(Boolean(release));
        expect(existsSync(artifact.outDir)).toBe(true);
        gate.resolve();
        if (release) {
          await vi.waitFor(() => expect(existsSync(fixture.dirs[0]!)).toBe(false));
          expect(boot).toHaveBeenCalledOnce();
          expect(fixture.updates()).toEqual([]);
          release();
        }
        await vi.waitFor(() => expect(fixture.updates()).toHaveLength(1), { timeout: 3000 });
        expect(boot).toHaveBeenCalledTimes(2);
        expect(fixture.updates()[0]).toMatchObject({ artifactDigestHex: latest, milestoneIndex: 1 });
        expect(fixture.watcher.getFirstPlayableTimeline().candidateArtifactDigestHex).toBe(latest);
        expect(fixture.failures()).toEqual([]);
        expect(fixture.ready).toEqual([]);
      } finally {
        gate.resolve();
        await fixture.close();
      }
    },
  );

  it("checks the generation again after evidence cleanup and the final source read", async () => {
    const executor = makePassingPlaytestExecutor();
    const boot = vi.spyOn(executor, "probeBoot");
    const fixture = await watchPreview("phaser-2d", executor);
    const digest = fixture.store.computeSourceDigest.bind(fixture.store);
    let cleaned = false;
    let latest: string | undefined;
    vi.spyOn(fixture.store, "computeSourceDigest").mockImplementation(async (dir, signal) => {
      const observed = await digest(dir, signal);
      if (dir === fixture.workspaceDir && boot.mock.calls.length === 1 && !latest) {
        cleaned = !existsSync(boot.mock.calls[0]![0].evidenceOutputDir);
        latest = await fixture.write(2);
      }
      return observed;
    });
    try {
      await fixture.write(1);
      await fixture.idle();
      expect(cleaned).toBe(true);
      expect(boot).toHaveBeenCalledTimes(2);
      expect(fixture.updates().map(event => event.artifactDigestHex)).toEqual([latest]);
      expect(fixture.watcher.getFirstPlayableTimeline().candidateArtifactDigestHex).toBe(latest);
    } finally {
      await fixture.close();
    }
  });

  it("rejects misbound or broken boots once per source digest and keeps the last working preview", async () => {
    const executor = makePassingPlaytestExecutor();
    const sample = executor.probeBoot;
    const boot = vi.spyOn(executor, "probeBoot");
    const fixture = await watchPreview("phaser-2d", executor);
    try {
      const good = await fixture.write(1);
      await fixture.idle();
      expect(fixture.lastGood.value).toBe(good);
      const { profile, seed, startSceneId } = boot.mock.calls[0]![0];
      expect(profile.viewports).toEqual([DESKTOP_VIEWPORT_PRESET]);
      expect(profile.bootTimeoutMs).toBeLessThan(previewPolicy("phaser-2d").profile.bootTimeoutMs);
      expect(seed).toBe(0);
      expect(startSceneId).toBe("main");
      const faults = [
        { artifactDigestHex: "0".repeat(64) }, { seed: 1 }, { startSceneId: "other" }, { testSuiteVersion: "old" },
        { rendered: false }, { contextLost: true }, { missingAssets: ["game.js"] }, { hookDetected: false },
        { navigationSucceeded: false, pageErrors: ["uncaught error", "Game did not become ready within the 2500 ms boot budget"] },
      ];
      for (const [index, fault] of faults.entries()) {
        boot.mockImplementationOnce(async params => ({ ...await sample(params), ...fault }));
        await fixture.write(index + 2);
        await fixture.idle();
        expect(fixture.failures().at(-1)).toMatchObject({ keepingLastGood: true });
        await fixture.write(index + 2);
        await fixture.idle();
        expect(boot).toHaveBeenCalledTimes(index + 2);
        expect(fixture.dirs).toHaveLength(index + 2);
        expect(fixture.lastGood.value).toBe(good);
      }
      expect(fixture.updates()).toHaveLength(1);
      expect(fixture.failures()).toHaveLength(faults.length);
    } finally {
      await fixture.close();
    }
  });

  it.each(["readiness", "navigation", "repeated"])("retries a timeout only once after stability (%s)", async kind => {
    const recover = kind !== "repeated";
    const executor = makePassingPlaytestExecutor();
    const sample = executor.probeBoot;
    const boot = vi.spyOn(executor, "probeBoot").mockImplementationOnce(async params => ({
      ...await sample(params), navigationSucceeded: false,
      hookDetected: kind !== "navigation",
      pageErrors: [kind === "navigation" ? "[desktop] Navigation failed: Navigation timeout after 2500ms" :
        "[desktop] Error: Game did not become ready within the 2500 ms boot budget"],
    }));
    if (!recover) boot.mockRejectedValueOnce(Object.assign(new Error("Timed out"), { name: "TimeoutError" }));
    const fixture = await watchPreview("phaser-2d", executor);
    try {
      const latest = await fixture.write(1);
      await fixture.idle();
      await fixture.write(1);
      await fixture.idle();
      expect(boot).toHaveBeenCalledTimes(2);
      expect(fixture.failures()).toHaveLength(recover ? 1 : 2);
      expect(fixture.lastGood.value).toBe(recover ? latest : null);
      expect(fixture.updates()).toHaveLength(recover ? 1 : 0);
    } finally {
      await fixture.close();
    }
  });

  it("preserves a replayed preview when the executor supports only manual playtests", async () => {
    const { run, suiteVersion } = makePassingPlaytestExecutor();
    const executor = { run: vi.fn(run), suiteVersion };
    const fixture = await watchPreview("three-3d", executor);
    try {
      const first = await fixture.write(1);
      await fixture.idle();
      await fixture.write(2);
      await fixture.idle();
      expect(fixture.failures()).toMatchObject([{ keepingLastGood: true }]);
      expect(executor.run).toHaveBeenCalledOnce();
      expect(fixture.lastGood.value).toBe(first);
      expect(fixture.ready).toEqual([first]);
      expect(fixture.updates()).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
});

describe("classifyLiveGrowthChange", () => {
  it("classifies milestones without presenting compiled files as verified gameplay", () => {
    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 1,
        changedFiles: ["assets/models/hero.glb", "src/main.ts"],
      }),
    ).toEqual({
      stageKind: "graybox",
      badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
      milestoneLabel: "亮屏骨架",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 2,
        changedFiles: ["assets/models/hero.glb", "assets/sprites/ui.png"],
      }),
    ).toEqual({
      stageKind: "model3d",
      badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
      milestoneLabel: "3D 模型",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 1,
        changedFiles: ["assets/sprites/hero.png"],
      }),
    ).toEqual({
      stageKind: "model3d",
      badgeLabel: "✨ 新贴图已生成 · 可查看",
      milestoneLabel: "美术素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["src/vfx/arc-slash.vfx.json"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 新特效已生成 · 可查看",
      milestoneLabel: "特效配方",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["assets/audio/boss_bgm.mp3"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "音频素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["assets/audio/jump_sfx.wav"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "音频素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 2,
        changedFiles: ["src/main.ts"],
      }),
    ).toEqual({
      stageKind: "gameplay",
      badgeLabel: "✨ 新画面可查看 · 核心玩法",
      milestoneLabel: "核心玩法",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 1,
        changedFiles: ["src/main.ts"],
      }),
    ).toEqual({
      stageKind: "update",
      badgeLabel: "✨ 新画面可查看 · 增量更新",
      milestoneLabel: "增量更新",
    });
  });
});

describe("LiveGrowthWatcher & StudioHost integration", () => {
  it("rejects a mixed-generation explicit play session snapshot before the engine sees it", async () => {
    const workspaceDir = await makeTempDir("pm-lg-changed-workspace-");
    const staging = await makeTempDir("pm-lg-changed-candidate-");
    const source = path.join(workspaceDir, "game.js");
    await writeFile(source, "export const value = 1;");
    const store = new LocalCasStore(path.join(staging, "cas"));
    const fingerprint = store.computeSourceDigest.bind(store);
    let sourceReads = 0;
    vi.spyOn(store, "computeSourceDigest").mockImplementation(async (dir, signal) => {
      if (dir === workspaceDir && ++sourceReads === 2) await writeFile(source, "export const value = 2;");
      return fingerprint(dir, signal);
    });
    const prepareCandidateWorkspace = vi.fn();
    const result = await buildCandidateInspectionOp({
      store,
      engine: { prepareCandidateWorkspace } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"]["engine"],
    }, workspaceDir, staging);
    expect(result).toEqual({ errors: ["Workspace changed while preparing the preview snapshot"] });
    expect(prepareCandidateWorkspace).not.toHaveBeenCalled();
    expect(existsSync(path.join(staging, "work"))).toBe(false);
  });

  it("bounds immutable media and drains readers after the turn is fenced", async () => {
    const store = new LiveGrowthMedia("media-attempt");
    const bytes = Buffer.from("first media");
    const first = store.retain("first.wav", bytes, sha256Hex(bytes))!;
    const lease = store.acquire("first.wav", first)!;
    for (let i = 0; i < 13; i++) store.retain(`${i}.wav`, bytes, sha256Hex(bytes));
    expect(store.acquire("0.wav", first)).toBeNull();
    expect(store.acquire("first.wav", { ...first, attemptId: "other" })).toBeNull();
    expect(lease.bytes).toEqual(bytes);
    let drained = false;
    const closed = store.close().then(() => { drained = true; });
    expect(lease.isActive()).toBe(false);
    expect(store.acquire("first.wav", first)).toBeNull();
    await Promise.resolve();
    expect(drained).toBe(false);
    lease.release();
    await closed;
    expect(drained).toBe(true);
  });

  it("probes valid edits, preserves last-known-good across broken multi-file edits, emits all bubble types, and supports turnToken media reads", async () => {
    const projectDir = await makeTempDir("pm-lg-create-");
    const turnToken = "live-growth-turn-1";
    const events: SequencedStudioEvent[] = [];
    const liveEvents = (): LiveGrowthEvent[] =>
      events
        .map((e) => e.event)
        .filter(
          (ev): ev is LiveGrowthEvent =>
            ev.type === "live_preview_building" ||
            ev.type === "live_preview_updated" ||
            ev.type === "live_growth_bubble",
        );

    let stepLatchResolve: (() => void) | null = null;
    const waitForStepRelease = (signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        stepLatchResolve = resolve;
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let currentAttemptId = "";
    let playtestFn:
      | ((opts?: { candidateWorkspaceDir?: string }) => Promise<unknown>)
      | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ playtestCandidate }) => {
        playtestFn = playtestCandidate;
        return {
          adapterKind: "mock",
          async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
            sessionWorkspaceDir = req.workspaceDir;
            emitRuntimeEvent = onEvent;
            currentAttemptId = req.attemptId;
            readyResolve();
            await waitForStepRelease(req.signal);
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Built playable game progressively.",
              inputTokens: 120,
              outputTokens: 60,
              costUsd: 0,
              provider: "mock",
              modelId: "mock-lg",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {
            stepLatchResolve?.();
          },
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Live Growth Demo",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const snap = await host.getProjectState();
    const canonicalMainBefore = await readFile(path.join(projectDir, "src", "main.ts"), "utf8");
    const liveDirectories = trackLiveDirectories(host);

    host.subscribe((ev) => events.push(ev));

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Make a sunlit adventure",
      turnToken,
    });
    await readyPromise;

    // 1. Write first valid edit -> graybox live_preview_updated
    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const origMain = await readFile(mainPath, "utf8");
    const edit1 = `${origMain}\nexport const __liveGrowthStep = "step-1-graybox";\n`;
    const writeFinished = makeToolFinishedEvent(currentAttemptId);
    if (writeFinished.type !== "tool_finished") throw new Error("Expected write fixture");
    emitRuntimeEvent?.({ ...writeFinished, type: "tool_started" });
    await writeFile(mainPath, edit1, "utf8");
    // The intermediate tree can already compile, but the multi-file write has not finished.
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(liveEvents().filter((event) => event.type === "live_preview_updated")).toHaveLength(0);
    emitRuntimeEvent?.(writeFinished);

    const updated1 = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
          ev.type === "live_preview_updated" && ev.milestoneIndex === 1,
      ),
    );
    expect(LiveGrowthEventSchema.parse(updated1)).toEqual(updated1);
    expect(updated1.stageKind).toBe("graybox");
    expect(updated1.badgeLabel).toBe("Desktop preview booted");
    expect(updated1.milestoneLabel).toBe("亮屏骨架");
    expect(updated1.muteByDefault).toBe(true);
    expect(updated1.changedFiles).toContain("src/main.ts");
    expect(updated1.buildTiming).toMatchObject({
      sourceRev: expect.stringMatching(/^[0-9a-f]{64}$/), cacheHit: false,
      materializeDurationMs: expect.any(Number), bundleDurationMs: expect.any(Number),
    });

    // Mount candidate #1 via explicit candidateId AND verify default latest works when candidateId is omitted
    const draft1 = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: updated1.candidateId,
    });
    expect(draft1.superseded).toBeUndefined();
    if (draft1.superseded) throw new Error("Expected draft1");
    expect((await fetch(`${draft1.baseUrl}/`)).status).toBe(200);

    const draftDefault = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
    });
    expect(draftDefault.superseded).toBeUndefined();
    if (draftDefault.superseded) throw new Error("Expected default draft");
    expect(draftDefault.candidateId).toBe(updated1.candidateId);

    // Canonical workspace MUST remain 100% untouched mid-turn
    expect(await readFile(path.join(projectDir, "src", "main.ts"), "utf8")).toBe(canonicalMainBefore);

    // 2. Write a broken syntax edit -> emits non-alarming editing_in_progress while keeping candidate #1 servable!
    await writeFile(mainPath, `${origMain}\nexport const broken = (((;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(currentAttemptId));

    const editingInProgress = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_building" }> =>
          ev.type === "live_preview_building" && ev.probeState === "editing_in_progress",
      ),
    );
    expect(editingInProgress.message).toBe("正在编写多文件改动...");
    expect(editingInProgress.keepingLastGood).toBe(true);

    // Previous good candidate #1 MUST still be mountable & servable!
    const stillGood = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: updated1.candidateId,
    });
    expect(stillGood.superseded).toBeUndefined();
    if (!stillGood.superseded) {
      expect((await fetch(`${stillGood.baseUrl}/`)).status).toBe(200);
    }

    // 3. Write newly generated assets into attemptWork (small PNG, oversized PNG, GLB, VFX recipe, small SFX, large BGM)
    await mkdir(path.join(sessionWorkspaceDir, "assets", "sprites"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "assets", "models"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "assets", "audio"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "src", "vfx"), { recursive: true });

    const smallPng = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).fill(200) });
    await writeFile(path.join(sessionWorkspaceDir, "assets", "sprites", "hero.png"), smallPng);

    // Oversized incompressible PNG (> 220 KB) -> bubble must omit thumbnailDataUrl
    const bigRgba = new Uint8Array(randomBytes(300 * 300 * 4));
    const bigPng = encodePngRgba({ width: 300, height: 300, rgba: bigRgba });
    expect(bigPng.byteLength).toBeGreaterThan(220 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "sprites", "backdrop.png"), bigPng);

    const glbBuf = generateProceduralGlbBuffer({ preset: "crystal", seed: 7 }).glbBuffer;
    await writeFile(path.join(sessionWorkspaceDir, "assets", "models", "hero.glb"), glbBuf);

    await writeFile(
      path.join(sessionWorkspaceDir, "src", "vfx", "arc-slash.vfx.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "arc-slash",
        name: "Arcane Slash",
        surfaceMode: "daylight",
        palette: ["#1e1b4b", "#8b5cf6", "#e0e7ff"],
        paths: [],
        layers: [
          {
            id: "l1",
            name: "ring",
            type: "mesh",
            prim: "ring",
            grad: [{ t: 0, c: "#8b5cf6" }, { t: 1, c: "#e0e7ff" }],
          },
        ],
      }),
      "utf8",
    );

    const smallSfx = synthesizeProceduralWavBuffer({ preset: "jump", durationSec: 0.25, seed: 1 });
    expect(smallSfx.wavBuffer.byteLength).toBeLessThanOrEqual(384 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "audio", "jump.wav"), smallSfx.wavBuffer);

    const largeBgm = synthesizeProceduralWavBuffer({ preset: "bgm_chiptune", durationSec: 5.5, seed: 2 });
    expect(largeBgm.wavBuffer.byteLength).toBeGreaterThan(384 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "audio", "battle_bgm.wav"), largeBgm.wavBuffer);

    // Fix src/main.ts so milestone 2 compiles cleanly
    await writeFile(mainPath, `${origMain}\nexport const __liveGrowthStep = "step-2-assets";\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(currentAttemptId));

    const bubbles = await waitForCondition(() => {
      const list = liveEvents().filter(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_growth_bubble" }> =>
          ev.type === "live_growth_bubble",
      );
      return list.length >= 6 ? list : undefined;
    });

    const byPath = new Map(bubbles.map((b) => [b.bubble.relPath, b.bubble]));
    const smallImgBubble = byPath.get("assets/sprites/hero.png");
    expect(smallImgBubble?.kind).toBe("image");
    expect(smallImgBubble?.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);

    const bigImgBubble = byPath.get("assets/sprites/backdrop.png");
    expect(bigImgBubble?.kind).toBe("image");
    expect(bigImgBubble?.thumbnailDataUrl).toBeUndefined();

    const glbBubble = byPath.get("assets/models/hero.glb");
    expect(glbBubble?.kind).toBe("model3d");
    expect(glbBubble?.model3dSummary?.triangles).toBeGreaterThan(0);
    expect(glbBubble?.model3dSummary?.meshes).toBeGreaterThan(0);
    expect(glbBubble?.model3dSummary?.bytes).toBe(glbBuf.byteLength);

    const vfxBubble = byPath.get("src/vfx/arc-slash.vfx.json");
    expect(vfxBubble?.kind).toBe("vfx");
    expect(vfxBubble?.vfxSummary?.recipeId).toBe("arc-slash");
    expect(vfxBubble?.vfxSummary?.surfaceMode).toBe("daylight");
    expect(vfxBubble?.vfxSummary?.layerCount).toBe(1);
    expect(vfxBubble?.vfxSummary?.palette).toContain("#8b5cf6");

    const sfxBubble = byPath.get("assets/audio/jump.wav");
    expect(sfxBubble?.kind).toBe("audio_sfx");
    expect(sfxBubble?.audioDataUrl).toBeUndefined();
    expect(sfxBubble?.mediaRef).toBeDefined();
    expect(sfxBubble?.durationSec).toBeGreaterThan(0);

    const bgmBubble = byPath.get("assets/audio/battle_bgm.wav");
    expect(bgmBubble?.kind).toBe("audio_music");
    expect(bgmBubble?.audioDataUrl).toBeUndefined();

    const bgmRequest = {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "assets/audio/battle_bgm.wav",
      turnToken,
      mediaRef: bgmBubble!.mediaRef!,
    };
    // Even replacement of the working file cannot change the audio the bubble announced.
    const bgmPath = path.join(sessionWorkspaceDir, bgmRequest.relPath);
    const audioTarget = path.join(projectDir, "audio-target.wav");
    await writeFile(audioTarget, smallSfx.wavBuffer);
    await rm(bgmPath);
    await symlink(audioTarget, bgmPath);
    const bgmAsset = await host.readWorkspaceMediaAsset(bgmRequest);
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, relPath: "assets/audio/jump.wav" }))
      .rejects.toThrow("这段预览已结束");
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, mediaRef: { ...bgmRequest.mediaRef, sha256Hex: "0".repeat(64) } }))
      .rejects.toThrow("这段预览已结束");
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, projectSessionId: "33333333-3333-4333-8333-333333333333" }))
      .rejects.toThrow("这段预览已结束");
    await rm(bgmPath);
    await rm(audioTarget);
    await writeFile(bgmPath, largeBgm.wavBuffer);
    expect(bgmAsset.kind).toBe("audio");
    expect(bgmAsset.dataUrl).toMatch(/^data:audio\/wav;base64,/);
    expect(bgmAsset.bytes).toBe(largeBgm.wavBuffer.byteLength);
    expect(bgmAsset.dataUrl).toBe(`data:audio/wav;base64,${largeBgm.wavBuffer.toString("base64")}`);

    const vfxAsset = await host.readWorkspaceMediaAsset({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "src/vfx/arc-slash.vfx.json",
      turnToken,
      mediaRef: vfxBubble!.mediaRef!,
    });
    expect(vfxAsset.kind).toBe("vfx");
    expect(vfxAsset.vfxSummary?.recipeId).toBe("arc-slash");
    expect(vfxAsset.vfxSummary?.palette).toContain("#8b5cf6");

    // Wrong turnToken must reject with "这段预览已结束" and NEVER fall back to canonicalWorkspaceDir
    await mkdir(path.join(projectDir, "assets", "audio"), { recursive: true });
    const canonicalFallbackWav = synthesizeProceduralWavBuffer({ preset: "coin", durationSec: 0.2, seed: 99 });
    await writeFile(path.join(projectDir, "assets", "audio", "battle_bgm.wav"), canonicalFallbackWav.wavBuffer);
    await expect(
      host.readWorkspaceMediaAsset({ ...bgmRequest, turnToken: "wrong-turn-token" }),
    ).rejects.toThrow("这段预览已结束");
    // Remove our temporary canonical test fixture before checking uncommitted isolation below
    await rm(path.join(projectDir, "assets", "audio", "battle_bgm.wav"), { force: true });

    // Path traversal must be rejected even with valid turnToken
    await expect(
      host.readWorkspaceMediaAsset({ ...bgmRequest, relPath: "../escape.png" }),
    ).rejects.toThrow("这段预览已结束");

    // Canonical workspace still has none of the uncommitted files!
    expect(existsSync(path.join(projectDir, "assets", "audio", "battle_bgm.wav"))).toBe(false);

    // 4. Invoke playtestCandidate -> emits playtest_screenshot bubble!
    await playtestFn!({ candidateWorkspaceDir: sessionWorkspaceDir });
    const shotBubble = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_growth_bubble" }> =>
          ev.type === "live_growth_bubble" && ev.bubble.kind === "playtest_screenshot",
      ),
    );
    expect(shotBubble.bubble.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);

    // Release turn and confirm commit + clean teardown of all candidates & temp dirs
    stepLatchResolve!();
    const res = await turnPromise;
    expect(res.committed).toBe(true);
    const committed = events.find(({ event }) => event.type === "turn_committed");
    expect(committed).toMatchObject({ turnToken, attemptId: currentAttemptId, projectSessionId: created.projectSessionId });
    expect(events.some((e) => e.seq > committed!.seq && e.event.type.startsWith("live_"))).toBe(false);

    // Expired turnToken MUST fail with "这段预览已结束" and NEVER fall back to committed canonicalWorkspaceDir
    expect(existsSync(path.join(projectDir, "assets", "audio", "battle_bgm.wav"))).toBe(true);
    await expect(
      host.readWorkspaceMediaAsset(bgmRequest),
    ).rejects.toThrow("这段预览已结束");

    // Without turnToken, committed canonicalWorkspaceDir asset is still readable normally
    const committedBgm = await host.readWorkspaceMediaAsset({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "assets/audio/battle_bgm.wav",
    });
    expect(committedBgm.kind).toBe("audio");
    expect(committedBgm.bytes).toBe(largeBgm.wavBuffer.byteLength);

    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: (await host.getProjectState()).pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updated1.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    expect(liveDirectories()).toEqual([]);
    await host.closeProject();
    await expect(host.readWorkspaceMediaAsset(bgmRequest)).rejects.toThrow("这段预览已结束");
    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    expect(reopened.projectSessionId).not.toBe(created.projectSessionId);
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, projectSessionId: reopened.projectSessionId }))
      .rejects.toThrow("这段预览已结束");
  }, 45_000);

  it("retains a bounded ring buffer of 6 candidates for expectedRevision > 0 edit turns and evicts oldest cleanly", async () => {
    const projectDir = await makeTempDir("pm-lg-ring-");
    const turnToken = "live-growth-ring-turn";
    const updatedEvents: Array<Extract<LiveGrowthEvent, { type: "live_preview_updated" }>> = [];

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitTurn;
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Ring buffer milestones done.",
            inputTokens: 80,
            outputTokens: 30,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-lg",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Ring Buffer Demo",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    expect(snap.pointers.previewRev).toBe(1);

    const liveDirectories = trackLiveDirectories(host);
    host.subscribe(({ event }) => {
      if (event.type === "live_preview_updated") updatedEvents.push(event);
    });

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 1,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Iterate 7 times",
      turnToken,
    });
    await readyPromise;

    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const baseMain = await readFile(mainPath, "utf8");

    const totalEdits = MAX_IN_TURN_CANDIDATES + 1;
    for (let i = 1; i <= totalEdits; i++) {
      await writeFile(mainPath, `${baseMain}\nexport const __ringStep = ${i};\n`, "utf8");
      emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
      await waitForCondition(
        () => updatedEvents.find((ev) => ev.milestoneIndex === i),
        15_000,
        `milestone ${i}`,
      );
    }

    expect(updatedEvents).toHaveLength(totalEdits);
    expect(updatedEvents[0]!.stageKind).toBe("update");
    expect(updatedEvents[1]!.stageKind).toBe("gameplay");

    // Candidate #1 was evicted when candidate #7 arrived
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updatedEvents[0]!.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    // Earlier retained candidate (#2) and latest candidate (#7) are both servable during expectedRevision > 0!
    for (const retained of [updatedEvents[1]!, updatedEvents[totalEdits - 1]!]) {
      const preview = await host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: retained.candidateId,
      });
      expect(preview.superseded).toBeUndefined();
      if (preview.superseded) throw new Error("Expected retained candidate preview");
      expect(preview.baseRevision).toBe(1);
      expect(preview.candidateId).toBe(retained.candidateId);
      expect((await fetch(`${preview.baseUrl}/`)).status).toBe(200);
    }

    releaseTurn();
    const res = await turnPromise;
    expect(res.committed).toBe(true);

    expect(liveDirectories()).toEqual([]);
  }, 60_000);

  it("skips debounced background compile probes for godot-4 while still emitting asset bubbles", async () => {
    const workDir = await makeTempDir("pm-lg-godot-");
    await mkdir(path.join(workDir, "assets", "sprites"), { recursive: true });
    await writeFile(path.join(workDir, "project.godot"), "[application]\n", "utf8");

    const emitted: Array<SequencedStudioEvent["event"]> = [];
    const fakeHost = {
      compilationCache: {
        validateAndBuildWithReceipt: () => {
          throw new Error("godot-4 must never trigger background auto-probe compilation");
        },
      },
      emit: (event: SequencedStudioEvent["event"]) => {
        emitted.push(event);
        return {
          seq: emitted.length,
          projectId: "proj-godot",
          projectSessionId: "sess-godot",
          timestamp: new Date().toISOString(),
          event,
        };
      },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["host"];

    const fakeCtx = {
      project: { projectId: "proj-godot", engineId: "godot-4" },
      engine: { id: "godot-4" },
      ledger: { getProjectPolicy: () => null },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"];

    const watcher = new LiveGrowthWatcher({
      host: fakeHost,
      ctx: fakeCtx,
      workspaceDir: workDir,
      attemptId: "att-godot",
      expectedRevision: 0,
      turnToken: "tok-godot",
      debounceMs: 25,
    });

    await watcher.start();
    try {
      const png = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(120) });
      await writeFile(path.join(workDir, "assets", "sprites", "icon.png"), png);
      await writeFile(path.join(workDir, "main.gd"), "extends Node\n", "utf8");
      watcher.handleRuntimeEvent(makeToolFinishedEvent("att-godot"));

      await waitForCondition(
        () => emitted.find((e) => e.type === "live_growth_bubble"),
        5_000,
        "godot asset bubble",
      );
      await new Promise((r) => setTimeout(r, 120));

      expect(emitted.some((e) => e.type === "live_preview_building")).toBe(false);
      expect(emitted.some((e) => e.type === "live_preview_updated")).toBe(false);
      expect(emitted.some((e) => e.type === "live_growth_bubble")).toBe(true);
    } finally {
      await watcher.stop();
    }
  });

  it("pins mounted candidate in the 6-slot ring buffer so overflow evicts oldest unpinned and preserves pinned tmpDir until unpinned", async () => {
    const projectDir = await makeTempDir("pm-lg-pinned-");
    const turnToken = "live-growth-pinned-turn";
    const updatedEvents: Array<Extract<LiveGrowthEvent, { type: "live_preview_updated" }>> = [];

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitTurn;
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Pinned candidate test complete.",
            inputTokens: 80,
            outputTokens: 30,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-lg",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Pinned Ring Buffer Demo",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    const liveDirectories = trackLiveDirectories(host);
    host.subscribe(({ event }) => {
      if (event.type === "live_preview_updated") updatedEvents.push(event);
    });

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 1,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Iterate while candidate #1 stays mounted",
      turnToken,
    });
    await readyPromise;

    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const baseMain = await readFile(mainPath, "utf8");

    // Produce milestone #1 and mount it (pinning its candidate & tmpDir!)
    await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = 1;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
    const first = await waitForCondition(
      () => updatedEvents.find((ev) => ev.milestoneIndex === 1),
      15_000,
      "milestone 1",
    );

    const dirsAfter1 = liveDirectories();
    expect(dirsAfter1).toHaveLength(1);
    const pinnedDirPath = dirsAfter1[0]!;
    expect(existsSync(pinnedDirPath)).toBe(true);

    const mounted1 = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 1,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: first.candidateId,
    });
    expect(mounted1.superseded).toBeUndefined();
    if (mounted1.superseded) throw new Error("Expected mounted1");

    // Produce milestones #2..#7 (overflowing 6-slot buffer while #1 is pinned!)
    for (let i = 2; i <= MAX_IN_TURN_CANDIDATES + 1; i++) {
      await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = ${i};\n`, "utf8");
      emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
      await waitForCondition(
        () => updatedEvents.find((ev) => ev.milestoneIndex === i),
        15_000,
        `milestone ${i}`,
      );
    }

    // Pinned candidate #1 MUST still have its tmpDir intact & servable, while oldest UNPINNED #2 was evicted!
    expect(existsSync(pinnedDirPath)).toBe(true);
    expect((await fetch(`${mounted1.baseUrl}/`)).status).toBe(200);
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updatedEvents[1]!.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    // Switch to milestone #7 to unpin candidate #1, then trigger milestone #8 so #1 is now oldest unpinned and evicted!
    const latestBefore8 = updatedEvents[MAX_IN_TURN_CANDIDATES]!;
    const pendingRequest = {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 1,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: latestBefore8.candidateId,
      deferActivation: true,
    };
    const rejected = await host.startDraftPreview(pendingRequest);
    const settleScope = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    expect(rejected.superseded).toBeUndefined();
    expect((await fetch(mounted1.baseUrl)).status).toBe(200);
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: rejected.draftGeneration, accept: false })).toBe(false);
    if (rejected.superseded) throw new Error("Expected staged candidate");
    await expect(fetch(rejected.baseUrl)).rejects.toThrow();
    expect((await fetch(mounted1.baseUrl)).status).toBe(200);

    const mounted7 = await host.startDraftPreview(pendingRequest);
    expect(mounted7.superseded).toBeUndefined();
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: rejected.draftGeneration, accept: true })).toBe(false);
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: mounted7.draftGeneration, accept: true })).toBe(true);
    await expect(fetch(mounted1.baseUrl)).rejects.toThrow();

    await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = 8;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
    await waitForCondition(
      () => updatedEvents.find((ev) => ev.milestoneIndex === MAX_IN_TURN_CANDIDATES + 2),
      15_000,
      "milestone 8",
    );

    // Once unpinned and evicted, candidate #1 is unavailable and its tmpDir is cleaned up!
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: first.candidateId,
      }),
    ).rejects.toThrow(/不可用/);
    await waitForCondition(() => (!existsSync(pinnedDirPath) ? true : undefined), 5_000, "pinned tmpDir cleanup");

    releaseTurn();
    const res = await turnPromise;
    expect(res.committed).toBe(true);

    expect(liveDirectories()).toEqual([]);
    if (mounted7.superseded) throw new Error("Expected confirmed candidate");
    expect((await fetch(mounted7.baseUrl)).status).toBe(200);
    await host.closeProject();
    await expect(fetch(mounted7.baseUrl)).rejects.toThrow();
  }, 60_000);

  it("fences LiveGrowthWatcher immediately on fence() or project/turn context change", async () => {
    const workDir = await makeTempDir("pm-lg-fence-");
    const emitted: Array<SequencedStudioEvent["event"]> = [];
    let activeProjectRef: unknown;
    let activeTurnRef: {
      state: { phase: string; sqlCommitted: boolean; attemptId: string };
      turnToken: string;
      abortController: AbortController;
    } | null = {
      state: { phase: "running", sqlCommitted: false, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };

    const fakeCtx = {
      project: { projectId: "proj-fence", engineId: "godot-4" },
      engine: { id: "godot-4" },
      ledger: { getProjectPolicy: () => null },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"];
    activeProjectRef = fakeCtx;

    const fakeHost = {
      closingProjects: new WeakSet(),
      getActiveProject: () => activeProjectRef,
      getActiveTurnCtx: () => activeTurnRef,
      emit: (event: SequencedStudioEvent["event"]) => {
        emitted.push(event);
        return {
          seq: emitted.length,
          projectId: "proj-fence",
          projectSessionId: "sess-fence",
          timestamp: new Date().toISOString(),
          event,
        };
      },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["host"];

    const watcher = new LiveGrowthWatcher({
      host: fakeHost,
      ctx: fakeCtx,
      workspaceDir: workDir,
      attemptId: "att-fence",
      expectedRevision: 0,
      turnToken: "tok-fence",
      debounceMs: 20,
    });
    await watcher.start();

    const pngUrl = `data:image/png;base64,${encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(255) }).toString("base64")}`;

    // Context mismatch (e.g., sqlCommitted or turnToken changed) MUST block emission
    activeTurnRef = {
      state: { phase: "syncing", sqlCommitted: true, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl],
      passed: true,
    });
    expect(emitted).toHaveLength(0);

    // Restore active context -> emits cleanly
    activeTurnRef = {
      state: { phase: "running", sqlCommitted: false, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl],
      passed: true,
    });
    expect(emitted).toHaveLength(1);

    // Calling fence() immediately blocks all subsequent emissions
    watcher.fence();
    const pngUrl2 = `data:image/png;base64,${encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(100) }).toString("base64")}`;
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl2],
      passed: true,
    });
    expect(emitted).toHaveLength(1);
    await watcher.stop();
  });

  it("classifies ACP/Pi/Codex/Claude/unified/legacy tools, extracts dirty paths safely, and detects semantic src/main.ts changes", async () => {
    // Coordinated code writes across adapters
    for (const tool of [
      "write",
      "edit",
      "Write",
      "Edit",
      "MultiEdit",
      "write_file",
      "edit_file",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
      "fileChange",
      "apply_patch",
    ]) {
      expect(classifyLiveGrowthTool(tool, "src/main.ts"), tool).toBe("code_write");
    }

    // Async remote media calls must not block coordinated first-entry code builds
    expect(classifyLiveGrowthTool("pressmake_asset", "generate_3d_model · art-source/player-car.glb")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_asset", "generate_image · assets/bg.png")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_asset", "resume_media · art-source/player-car.glb")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_audio", "sfx · assets/audio/boost.mp3")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_audio", "music · assets/audio/bgm.mp3")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_generate_3d_model")).toBe("async_media");
    expect(classifyLiveGrowthTool("pressmake_resume_media_operation")).toBe("async_media");

    expect(classifyLiveGrowthTool("pressmake_tuning")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_update_tuning_config")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_asset", "art-source/player-car.glb")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_asset", "create_vfx_recipe · src/vfx/sparks.vfx.json")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_asset", "fetch_pbr_material · Asphalt033")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_asset", "inflate_image_to_3d · assets/models/neon-sign.glb")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("godot_export_web")).toBe("local_asset_write");
    expect(classifyLiveGrowthTool("pressmake_godot", "export_web")).toBe("local_asset_write");

    // Read-only asset inspections do not disrupt probes
    expect(classifyLiveGrowthTool("pressmake_asset", "library_search · car")).toBe("other");
    expect(classifyLiveGrowthTool("pressmake_asset", "search_pbr_materials · asphalt")).toBe("other");
    expect(classifyLiveGrowthTool("pressmake_asset", "inspect_glb · assets/models/car.glb")).toBe("other");

    // Shell events require a quiet snapshot
    for (const tool of ["bash", "shell", "exec_command", "commandExecution"]) {
      expect(classifyLiveGrowthTool(tool), tool).toBe("uncoordinated");
    }

    // Dirty path normalization
    const ws = path.join(os.tmpdir(), "pm-dirty-ws");
    expect(extractDirtyRelativePath("src/main.ts", ws)).toBe("src/main.ts");
    expect(extractDirtyRelativePath("./src\\main.ts", ws)).toBe("src/main.ts");
    expect(extractDirtyRelativePath(`write_file · ${path.join(ws, "src", "main.ts")}`, ws)).toBe("src/main.ts");
    expect(extractDirtyRelativePath("../escape.ts", ws)).toBeNull();
    expect(extractDirtyRelativePath("/etc/passwd", ws)).toBeNull();
    expect(extractDirtyRelativePath("C:/Apex Project/src/main.ts", "c:/Apex Project")).toBe("src/main.ts");
    expect(extractDirtyRelativePath("D:/Apex Project/src/main.ts", "c:/Apex Project")).toBeNull();
    expect(extractDirtyRelativePath("C:/Apex Project/src/main.ts", "/tmp/Apex Project")).toBeNull();

    // Semantic digest ignores comments & formatting while preserving string literals and real code diffs
    const base = 'const url = "https://example.com/a//b";\nexport const speed = 10;\n';
    const commentAndSpaces = '  // header comment\n  const   url = "https://example.com/a//b"; /* inline */\n\texport const speed = 10;\n';
    const semanticEdit = 'const url = "https://example.com/a//b";\nexport const speed = 12;\n';
    const [original, formatted, changed, returned, asi, regexp] = await Promise.all([
      base,
      commentAndSpaces,
      semanticEdit,
      "function f() { return 3; }",
      "function f() { return /*\n*/ 3; }",
      "export const r = /https?:\\/\\//; // regex",
    ].map(computeEntrySemanticDigest));
    expect(original).toBe(formatted);
    expect(original).not.toBe(changed);
    expect(returned).not.toBe(asi);
    expect(regexp).toBe(await computeEntrySemanticDigest("export const r=/https?:\\/\\//;"));

    expect(computeWallClockPercentiles([120, 40, 200, 80, 160])).toEqual({
      count: 5,
      p50Ms: 120,
      p95Ms: 200,
      maxMs: 200,
    });
  });

  it.each([false, true])("prioritizes first src/main.ts semantic build during slow media (superseded replay %s)", async supersede => {
    const projectDir = await makeTempDir("pm-lg-first-entry-");
    const turnToken = "live-growth-first-entry-turn";
    const events: SequencedStudioEvent[] = [];
    const liveEvents = (): LiveGrowthEvent[] =>
      events
        .map((e) => e.event)
        .filter(
          (ev): ev is LiveGrowthEvent =>
            ev.type === "live_preview_building" ||
            ev.type === "live_preview_updated" ||
            ev.type === "live_growth_bubble",
        );

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const playtest = makePassingPlaytestExecutor();
    const run = playtest.run;
    const replay = vi.spyOn(playtest, "run");
    const boot = vi.spyOn(playtest, "probeBoot");
    const firstReplayCount = supersede ? 2 : 1;
    const gate = deferred();
    const host = new StudioHost({
      playtest,
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          req.signal?.addEventListener("abort", () => { gate.resolve(); releaseTurn(); }, { once: true });
          readyResolve();
          await waitTurn;
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "First playable landed.",
            inputTokens: 100,
            outputTokens: 50,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-lg",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const submittedAtMs = Date.now() - 1_250;
    const created = await host.createProject({
      targetDir: projectDir,
      name: "F1 First Playable",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    registerPrepareOriginalClockSample(created.project.projectId, {
      submittedAtMs,
      startedAtMs: submittedAtMs + 50,
      finishedAtMs: submittedAtMs + 1_150,
      durationMs: 1_100,
    });

    const snap = await host.getProjectState();
    host.subscribe((ev) => events.push(ev));

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Make a 3D F1 racing game",
      maxAiRepairRounds: 0,
      turnToken,
    });
    await readyPromise;

    // 1. Kick off a long-running async 3D media tool call that stays pending (>120s simulation)
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "slow-3d-media-1",
      toolName: "pressmake_asset",
      target: "generate_3d_model · art-source/player-car.glb",
      timestamp: new Date().toISOString(),
    });

    // 2. Writing ONLY off-screen helper modules before touching src/main.ts must NOT emit blank placeholder preview!
    await writeFile(path.join(sessionWorkspaceDir, "src", "track-data.ts"), "export const LAP_LENGTH = 800;\n", "utf8");
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "write-offscreen-1",
      toolName: "edit",
      target: "src/track-data.ts",
      timestamp: new Date().toISOString(),
    });
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "write-offscreen-1",
      toolName: "edit",
      ok: true,
      durationMs: 8,
      timestamp: new Date().toISOString(),
    });

    // 3. Comment-only edit to src/main.ts must also NOT trigger a premature compile on untouched blank skeleton!
    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const origMain = await readFile(mainPath, "utf8");
    await writeFile(mainPath, `// planning comment only\n${origMain}`, "utf8");
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "write-comment-only",
      toolName: "edit_file",
      target: "src/main.ts",
      timestamp: new Date().toISOString(),
    });
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "write-comment-only",
      toolName: "edit_file",
      ok: true,
      durationMs: 5,
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 650));
    expect(liveEvents().filter((e) => e.type === "live_preview_updated")).toHaveLength(0);

    if (supersede) {
      replay.mockImplementationOnce(async params => {
        const result = await run(params);
        await gate.promise;
        return result;
      });
      await writeFile(mainPath, origMain + '\ndocument.title = "Stale draft";');
      emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
      await waitForCondition(() => replay.mock.calls[0], 15_000, "pending desktop replay");
    }

    // 4. Write a real asset alongside the first semantic src/main.ts edit while slow 3D media is STILL in flight
    await mkdir(path.join(sessionWorkspaceDir, "assets", "sprites"), { recursive: true });
    const png = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(180) });
    await writeFile(path.join(sessionWorkspaceDir, "assets", "sprites", "hud.png"), png);
    await writeFile(mainPath, `${origMain}\nexport const __f1VerticalSlice = "playable-v1";\n`, "utf8");
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "write-main-first",
      toolName: "write_file",
      target: "src/main.ts",
      timestamp: new Date().toISOString(),
    });
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "write-main-first",
      toolName: "write_file",
      ok: true,
      durationMs: 14,
      timestamp: new Date().toISOString(),
    });

    gate.resolve();
    const firstUpdated = await waitForCondition(
      () =>
        liveEvents().find(
          (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
            ev.type === "live_preview_updated" && ev.milestoneIndex === 1,
        ),
      15_000,
      "first-entry live_preview_updated",
    );
    expect(firstUpdated.changedFiles).toContain("src/main.ts");
    expect(firstUpdated.stageKind).toBe("gameplay");
    expect(events.filter(e => e.event.type === "candidate_preview_ready").map(e => e.event)).toEqual([{
      type: "candidate_preview_ready", candidateId: firstUpdated.candidateId,
      artifactDigestHex: firstUpdated.artifactDigestHex, verified: false,
    }]);
    expect(replay).toHaveBeenCalledTimes(firstReplayCount);
    expect(boot).not.toHaveBeenCalled();
    if (supersede) {
      const [stale] = replay.mock.calls[0]!;
      expect(firstUpdated.artifactDigestHex).not.toBe(stale.artifact.artifactDigestHex);
      expect(existsSync(stale.evidenceBaseDir!)).toBe(false);
      expect([...host["interactiveCandidates"].keys()]).toEqual([firstUpdated.candidateId]);
      expect(liveEvents().filter(event => event.type === "live_preview_updated")).toEqual([firstUpdated]);
    }
    const [input] = replay.mock.calls.at(-1)!;
    expect(input.profile.viewports.map(view => view.id)).toEqual(["desktop"]);
    expect(input.experienceReviewRequest).toBeUndefined();
    expect(input.artifact.artifactDigestHex).toBe(firstUpdated.artifactDigestHex);
    expect(existsSync(input.evidenceOutputDir)).toBe(false);
    const ev = PlaytestEvidenceSchema.parse(await replay.mock.results.at(-1)!.value);
    const accepts = (changes: Partial<typeof ev>) => hasDesktopControlEvidence(
      { ...ev, ...changes }, input.profile, firstUpdated.artifactDigestHex, playtest.suiteVersion,
      input.seed, input.startSceneId,
    );
    expect(accepts({})).toBe(true);
    expect(accepts({ uiLayoutAudit: [] })).toBe(false);
    expect(accepts({ uiLayoutAudit: ev.uiLayoutAudit!.map(a => ({
      ...a, dimensions: { ...a.dimensions, canvasCredibility: "failed" as const },
    })) })).toBe(false);
    expect(accepts({ assertions: ev.assertions.filter(a => a.id !== "real_input_moves_player") })).toBe(false);
    expect(accepts({ artifactDigestHex: "c".repeat(64) })).toBe(false);
    expect(accepts({ seed: input.seed + 1 })).toBe(false);
    expect(accepts({ pageErrors: ["runtime error"] })).toBe(false);
    expect(accepts({ testSuiteVersion: "wrong-suite" })).toBe(false);
    expect(accepts({ verificationLevel: "boot_smoke_only" })).toBe(false);
    expect(accepts({ experienceProbe: CREATOR_EXPERIENCE_PROBE_EXAMPLE })).toBe(false);

    // Mount the first-playable draft preview while slow 3D media is STILL in flight
    const draft1 = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: firstUpdated.candidateId,
    });
    expect(draft1.superseded).toBeUndefined();
    if (draft1.superseded) throw new Error("Expected first playable draft preview");
    expect((await fetch(`${draft1.baseUrl}/`)).status).toBe(200);

    // Verify the build event fired BEFORE the asset bubble (compile prioritized over asset scan)
    const firstUpdatedIdx = events.findIndex((e) => e.event.type === "live_preview_updated");
    await waitForCondition(
      () => liveEvents().find((ev) => ev.type === "live_growth_bubble"),
      5_000,
      "post-build asset bubble",
    );
    const firstBubbleIdx = events.findIndex((e) => e.event.type === "live_growth_bubble");
    expect(firstUpdatedIdx).toBeGreaterThanOrEqual(0);
    expect(firstBubbleIdx).toBeGreaterThan(firstUpdatedIdx);

    // Verify dual-clock timeline recorded both prepare-original and agent-accepted clocks independently
    const timeline = getFirstPlayableTimelineByTurnToken(turnToken);
    expect(timeline).toBeDefined();
    expect(timeline!.prepareOriginalClock).toMatchObject({
      submittedAtMs,
      durationMs: 1_100,
    });
    expect(timeline!.prepareOriginalClock!.totalSinceSubmitToCandidateReadyMs).toBeGreaterThanOrEqual(1_100);
    expect(timeline!.usedFirstEntryFastPath).toBe(true);
    expect(timeline!.firstCoordinatedEntryWriteOffsetMs).not.toBeNull();
    expect(timeline!.firstCompileStartOffsetMs).not.toBeNull();
    expect(timeline!.firstCompileFinishOffsetMs).not.toBeNull();
    expect(timeline!.candidateReadyOffsetMs).not.toBeNull();
    expect(timeline!.candidateReadyOffsetMs!).toBeLessThan(60_000);
    expect(timeline!.firstCompileOk).toBe(true);
    expect(timeline!.firstPlayableSloMet).toBe(true);
    expect(timeline!.missStage).toBe("none");
    expect(timeline!.totalCompilesStarted).toBe(firstReplayCount);
    expect(timeline!.candidateArtifactDigestHex).toBe(firstUpdated.artifactDigestHex);
    expect(timeline!.candidateId).toBe(firstUpdated.candidateId);

    // 5. After first preview, rapid multi-module burst MUST coalesce via restored debounce (no parallel compile storm!)
    for (let i = 1; i <= 4; i++) {
      const modRel = `src/mod-${i}.ts`;
      await writeFile(path.join(sessionWorkspaceDir, modRel), `export const m${i} = ${i};\n`, "utf8");
      emitRuntimeEvent?.({
        type: "tool_started",
        attemptId,
        callId: `burst-${i}`,
        toolName: "write_file",
        target: modRel,
        timestamp: new Date().toISOString(),
      });
      emitRuntimeEvent?.({
        type: "tool_finished",
        attemptId,
        callId: `burst-${i}`,
        toolName: "write_file",
        ok: true,
        durationMs: 4,
        timestamp: new Date().toISOString(),
      });
    }
    await writeFile(
      mainPath,
      `import { m4 } from "./mod-4";\n${origMain}\nexport const __f1VerticalSlice = "playable-v2-" + m4;\n`,
      "utf8",
    );
    emitRuntimeEvent?.({
      type: "tool_started",
      attemptId,
      callId: "burst-main",
      toolName: "edit_file",
      target: "src/main.ts",
      timestamp: new Date().toISOString(),
    });
    emitRuntimeEvent?.({
      type: "tool_finished",
      attemptId,
      callId: "burst-main",
      toolName: "edit_file",
      ok: true,
      durationMs: 5,
      timestamp: new Date().toISOString(),
    });

    await waitForCondition(
      () =>
        liveEvents().find(
          (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
            ev.type === "live_preview_updated" && ev.milestoneIndex === 2,
        ),
      15_000,
      "debounced milestone 2",
    );
    const afterBurst = getFirstPlayableTimelineByTurnToken(turnToken)!;
    expect(afterBurst.totalCompilesStarted).toBe(firstReplayCount + 1);
    expect(replay).toHaveBeenCalledTimes(firstReplayCount);
    expect(boot).toHaveBeenCalledOnce();
    expect(events.filter(e => e.event.type === "candidate_preview_ready")).toHaveLength(1);

    // Write valid experienceProbe from Lane E schema examples before turn settles
    const constraintsPath = path.join(sessionWorkspaceDir, "design-constraints.json");
    const constraints = JSON.parse(await readFile(constraintsPath, "utf8")) as Record<string, unknown>;
    await writeFile(
      constraintsPath,
      JSON.stringify({ ...constraints, experienceProbe: CREATOR_EXPERIENCE_PROBE_EXAMPLE }, null, 2),
      "utf8",
    );

    // Under visual-review-v2, a technically verified blank original commits as a playable_draft
    // and advances its persisted CreationJob receipt into visual_review (pending formal visual review, NOT deliverable).
    releaseTurn();
    const res = await turnPromise;
    expect(res.committed).toBe(true);
    await host.awaitCreationReview();
    const jobReceipt = JSON.parse(
      await readFile(path.join(projectDir, ".pressmake", "creation-job.json"), "utf8"),
    ) as { stage: string; playabilityVerified: boolean; visualReviewStatus: string; deliverableRevision?: number };
    expect(jobReceipt.stage).toBe("stopped_with_gaps");
    expect(jobReceipt.playabilityVerified).toBe(true);
    expect(jobReceipt.visualReviewStatus).toBe("pending_visual_review");
    expect(jobReceipt.deliverableRevision).toBeUndefined();
  }, 45_000);

  it("supports notifyCoordinatedWrite fallback, prioritizes formal verification, rechecks shell changes, and prevents late frames after cancel", async () => {
    const workDir = await makeTempDir("pm-lg-coord-cancel-");
    await mkdir(path.join(workDir, "src"), { recursive: true });
    await writeFile(path.join(workDir, "src", "main.ts"), "export const v = 0;\n", "utf8");

    const store = new LocalCasStore(path.join(workDir, ".cas-test"));
    let resolveCompile!: () => void;
    let compileCount = 0;
    const emitted: Array<SequencedStudioEvent["event"]> = [];
    const timelines: FirstPlayableTimelineSnapshot[] = [];

    const fakeCtx = {
      project: { projectId: "proj-coord", engineId: "three-3d", skeletonId: "blank" },
      engine: { id: "three-3d" },
      store,
      ledger: { getProjectPolicy: () => previewPolicy("three-3d") },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"];

    const fakeHost = {
      playtest: makePassingPlaytestExecutor(),
      compilationCache: {
        validateAndBuildWithReceipt: async (_engine: unknown, _workCopy: string, _outDir: string) => {
          compileCount += 1;
          // Exercise a late result from a compiler that has already started.
          await new Promise<void>((resolve) => { resolveCompile = resolve; });
          return {
            validation: { ok: true, issues: [] },
            artifact: {
              artifactDigestHex: sha256Hex(`art-${compileCount}`),
              artifactDigestLabel: "a".repeat(52),
              outDir: _outDir,
              durationMs: 5,
              warnings: [],
              manifest: { schemaVersion: 1, engineId: "three-3d", entry: "index.html", servingProfile: "standard-static", files: [], totalBytes: 10 },
            },
            receipt: { sourceRev: sha256Hex(`rev-${compileCount}`) },
            cacheHit: false,
            materializeDurationMs: 1,
          };
        },
      },
      emit: (event: SequencedStudioEvent["event"]) => {
        emitted.push(event);
        return {
          seq: emitted.length,
          projectId: "proj-coord",
          projectSessionId: "sess-coord",
          timestamp: new Date().toISOString(),
          event,
        };
      },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["host"];

    const watcher = new LiveGrowthWatcher({
      host: fakeHost,
      ctx: fakeCtx,
      workspaceDir: workDir,
      attemptId: "att-coord",
      expectedRevision: 0,
      turnToken: "tok-coord",
      debounceMs: 40,
      beginCandidate: () => () => "11111111-1111-4111-8111-111111111111",
      onFirstPlayableTimelineUpdate: (snap) => timelines.push(snap),
    });

    await watcher.start();
    try {
      const beforeCompiles = compileCount;
      await writeFile(path.join(workDir, "src", "main.ts"), "export const raw = 1;\n", "utf8");
      watcher.handleRuntimeEvent({
        type: "tool_finished",
        attemptId: "att-coord",
        callId: "independent-asset",
        toolName: "pressmake_generate_3d_model",
        ok: true,
        durationMs: 10,
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 90));
      expect(compileCount).toBe(beforeCompiles);
      expect(watcher.getFirstPlayableTimeline().firstCoordinatedEntryWriteAtMs).toBeNull();

      // Formal verification priority holds background probes until released
      const releaseVerify = watcher.prioritizeVerification();
      await writeFile(path.join(workDir, "src", "main.ts"), "export const v = 1;\n", "utf8");
      watcher.notifyCoordinatedWrite(["src/main.ts"], "acp_snapshot");
      await new Promise((r) => setTimeout(r, 80));
      expect(compileCount).toBe(0);

      // Releasing verification allows the queued coordinated write to compile
      releaseVerify();
      await waitForCondition(() => (compileCount === 1 ? true : undefined), 5_000, "compile after verify release");

      // A newer coordinated edit invalidates the old result without starting
      // another background compile until the first has returned.
      await writeFile(path.join(workDir, "src", "main.ts"), "export const v = 2;\n", "utf8");
      watcher.notifyCoordinatedWrite(["src/main.ts"], "acp_snapshot");
      await new Promise((r) => setTimeout(r, 80));
      expect(compileCount).toBe(1);
      resolveCompile();
      await waitForCondition(() => compileCount === 2 ? true : undefined, 5_000, "newer compile after old compile drains");
      expect(emitted.some((e) => e.type === "live_preview_updated")).toBe(false);

      // The newer compile can also complete after cancellation without
      // offering a candidate or emitting an event.
      watcher.fence();
      resolveCompile();
      await watcher.stop();
      expect(emitted.some((e) => e.type === "live_preview_updated")).toBe(false);
      const finalSnap = watcher.getFirstPlayableTimeline();
      expect(finalSnap.fencedAtMs).not.toBeNull();
      expect(finalSnap.lateFramesBlockedCount).toBeGreaterThanOrEqual(1);
      expect(finalSnap.firstPlayableSloMet).toBe(false);
      expect(finalSnap.missStage).toBe("cancelled_before_ready");
      expect(timelines.length).toBeGreaterThan(0);
    } finally {
      resolveCompile?.();
      await watcher.stop();
    }

    const moduleFile = path.join(workDir, "src", "input.ts");
    await writeFile(path.join(workDir, "src", "main.ts"), 'import { action } from "./input.js"; console.log(action);');
    await writeFile(moduleFile, "export const action = 0;");
    const shellWatcher = new LiveGrowthWatcher({
      host: fakeHost, ctx: fakeCtx, workspaceDir: workDir, attemptId: "att-shell",
      expectedRevision: 0, debounceMs: 20,
      beginCandidate: () => candidate => {
        tempDirs.push(candidate.tmpDir);
        return "22222222-2222-4222-8222-222222222222";
      },
    });
    await shellWatcher.start();
    const start = (callId: string) => shellWatcher.handleRuntimeEvent({
      type: "tool_started", attemptId: "att-shell", toolName: "exec_command", callId, timestamp: new Date().toISOString(),
    });
    const finish = (callId: string) => shellWatcher.handleRuntimeEvent({
      type: "tool_finished", attemptId: "att-shell", toolName: "commandExecution", callId,
      ok: true, durationMs: 10, timestamp: new Date().toISOString(),
    });
    try {
      const beforeCompiles = compileCount;
      start("read");
      finish("read");
      await waitForCondition(() => !shellWatcher.getFirstPlayableTimeline().uncoordinatedWriteBlocked || undefined,
        3000, "read-only command barrier released");
      expect(compileCount).toBe(beforeCompiles);
      start("unsafe");
      const linked = path.join(workDir, "src", "linked.ts");
      await symlink(moduleFile, linked);
      await writeFile(moduleFile, "export const action = -1;");
      finish("unsafe");
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(compileCount).toBe(beforeCompiles);
      await rm(linked);
      start("batch");
      start("overlap");
      await writeFile(moduleFile, "export const action =");
      finish("batch");
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(compileCount).toBe(beforeCompiles);
      await writeFile(moduleFile, "export const action = 1;");
      finish("overlap");
      await waitForCondition(() => compileCount === beforeCompiles + 1 || undefined, 3000, "referenced module changed");
      // A background writer moves the digest during the isolated build.
      await writeFile(moduleFile, "export const action = 2;");
      resolveCompile();
      await waitForCondition(() => compileCount === beforeCompiles + 2 || undefined, 3000, "retry after unstable source");
      expect(emitted.some(e => e.type === "live_preview_updated")).toBe(false);
      resolveCompile();
      await waitForCondition(() => emitted.some(e => e.type === "live_preview_updated") || undefined, 3000, "stable build");
      start("cancel");
      await writeFile(moduleFile, "export const action = 3;");
      finish("cancel");
      shellWatcher.fence();
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(compileCount).toBe(beforeCompiles + 2);
      expect(emitted.filter(e => e.type === "live_preview_updated")).toHaveLength(1);
    } finally {
      resolveCompile?.();
      await shellWatcher.stop();
    }

    // A declared worker can import a file that the legacy entry never mentions.
    await mkdir(path.join(workDir, "logic"));
    await writeFile(path.join(workDir, "voxa.project.json"), JSON.stringify({
      version: 1, entry: "logic/start.ts", workers: { compute: "logic/compute.ts" },
    }));
    await writeFile(path.join(workDir, "logic/start.ts"), "export const initial = 1;");
    await writeFile(path.join(workDir, "logic/compute.ts"), 'import "./rules.js";');
    const rules = path.join(workDir, "logic/rules.ts");
    await writeFile(rules, "export const rule = 1;");
    const declared = new LiveGrowthWatcher({
      host: fakeHost, ctx: fakeCtx, workspaceDir: workDir, attemptId: "native",
      expectedRevision: 0, debounceMs: 20, beginCandidate: () => () => null,
    });
    await declared.start();
    try {
      const before = compileCount;
      await writeFile(rules, "export const rule = 2;");
      declared.notifyCoordinatedWrite(["logic/rules.ts"]);
      await waitForCondition(() => compileCount === before + 1 || undefined, 3000, "declared worker dependency");
    } finally {
      declared.fence();
      resolveCompile?.();
      await declared.stop();
    }
  });
});
