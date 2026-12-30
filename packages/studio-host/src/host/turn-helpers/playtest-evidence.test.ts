import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAYTEST_SUITE_VERSION,
  type PlaytestEvidence,
  type QualityAssessment,
} from "@pressmake/protocol";
import type { PlaytestExecutor } from "@pressmake/core";
import type { BehaviorSummary } from "@pressmake/playtest/kernel";
import { StudioHost } from "../../host.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";
import { candidateFrameTimings, playtestCandidateWorkspaceOp, replayComparison } from "./playtest-evidence.js";
import { candidateBehavior } from "./candidate-build.js";
import { editDirection, TUNING_GUIDANCE } from "../../director/play-direction.js";

it("preserves a cue's direction from the brief through later edits without re-pitching the game", () => {
  const edit = editDirection(null);
  for (const text of [TUNING_GUIDANCE, edit]) {
    expect(text).toContain('"liveFeel":{"axis":"impact","higher":"more"}');
    expect(text).toContain('"liveFeel":{"axis":"pace","higher":"less"}');
    for (const term of ["optional", "tuningKeys", "screenBounds", "getTuning", "onLiveTuningPatch"])
      expect(text).toContain(term);
  }
  expect(edit).not.toContain("open wishes");
});

it("identifies only a measured full-gate state contrast, without inferring a stall from missing telemetry", () => {
  const assertions = (["mobile", "desktop"] as const).flatMap(viewportId =>
    ["representative_action_replayed", "real_input_moves_player"].map(id => ({
      id, viewportId, name: id, passed: viewportId === "desktop", mandatory: true,
      message: "Real interactive input produced zero observable phase, scene, object, metric, or event divergence across 68 matched post-input tick(s)",
    })));
  const sample = { assertions, verificationTrack: "full_gate" as const,
    consoleErrors: ["[mobile] [MISSING_ASSET:texture] HTTP 404 failed to load texture asset /pad.png"],
    pageErrors: ["[mobile] TypeError: Cannot read properties of undefined"] };
  expect(replayComparison(sample)).toEqual({ stalled: "mobile", missingAsset: true, runtimeError: true });
  expect(replayComparison({ ...sample, pageErrors: ["[desktop] TypeError: error"], consoleErrors: [] }))
    .toEqual({ stalled: "mobile", missingAsset: false, runtimeError: false });
  expect(replayComparison({ ...sample, verificationTrack: "fast_tweak" })).toBeNull();
  expect(replayComparison({ ...sample, assertions: assertions.slice(0, 3) })).toBeNull();
  expect(replayComparison({ ...sample, assertions: [...assertions, assertions[1]!] })).toBeNull();
  for (const message of ["mobile state unchanged", "No same-tick control observations after trusted interactive input",
    assertions[1]!.message.replace("68", "0")]) {
    expect(replayComparison({ ...sample, assertions: assertions.map(a => ({ ...a, message })) })).toBeNull();
  }
});

it("retains observed submission percentiles and distinguishes missing browser samples", () => {
  const frameTiming = { source: "webgpu-submit" as const, firstSceneFrameMs: 240, frameCount: 61,
    steadyIntervals: 50, steadyP50Ms: 16, steadyP95Ms: 24, steadyP99Ms: 30, over50ms: 0 };
  const timings = candidateFrameTimings({ environments: [{
    viewportId: "mobile-landscape", viewportWidth: 844, viewportHeight: 390,
    browserName: "test", browserVersion: "1", webgl2Available: true,
    gpuBackend: "webgpu", renderMode: "hardware", frameTiming,
  }] });
  expect(timings[0]).toMatchObject({ frameTiming, actionCadence: null, idleCadence: null, viewport: "mobile-landscape" });
});

it("compares only aligned samples in one project workspace and rejects mismatched artifact metadata", () => {
  const ctx = {} as OpenProjectSession;
  const sample: BehaviorSummary = {
    artifactDigestHex: "a", inputDigest: "tap", viewport: { id: "mobile", width: 390, height: 844 },
    seed: 0, sceneId: "board", deliveryTick: 9, matchedTicks: 12, firstFeedbackTicks: 2, firstFeedbackMs: 34,
    stateChangeCount: 2, idleChangeCount: 1, differentFromIdleCount: 1, frameIntervals: 20,
    rafP50Ms: 16, rafP95Ms: 22, rafP99Ms: 28,
  };
  const observe = (workspace: string, value: BehaviorSummary, artifact = value.artifactDigestHex) =>
    candidateBehavior(ctx, workspace, artifact, { behaviorSummaries: [value] });
  expect(observe("p", sample, "bad")).toEqual({});
  expect(observe("p", sample)).toMatchObject({ behaviorDeltas: [] });
  const candidate = { ...sample, artifactDigestHex: "b", firstFeedbackMs: 17, rafP99Ms: 31 };
  expect(observe("q", candidate)).toMatchObject({ behaviorDeltas: [] });
  expect(observe("p", { ...candidate, seed: 2 })).toMatchObject({ behaviorDeltas: [] });
  expect(observe("p", candidate)).toMatchObject({
    behaviorDeltas: [{ baselineArtifact: "a", candidateArtifact: "b", firstFeedbackMs: -17, rafP99Ms: 3 }],
  });
});

describe("playtestCandidateWorkspace full-gate failure diagnostics", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  function makeBaseEvidence(params: {
    artifactDigestHex: string;
    seed: number;
    startSceneId: string;
    suiteVersion?: string;
    viewports: readonly { id: "desktop" | "mobile" | "mobile-landscape"; width: number; height: number }[];
    mandatoryAssertions: readonly string[];
    overrides?: Partial<PlaytestEvidence>;
  }): PlaytestEvidence {
    const suiteVersion = params.suiteVersion ?? PLAYTEST_SUITE_VERSION;
    const contactSheetPaths = params.viewports.map((vp) => `evidence/frames/03-${vp.id}-action.png`);
    const assertions = params.viewports.flatMap((vp) =>
      params.mandatoryAssertions.map((id) => ({
        id,
        viewportId: vp.id,
        name: id,
        mandatory: true,
        passed: true,
        screenshotPath: `evidence/frames/03-${vp.id}-action.png`,
      })),
    );
    return {
      evidenceId: "ev-diag-test",
      artifactDigestHex: params.artifactDigestHex,
      testSuiteVersion: suiteVersion,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "failed",
      verificationTrack: "full_gate",
      needsFullShipCheck: true,
      promotable: false,
      environments: params.viewports.map((vp) => ({
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        browserName: "chromium",
        browserVersion: "test",
        webgl2Available: true,
        gpuBackend: "webgl2",
        renderMode: "hardware",
      })),
      assertions,
      contactSheetPaths,
      tracePath: "evidence/trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 420,
      createdAt: "2026-12-18T00:00:00.000Z",
      ...params.overrides,
    };
  }

  function makeQualityAssessment(
    digest: string,
    suiteVersion: string,
    opts: {
      checks: QualityAssessment["checks"];
      rejectionReasons: string[];
      tier?: QualityAssessment["tier"];
    },
  ): QualityAssessment {
    return {
      schemaVersion: 1,
      artifactDigestHex: digest,
      suiteVersion,
      archetypeId: "custom-2d-runtime",
      renderBackend: "canvas2d",
      tier: opts.tier ?? "playable_needs_polish",
      score0to10: 5,
      checks: opts.checks,
      rejectionReasons: opts.rejectionReasons,
      createdAt: "2026-12-18T00:00:00.000Z",
    };
  }

  it("passes bound three-viewport terminal evidence through the host and fails closed on missing controls", async () => {
    const { expandRoundCheck, parseRoundCheck, roundReceipt } = await import(
      new URL("../../../../agent/src/round-check.ts", import.meta.url).href);
    const targetDir = await mkdtemp(path.join(os.tmpdir(), "pm-terminal-"));
    tempDirs.push(targetDir);
    let fault: "restart" | "idle" | "second" | undefined;
    const host = new StudioHost({ playtest: {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(p) {
        const { profile, seed, startSceneId: sceneId } = p;
        const evidence = makeBaseEvidence({ artifactDigestHex: p.artifact.artifactDigestHex,
          seed, startSceneId: sceneId, viewports: profile.viewports,
          mandatoryAssertions: [...profile.mandatoryAssertions, "representative_action_replayed"],
          overrides: {
            gameplayMode: profile.gameplayMode ?? "action", verificationLevel: "gameplay_verified",
            needsFullShipCheck: false, promotable: true, terminalPlaytest: profile.terminalPlaytest!,
            experienceProbe: profile.experienceProbe!,
          },
        });
        evidence.terminalEvidence = profile.viewports.map(({ id }) => {
          const [before, outcome, restart] = ["before", "outcome", "restart"].map(s => "frames/" + id + "-" + s + ".png");
          evidence.contactSheetPaths.push(before!, outcome!, restart!);
          evidence.assertions.push({ id: "terminal_outcome_reachable", name: "Finish", viewportId: id,
            mandatory: true, passed: true, screenshotPath: outcome!, screenshotSha256Hex: "2".repeat(64) });
          return { viewportId: id, outcome: "cleared", reachedPhase: "cleared", sceneId, seed,
            baselineTick: 2, transitionTick: 45, idleComparedTicks: 52, visibleOutcomeDialogCount: 1,
            outcomeRestartClickable: true, restartedCleanly: true, postRestartSeed: seed,
            postRestartTickAfterReset: 0, postRestartAdvancedTick: 4,
            postRestartReplay: { startTick: 4, inputTick: 5, endTick: 52, phase: "cleared", seed, sceneId,
              inputs: id === "desktop" ? [{ tick: 5, action: "key_down", key: "KeyJ" }] :
                [{ tick: 5, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 }],
              metric: { name: "laps", before: 0, after: 1 }, newEvents: ["goal"] },
            beforeScreenshotPath: before!, beforeScreenshotSha256Hex: "1".repeat(64),
            outcomeScreenshotPath: outcome!, outcomeScreenshotSha256Hex: "2".repeat(64),
            postRestartScreenshotPath: restart!, postRestartScreenshotSha256Hex: "3".repeat(64),
            consoleErrorCount: 0, pageErrorCount: 0, passed: true };
        });
        const run = evidence.terminalEvidence.at(-1)!;
        if (fault === "second") delete run.postRestartReplay;
        if (fault === "restart") delete run.postRestartAdvancedTick;
        if (fault === "idle") delete run.idleComparedTicks;
        return evidence;
      },
    } });
    try {
      await host.createProject({ targetDir, name: "Rounds", engineId: "phaser-2d", skeletonId: "blank", autoBootstrapV1: false });
      const ops = (host as unknown as { opsCtx: StudioHostOpsContext }).opsCtx;
      const session = ops.requireProject();
      const policy = session.ledger.getProjectPolicy(session.project.projectId)!;
      const mobile = [{ type: "tap", at: { x: 0.5, y: 0.5 } }];
      const metric = { name: "laps", equals: 1 };
      const probe = { action: "Jump", expected: "Cross the finish", metric,
        desktop: [{ type: "key", code: "KeyJ" }], mobile, "mobile-landscape": mobile };
      const file = path.join(targetDir, "design-constraints.json");
      const design = { ...JSON.parse(await readFile(file, "utf8")), experienceProbe: probe };
      const { plan, terminal } = expandRoundCheck(parseRoundCheck({ path: "primary",
        moment: { id: "leap", action: "Jump", expected: "Leave the road" },
        terminal: { action: "Jump", expected: "Win", outcome: "win", metric } }), design);
      await writeFile(file, JSON.stringify({ ...design, terminalPlaytest: terminal }));
      const profile = { ...policy.profile, viewports: [...policy.profile.viewports.filter(v => v.id !== "mobile-landscape"),
        { id: "mobile-landscape" as const, width: 844, height: 390, hasTouch: true, isMobile: true }] };
      vi.spyOn(session.ledger, "getProjectPolicy").mockReturnValue({ ...policy, profile });
      const run = () => playtestCandidateWorkspaceOp(ops, { candidateWorkspaceDir: targetDir, seed: 73 });
      const out = await run();
      expect(out.promotable, out.summary).toBe(true);
      expect(out.reviewContext).toMatchObject({ terminalEvidence: {
        artifactDigestHex: out.artifactDigestHex, sourceRev: out.preparedSourceDigest, seed: 73,
        runs: [{ viewportId: "desktop" }, { viewportId: "mobile" }, { viewportId: "mobile-landscape" }],
      } });
      expect(JSON.stringify(out.reviewContext)).not.toContain("ScreenshotPath");
      expect(roundReceipt(plan, out)).toMatchObject({ terminal: { status: "verified" } });
      // Simulate transport loss after the gate. A green aggregate cannot replace a lost field.
      for (const field of ["postRestartReplay", "postRestartSeed", "postRestartTickAfterReset",
        "postRestartAdvancedTick", "restartedCleanly", "idleComparedTicks", "outcomeScreenshotSha256Hex"]) {
        const broken = JSON.parse(JSON.stringify(out));
        delete broken.reviewContext.terminalEvidence.runs[2][field];
        expect(roundReceipt(plan, broken), field).toMatchObject({ terminal: { status: "insufficient_evidence" } });
      }
      for (const patch of [{ artifactDigestHex: "f".repeat(64) }, { preparedSourceDigest: "e".repeat(64) },
        { partial: true }, { evaluatedViewports: ["desktop", "mobile"] }, { promotable: false }]) {
        expect(roundReceipt(plan, { ...out, ...patch })).toMatchObject({ terminal: { status: "insufficient_evidence" } });
      }
      for (const patch of [{ seed: 1 }, { sceneId: "other" }, { viewportId: "desktop" },
        { reachedPhase: "failed" }, { idleComparedTicks: 51 }, { passed: false }]) {
        const broken = JSON.parse(JSON.stringify(out));
        Object.assign(broken.reviewContext.terminalEvidence.runs[2], patch);
        expect(roundReceipt(plan, broken)).toMatchObject({ terminal: { status: "insufficient_evidence" } });
      }
      for (fault of ["second", "restart", "idle"] as const) {
        const bad = await run();
        expect(bad.promotable).toBe(false);
        expect(bad.reviewContext).not.toHaveProperty("terminalEvidence");
        expect(roundReceipt(plan, bad)).toMatchObject({ terminal: { status: "insufficient_evidence" } });
      }
    } finally { await host.closeProject(); }
  }, 30_000);

  it("reports optional tuning gaps only from the prepared candidate without changing the gate", async () => {
    const targetDir = await mkdtemp(path.join(os.tmpdir(), "pm-feel-"));
    tempDirs.push(targetDir);
    const host = new StudioHost({ playtest: {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(p) {
        return makeBaseEvidence({ artifactDigestHex: p.artifact.artifactDigestHex, seed: p.seed,
          startSceneId: p.startSceneId, viewports: p.profile.viewports, mandatoryAssertions: p.profile.mandatoryAssertions });
      },
    } });
    try {
      await host.createProject({ targetDir, name: "Cue", engineId: "phaser-2d", skeletonId: "blank", autoBootstrapV1: false });
      const base = await readFile(path.join(targetDir, "src/config.json"), "utf8");
      const check = (extra: object, code = "", secondary = false) => playtestCandidateWorkspaceOp(
        (host as unknown as { opsCtx: StudioHostOpsContext }).opsCtx, {
          candidateWorkspaceDir: targetDir, prepareSnapshot: async dir => {
            const spec = { type: "number", key: "impactPower", category: "feel", label: "冲击力",
              min: 0, max: 10, step: 1, defaultValue: 3, ...extra };
            const other = { ...spec, key: "privateKey", liveFeel: { axis: "pace", higher: "less" } };
            await writeFile(path.join(dir, "src/config.json"), JSON.stringify({
              schemaVersion: 1, specs: secondary ? [spec, other] : [spec],
              values: { impactPower: 3, ...(secondary ? { privateKey: 3 } : {}) },
            }));
            await appendFile(path.join(dir, "src/main.ts"), "\n" + code);
          },
        });
      const plain = await check({});
      expect(plain.summary).toContain("no liveFeel");
      expect((await check({ category: "accessibility" })).summary).toContain("No adjustable numeric");
      const intent = { liveFeel: { axis: "impact", higher: "more" } };
      const binding = 'const a = {objectId:"pad",tuningKeys:["impactPower"]};';
      const unknown = await check(intent, "// " + binding);
      expect(unknown.summary).toContain("Limited source evidence for impact");
      const mixed = await check(intent, binding, true);
      expect(mixed.summary).toContain("Limited source evidence for pace");
      expect(mixed.summary).not.toMatch(/impact|privateKey/);
      const shared = await check(intent, binding + 'const b = {objectId:"other",tuningKeys:["impactPower"]};');
      expect(shared.summary).toContain("Multiple possible owners");
      const bound = await check(intent, binding);
      expect(bound.summary).not.toMatch(/liveFeel|tuningKeys|adjustable numeric|impactPower/);
      for (const result of [unknown, mixed, shared, bound]) {
        expect(result.ok).toBe(true);
        expect(result.gateReasons).toEqual(plain.gateReasons);
        expect(result.promotable).toBe(plain.promotable);
      }
      expect(await readFile(path.join(targetDir, "src/config.json"), "utf8")).toBe(base);
    } finally { await host.closeProject(); }
  }, 30_000);

  it("reports real audio_responsiveness and framing checks on failed full_gate runs without false fast_tweak text, while preserving fast_tweak, smoke, incomplete, partial, and digest-mismatch boundaries", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-diag-proj-"));
    tempDirs.push(projectDir);
    let nextEvidenceFactory: (p: Parameters<PlaytestExecutor["run"]>[0]) => PlaytestEvidence = () => {
      throw new Error("evidence factory not set");
    };
    const stubRunner: PlaytestExecutor = {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(p) {
        await mkdir(path.join(p.evidenceOutputDir, "frames"), { recursive: true });
        return nextEvidenceFactory(p);
      },
    };
    const host = new StudioHost({ playtest: stubRunner });
    try {
      await host.createProject({
        targetDir: projectDir,
        name: "Full Gate Diagnostics Fixture",
        engineId: "phaser-2d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });

      // 1. Failed full_gate due to audio_responsiveness (16/16 assertions passed!) -> surfaces viewport + check ID + detail, ZERO fast_tweak!
      let verifiedCalls = 0;
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            qualityAssessment: makeQualityAssessment(p.artifact.artifactDigestHex, PLAYTEST_SUITE_VERSION, {
              checks: [
                {
                  id: "audio_responsiveness",
                  name: "Running audio responds to gameplay input",
                  required: true,
                  passed: false,
                  score: 0,
                  detail: "context=locked, muted=true, new cues=0, peak change=0 | context=locked, muted=true, new cues=0, peak change=0",
                },
                {
                  id: "runtime_backend_verified",
                  name: "Non-blocking diagnostic",
                  required: false,
                  passed: false,
                  score: 0,
                  detail: "non-blocking diagnostic should not enter gateReasons",
                },
              ],
              rejectionReasons: [
                "desktop: audio_responsiveness: context=locked, muted=true, new cues=0, peak change=0",
                "mobile: audio_responsiveness: context=locked, muted=true, new cues=0, peak change=0",
                "desktop: audio_responsiveness: context=locked, muted=true, new cues=0, peak change=0", // duplicate must be deduped
              ],
            }),
          },
        });
      const audioFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
        onVerifiedEvidence: () => { verifiedCalls += 1; },
      });
      expect(audioFail.promotable).toBe(false);
      expect(verifiedCalls).toBe(0);
      expect(audioFail.failedAssertions).toEqual([]);
      expect(audioFail.gateReasons?.join(" | ")).not.toMatch(/fast_tweak/i);
      expect(audioFail.summary).not.toMatch(/fast_tweak/i);
      expect(audioFail.gateReasons).toContain("desktop: audio_responsiveness: context=locked, muted=true, new cues=0, peak change=0");
      expect(audioFail.gateReasons).toContain("mobile: audio_responsiveness: context=locked, muted=true, new cues=0, peak change=0");
      expect(
        audioFail.gateReasons?.filter((r) => r.includes("desktop: audio_responsiveness:")).length,
      ).toBe(1);
      expect(audioFail.gateReasons?.join(" | ")).not.toContain("non-blocking diagnostic");
      expect(audioFail.summary).toContain("desktop: audio_responsiveness:");
      expect(audioFail.summary).toContain("mobile: audio_responsiveness:");

      // 2. Failed full_gate due to framing (visual_scene_craft_audit / HERO_FRAMING_OFF) -> real framing detail, ZERO fast_tweak!
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            qualityAssessment: makeQualityAssessment(p.artifact.artifactDigestHex, PLAYTEST_SUITE_VERSION, {
              checks: [
                {
                  id: "visual_scene_craft_audit",
                  name: "3D scene craft audit",
                  required: true,
                  passed: false,
                  score: 0.4,
                  detail: "HERO_FRAMING_OFF widthRatio=0.6221",
                },
              ],
              rejectionReasons: [
                "desktop: visual_scene_craft_audit: HERO_FRAMING_OFF widthRatio=0.6221",
              ],
            }),
          },
        });
      const framingFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
        onVerifiedEvidence: () => { verifiedCalls += 1; },
      });
      expect(framingFail.promotable).toBe(false);
      expect(verifiedCalls).toBe(0);
      expect(framingFail.failedAssertions).toEqual([]);
      expect(framingFail.gateReasons?.join(" | ")).not.toMatch(/fast_tweak/i);
      expect(framingFail.summary).not.toMatch(/fast_tweak/i);
      expect(framingFail.gateReasons).toContain("desktop: visual_scene_craft_audit: HERO_FRAMING_OFF widthRatio=0.6221");
      expect(framingFail.summary).toContain("HERO_FRAMING_OFF");

      const framingEvidence = nextEvidenceFactory;
      nextEvidenceFactory = p => {
        const evidence = framingEvidence(p);
        return {
          ...evidence,
          assertions: evidence.assertions.map((a, index) =>
            index === 0 ? { ...a, name: "Boot", passed: false, message: "Canvas missing" } : a),
          qualityAssessment: { ...evidence.qualityAssessment!, tier: "graybox_rejected" },
        };
      };
      const mixed = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir, playtestOverride: stubRunner,
      });
      expect(mixed.failedAssertions).toEqual(["Boot: Canvas missing"]);
      expect(mixed.summary).toContain("Boot: Canvas missing");
      expect(mixed.summary.match(/HERO_FRAMING_OFF/g)).toHaveLength(1);

      // Even a current assessment cannot be attributed to a run from another suite.
      nextEvidenceFactory = p => ({ ...framingEvidence(p), testSuiteVersion: "stale-suite" });
      const mismatchedRun = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir, playtestOverride: stubRunner,
      });
      expect(mismatchedRun.promotable).toBe(false);
      expect(mismatchedRun.summary).toContain("Quality assessment does not match");
      expect(mismatchedRun.summary).not.toContain("HERO_FRAMING_OFF");
      expect(mismatchedRun.qualityAssessment).toBeUndefined();

      // 3. Actual fast_tweak track -> mentions fast_tweak and blocks promotion/caching
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            verificationTrack: "fast_tweak",
            verificationLevel: "boot_smoke_only",
            needsFullShipCheck: true,
            promotable: false,
          },
        });
      const fastTweakFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
        onVerifiedEvidence: () => { verifiedCalls += 1; },
      });
      expect(fastTweakFail.promotable).toBe(false);
      expect(verifiedCalls).toBe(0);
      expect(fastTweakFail.gateReasons?.some((r) => /\bfast_tweak\b/.test(r))).toBe(true);

      // 4. Real boot_smoke_only on non-fast_tweak track -> mentions boot_smoke_only, NEVER fast_tweak!
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            verificationTrack: "full_gate",
            verificationLevel: "boot_smoke_only",
            needsFullShipCheck: true,
            promotable: false,
          },
        });
      const smokeFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
      });
      expect(smokeFail.promotable).toBe(false);
      expect(smokeFail.gateReasons?.join(" | ")).toMatch(/boot_smoke_only/i);
      expect(smokeFail.gateReasons?.join(" | ")).not.toMatch(/fast_tweak/i);

      // 5. Incomplete full_gate without any specific cause -> says verification remains incomplete, NEVER fast_tweak!
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            verificationTrack: "full_gate",
            verificationLevel: "failed",
            needsFullShipCheck: true,
            promotable: false,
          },
        });
      const incompleteFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
      });
      expect(incompleteFail.promotable).toBe(false);
      expect(incompleteFail.gateReasons?.join(" | ")).toMatch(/remains incomplete/i);
      expect(incompleteFail.gateReasons?.join(" | ")).not.toMatch(/fast_tweak/i);

      // 6. Foreign digest / mismatched suite qualityAssessment MUST NOT be surfaced into gateReasons or qualityAssessment
      nextEvidenceFactory = (p) =>
        makeBaseEvidence({
          artifactDigestHex: p.artifact.artifactDigestHex,
          seed: p.seed,
          startSceneId: p.startSceneId,
          viewports: p.profile.viewports,
          mandatoryAssertions: p.profile.mandatoryAssertions,
          overrides: {
            gameplayMode: p.profile.gameplayMode ?? "action",
            qualityAssessment: makeQualityAssessment("f".repeat(64), PLAYTEST_SUITE_VERSION, {
              checks: [
                {
                  id: "audio_responsiveness",
                  name: "Foreign audio check",
                  required: true,
                  passed: false,
                  score: 0,
                  detail: "FOREIGN_DIGEST_LEAK",
                },
              ],
              rejectionReasons: ["desktop: audio_responsiveness: FOREIGN_DIGEST_LEAK"],
            }),
          },
        });
      const foreignDigestFail = await host.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDir,
        playtestOverride: stubRunner,
      });
      expect(foreignDigestFail.promotable).toBe(false);
      expect(foreignDigestFail.qualityAssessment).toBeUndefined();
      expect(foreignDigestFail.gateReasons?.join(" | ")).not.toContain("FOREIGN_DIGEST_LEAK");
      expect(foreignDigestFail.gateReasons?.join(" | ")).not.toMatch(/fast_tweak/i);
      expect(foreignDigestFail.gateReasons?.join(" | ")).toMatch(/Quality assessment does not match/i);

      // 7. Partial viewport + missing experienceProbe preserve partial & schema hint reasons
      const partialMissingProbe = await playtestCandidateWorkspaceOp(
        (host as unknown as { opsCtx: StudioHostOpsContext }).opsCtx,
        {
          candidateWorkspaceDir: projectDir,
          viewports: ["desktop"],
          probeRequired: true,
          playtestOverride: stubRunner,
        },
      );
      expect(partialMissingProbe.partial).toBe(true);
      expect(partialMissingProbe.promotable).toBe(false);
      expect(partialMissingProbe.gateReasons?.some((r) => r.includes("Partial diagnostic playtest"))).toBe(true);
      expect(partialMissingProbe.gateReasons?.some((r) => r.includes("experienceProbe"))).toBe(true);
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
