import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hexToBase32Digest,
  type BuiltArtifact,
  type CodingSession,
  type EngineAdapter,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS,
  DEFAULT_MAX_CUMULATIVE_FAST_FILES,
  LocalCasStore,
  LocalLedger,
  PromotionGateError,
  TurnOrchestrator,
  buildSystemPrompt,
  classifyTurnTrack,
  canReuseParentEvidenceForDesignProbes,
  computeVisualReviewManifestHashes,
  encodePngRgba,
  type PlaytestExecutor,
} from "./index.js";

describe("classifyTurnTrack", () => {
  it("preserves old design-only reuse but invalidates an unchanged build when a secondary input changes", () => {
    const legacy = { experienceProbe: undefined };
    const first = { ...legacy, actionProbes: [{ id: "switch", action: "raise", desktop: [{ type: "key", code: "KeyT" }] }] };
    expect(canReuseParentEvidenceForDesignProbes(legacy, legacy)).toBe(true);
    expect(canReuseParentEvidenceForDesignProbes(first, structuredClone(first))).toBe(true);
    expect(canReuseParentEvidenceForDesignProbes(first, legacy)).toBe(false);
    const other = structuredClone(first);
    other.actionProbes[0]!.desktop[0]!.code = "KeyX";
    expect(canReuseParentEvidenceForDesignProbes(first, other)).toBe(false);
  });

  it("requires full verification for editable documents with unknown behavior dependencies", () => {
    expect(classifyTurnTrack({ hasPlayableParent: true, parentPassedFullGate: true,
      prompt: "Change the color", requestedTrack: "fast_tweak",
      changedSourceFiles: ["src/editable-document.json"] }).track).toBe("full_gate");
  });
  const verifiedParentBase = {
    hasPlayableParent: true,
    parentPassedFullGate: true,
    prompt: "Make the sky sunset orange",
  };

  it("forces full_gate when requestedTrack is full_gate or effortMode is deep", () => {
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "full_gate",
        effortMode: "fast",
      }).track,
    ).toBe("full_gate");

    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        effortMode: "deep",
      }).track,
    ).toBe("full_gate");
  });

  it("forces full_gate when there is no playable parent or parent never passed full gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: false,
        parentPassedFullGate: false,
        requestedTrack: "fast_tweak",
        effortMode: "fast",
        prompt: "Change button color",
      }).track,
    ).toBe("full_gate");

    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: false,
        requestedTrack: "fast_tweak",
        effortMode: "fast",
        prompt: "Change button color",
      }).track,
    ).toBe("full_gate");
  });

  it("forces full_gate when gameplayMode changed even if fast_tweak was explicitly requested", () => {
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedGameplayMode: true,
      }).track,
    ).toBe("full_gate");
  });

  it("honors explicit fast_tweak when parent is playable and passed full gate", () => {
    const res = classifyTurnTrack({
      hasPlayableParent: true,
      parentPassedFullGate: true,
      requestedTrack: "fast_tweak",
      prompt: "General polish pass",
    });
    expect(res.track).toBe("fast_tweak");
    expect(res.reason.length).toBeGreaterThan(0);
  });

  it("classifies localized English and Chinese tweaks as fast_tweak under auto/omitted", () => {
    const localizedPrompts = [
      "Warm up the sunset sky lighting and bloom intensity",
      "Make the HUD title font bigger and fix score text color",
      "Increase player speed by 15% and make jump feel snappier",
      "Turn down background music volume and soften button sfx",
      "Swap the hero car skin texture to metallic gold",
      "Adjust camera FOV and difficulty tuning slightly easier",
      "把天空调成暖橙色并提高一点亮度",
      "把标题字体调大，修改 HUD 按钮文案颜色",
      "加快主角移动速度，稍微降低一下难度",
      "换一个赛车皮肤贴图，把背景音乐音量调小",
    ];
    for (const prompt of localizedPrompts) {
      const res = classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt,
        changedSourceFiles: ["src/config.json", "src/scene.css"],
      });
      expect(res.track, prompt).toBe("fast_tweak");
    }
  });

  it("classifies effortMode=fast on non-structural prompts as fast_tweak, but escalates structural prompts to full_gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        effortMode: "fast",
        prompt: "Polish the opening presentation",
      }).track,
    ).toBe("fast_tweak");

    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        effortMode: "fast",
        prompt: "Rewrite the game from scratch into a turn-based RPG",
      }).track,
    ).toBe("full_gate");
  });

  it("escalates structural rewrites, new games/levels/mechanics, and >3 changed files to full_gate", () => {
    const structuralPrompts = [
      "Add a new boss fight level with a grappling hook mechanic and red sky",
      "Rewrite the physics engine and collision system",
      "Turn this into a different game with multiplayer co-op",
      "Implement a crafting system and inventory system",
      "加一个新关卡和 Boss 战，同时把天空改成紫色",
      "重写物理引擎并新增双人联机模式",
      "做一款全新的冒险游戏",
    ];
    for (const prompt of structuralPrompts) {
      expect(
        classifyTurnTrack({
          hasPlayableParent: true,
          parentPassedFullGate: true,
          prompt,
          changedSourceFiles: ["src/main.ts"],
        }).track,
        prompt,
      ).toBe("full_gate");
    }

    // >3 changed files escalates even for a localized tweak prompt
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        prompt: "Adjust sky color and lighting",
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css", "src/d.css"],
      }).track,
    ).toBe("full_gate");

    // <=3 changed files stays fast_tweak
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        prompt: "Adjust sky color and lighting",
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css"],
      }).track,
    ).toBe("fast_tweak");
  });

  it("defaults ambiguous prompts under auto to full_gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "Make the whole experience much more exciting",
      }).track,
    ).toBe("full_gate");
  });

  it("enforces hard eligibility and drift caps BEFORE honoring explicit requestedTrack=fast_tweak", () => {
    expect(DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS).toBe(5);
    expect(DEFAULT_MAX_CUMULATIVE_FAST_FILES).toBe(6);

    expect(classifyTurnTrack({
      ...verifiedParentBase,
      requestedTrack: "fast_tweak",
      prompt: "Rewrite the collision system",
      changedSourceFiles: ["src/style.css"],
    }).track).toBe("full_gate");

    for (const requestedTrack of ["auto", "fast_tweak"] as const) {
      expect(classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack,
        prompt: "Increase movement speed slightly",
        changedSourceFiles: ["src/main.ts"],
      }).track).toBe("full_gate");
    }

    // changedProbes forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedProbes: true,
      }).track,
    ).toBe("full_gate");

    // >3 changed files forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css", "src/d.css"],
      }).track,
    ).toBe("full_gate");

    // consecutiveFastTweaks >= 5 forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        consecutiveFastTweaks: 5,
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        consecutiveFastTweaks: 4,
      }).track,
    ).toBe("fast_tweak");

    // cumulativeChangedFiles > 6 forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        cumulativeChangedFiles: ["src/1.css", "src/2.css", "src/3.css", "src/4.css", "src/5.css", "src/6.css", "src/7.css"],
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        cumulativeChangedFiles: ["src/1.css", "src/2.css", "src/3.css", "src/4.css", "src/5.css", "src/6.css"],
      }).track,
    ).toBe("fast_tweak");

    // Core gameplay logic rewrites escalate even when prompt also mentions "速度" / "speed"
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "修改核心玩法逻辑和计分规则，顺便提高移动速度",
        changedSourceFiles: ["src/main.ts"],
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "Change core gameplay rules and collision logic while adjusting speed",
        changedSourceFiles: ["src/main.ts"],
      }).track,
    ).toBe("full_gate");
  });
});

describe("TurnOrchestrator & LocalLedger dual-track execution", () => {
  const tempDirs: string[] = [];
  const ledgers: LocalLedger[] = [];

  afterEach(async () => {
    while (ledgers.length > 0) {
      ledgers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  function makeDualViewportProfile(): PlaytestProfile {
    return {
      engineId: "phaser-2d",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 5000,
      requiresWebGL: false,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: ["boot_no_errors", "real_input_moves_player", "restart_resets_state_cleanly"],
      defaultSeed: 42,
      defaultSceneId: "cove-main",
    };
  }

  function makeFullEvidence(
    artifactDigestHex: string,
    suiteVersion = "1.0.0",
    profile?: PlaytestProfile,
  ): PlaytestEvidence {
    const extraAssertions = [
      ...(profile?.experienceProbe
        ? [
            {
              id: "representative_action_replayed",
              viewportId: "desktop" as const,
              name: "Experience probe",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/desktop.png",
            },
            {
              id: "representative_action_replayed",
              viewportId: "mobile" as const,
              name: "Experience probe",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/mobile.png",
            },
          ]
        : []),
      ...(profile?.regressionProbes?.length
        ? [
            {
              id: "regression_probes_replayed",
              viewportId: "desktop" as const,
              name: "Regression probes",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/desktop.png",
            },
            {
              id: "regression_probes_replayed",
              viewportId: "mobile" as const,
              name: "Regression probes",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/mobile.png",
            },
          ]
        : []),
    ];
    return {
      evidenceId: `ev-full-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex,
      testSuiteVersion: suiteVersion,
      seed: 42,
      startSceneId: "cove-main",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      verificationTrack: "full_gate",
      needsFullShipCheck: false,
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "mobile",
          viewportWidth: 390,
          viewportHeight: 844,
        },
      ],
      assertions: [
        { id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/desktop.png" },
        { id: "real_input_moves_player", viewportId: "desktop", name: "Input", mandatory: true, passed: true },
        { id: "restart_resets_state_cleanly", viewportId: "desktop", name: "Restart", mandatory: true, passed: true },
        { id: "boot_no_errors", viewportId: "mobile", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/mobile.png" },
        { id: "real_input_moves_player", viewportId: "mobile", name: "Input", mandatory: true, passed: true },
        { id: "restart_resets_state_cleanly", viewportId: "mobile", name: "Restart", mandatory: true, passed: true },
        ...extraAssertions,
      ],
      contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 4200,
      ...(profile?.experienceProbe ? { experienceProbe: profile.experienceProbe } : {}),
      ...(profile?.regressionProbes?.length ? { regressionProbes: [...profile.regressionProbes] } : {}),
      createdAt: new Date().toISOString(),
    };
  }

  function makeFastSmokeEvidence(artifactDigestHex: string, suiteVersion = "1.0.0"): PlaytestEvidence {
    return {
      evidenceId: `ev-smoke-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex,
      testSuiteVersion: suiteVersion,
      seed: 42,
      startSceneId: "cove-main",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: true,
      verificationLevel: "boot_smoke_only",
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "Boot cleanly",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
        {
          id: "fast_smoke_render",
          viewportId: "desktop",
          name: "Canvas renders non-blank",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
      ],
      contactSheetPaths: ["frames/01-desktop-smoke.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 310,
      createdAt: new Date().toISOString(),
    };
  }

  async function setupHarness(opts?: {
    filesPerEdit?: number;
    visualGateMode?: "legacy-proxy" | "visual-review-v2";
  }) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-dual-track-"));
    tempDirs.push(root);
    const workspaceDir = path.join(root, "workspace");
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(path.join(workspaceDir, "src", "main.ts"), "export const color = 'blue';\n", "utf8");
    await writeFile(path.join(workspaceDir, "src", "style.css"), ":root { --hue: 20deg; }\n", "utf8");
    await writeFile(
      path.join(workspaceDir, "src", "config.json"),
      JSON.stringify({ schemaVersion: 1, title: "Demo", parameters: [], values: {} }),
      "utf8",
    );

    const project: ProjectMeta = {
      projectId: "proj-dual-track",
      name: "Dual Track Demo",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    };

    const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
    ledgers.push(ledger);
    ledger.createProject(project);
    const store = new LocalCasStore(path.join(root, "cas"));
    await store.init();

    const baseProfile = makeDualViewportProfile();
    const profile: PlaytestProfile = opts?.visualGateMode
      ? { ...baseProfile, visualGateMode: opts.visualGateMode }
      : baseProfile;
    const engine: EngineAdapter = {
      id: "phaser-2d",
      displayName: "Phaser 2D",
      async scaffold() {},
      async validate() {
        return { ok: true, issues: [], durationMs: 1 };
      },
      async build(stagingDir, outDir): Promise<BuiltArtifact> {
        const code = await readFile(path.join(stagingDir, "src", "main.ts"), "utf8");
        const css = await readFile(path.join(stagingDir, "src", "style.css"), "utf8");
        const html = `<!doctype html><style>${css}</style><script>${code}</script>`;
        await writeFile(path.join(outDir, "index.html"), html, "utf8");
        const bytes = Buffer.byteLength(html, "utf8");
        const hashed = normalizeAndHashManifest({
          schemaVersion: 1,
          engineId: "phaser-2d",
          entry: "index.html",
          servingProfile: "standard-static",
          files: [
            {
              path: "index.html",
              bytes,
              sha256Hex: sha256Hex(html),
              contentType: "text/html; charset=utf-8",
            },
          ],
          totalBytes: bytes,
        });
        return {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir,
          durationMs: 4,
          warnings: [],
        };
      },
      playtestProfile: () => profile,
      skillsDir: () => "/tmp/skills",
    };

    let filesToTouch = opts?.filesPerEdit ?? 1;
    let editCounter = 0;
    let customSessionEdit: ((workspaceDir: string, count: number) => Promise<void>) | undefined;
    let leafId: string | null = null;
    const makeSnap = (): SessionSnapshot => ({
      formatVersion: 1,
      adapterKind: "mock",
      provider: "test",
      modelId: "test-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: leafId,
      savedAt: new Date().toISOString(),
    });

    const session: CodingSession = {
      adapterKind: "mock",
      async run(req) {
        editCounter += 1;
        if (customSessionEdit) {
          await customSessionEdit(req.workspaceDir, editCounter);
        } else {
          await writeFile(
            path.join(req.workspaceDir, "src", "style.css"),
            `:root { --hue: ${editCounter}deg; }\n`,
            "utf8",
          );
          for (let i = 1; i < filesToTouch; i++) {
            await writeFile(
              path.join(req.workspaceDir, "src", `${extraFileNamePrefix}-${i}.css`),
              `:root { --extra-${i}: ${editCounter}; }\n`,
              "utf8",
            );
          }
        }
        leafId = `leaf-${editCounter}`;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Updated rev ${editCounter}`,
          provider: "test",
          modelId: "test-model",
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          snapshot: makeSnap(),
        };
      },
      async awaitSettled() {},
      async cancel() {},
      async exportSnapshot() {
        return makeSnap();
      },
      async restore(snap) {
        leafId = snap.activeLeafId;
      },
    };

    const recordedPlaytestCalls: Array<{ fastSmoke: boolean | undefined; digest: string }> = [];
    let failNextFullPlaytest = false;
    let transformFullEvidence: ((ev: PlaytestEvidence) => PlaytestEvidence) | undefined;
    let onPlaytestRun: ((params: Parameters<PlaytestExecutor["run"]>[0]) => Promise<void> | void) | undefined;
    let extraFileNamePrefix = "extra";
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        recordedPlaytestCalls.push({
          fastSmoke: params.fastSmoke,
          digest: params.artifact.artifactDigestHex,
        });
        await onPlaytestRun?.(params);
        if (!params.fastSmoke && failNextFullPlaytest) {
          failNextFullPlaytest = false;
          const ev = makeFullEvidence(params.artifact.artifactDigestHex, "1.0.0");
          return {
            ...ev,
            promotable: false,
            verificationLevel: "failed",
            assertions: ev.assertions.map((a, idx) =>
              idx === 0 ? { ...a, passed: false, message: "Mobile input failed in full ship check" } : a,
            ),
          };
        }
        if (!params.fastSmoke) {
          const baseFull = makeFullEvidence(params.artifact.artifactDigestHex, "1.0.0", params.profile);
          return transformFullEvidence ? transformFullEvidence(baseFull) : baseFull;
        }
        const smoke = makeFastSmokeEvidence(params.artifact.artifactDigestHex, "1.0.0");
        const frame = path.join(params.evidenceOutputDir, smoke.contactSheetPaths[0]!);
        await mkdir(path.dirname(frame), { recursive: true });
        const image = encodePngRgba({ width: 1280, height: 720, rgba: Buffer.alloc(1280 * 720 * 4, 255) });
        await writeFile(frame, image);
        const relative = path.relative(store.storeRoot, frame).split(path.sep).join("/");
        return {
          ...smoke,
          contactSheetPaths: [relative],
          assertions: smoke.assertions.map((a) => ({ ...a, screenshotPath: relative, screenshotSha256Hex: sha256Hex(image) })),
        };
      },
    };

    const orchestrator = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session,
      playtest,
    });

    const baseCmd = (id: string) => {
      const now = Date.now();
      return {
        commandId: id,
        projectId: project.projectId,
        workerEpoch: 1,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
      };
    };

    return {
      orchestrator,
      ledger,
      store,
      project,
      baseCmd,
      recordedPlaytestCalls,
      setFilesToTouch: (n: number) => {
        filesToTouch = n;
      },
      setExtraFileNamePrefix: (prefix: string) => {
        extraFileNamePrefix = prefix;
      },
      setFailNextFullPlaytest: (fail: boolean) => {
        failNextFullPlaytest = fail;
      },
      setOnPlaytestRun: (fn: typeof onPlaytestRun) => {
        onPlaytestRun = fn;
      },
      setTransformFullEvidence: (fn: typeof transformFullEvidence) => {
        transformFullEvidence = fn;
      },
      setCustomSessionEdit: (fn: typeof customSessionEdit) => {
        customSessionEdit = fn;
      },
    };
  }

  it("runs full_gate on v1, fast_tweak on follow-up micro-tweaks, escalates >3 files, and upgrades via runFullShipVerification", async () => {
    const h = await setupHarness();

    // v1: create ALWAYS uses full_gate even if fast_tweak requested
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create a sunny boat game",
      verificationTrack: "fast_tweak",
    });
    expect(v1.committed).toBe(true);
    expect(v1.verificationTrack).toBe("full_gate");
    expect(v1.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
    expect(v1.revision?.verificationTrack).toBe("full_gate");
    expect(v1.revision?.needsFullShipCheck).toBe(false);

    // v2: localized sky/speed tweak on verified parent -> fast_tweak!
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Warm up sky lighting and increase boat speed by 15%",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("fast_tweak");
    expect(v2.needsFullShipCheck).toBe(true);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(true);
    expect(v2.evidence?.verificationLevel).toBe("boot_smoke_only");
    expect(v2.revision?.verificationTrack).toBe("fast_tweak");
    expect(v2.revision?.needsFullShipCheck).toBe(true);

    // v3: consecutive localized HUD tweak still uses fast_tweak via SQLite gameplay_verified ancestor v1
    const v3 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v3"),
      kind: "edit",
      expectedRevision: 2,
      expectedCasVersion: 2,
      prompt: "Adjust HUD title font size and score text color",
    });
    expect(v3.committed).toBe(true);
    expect(v3.verificationTrack).toBe("fast_tweak");
    expect(v3.needsFullShipCheck).toBe(true);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(true);

    // On-demand full ship verification upgrades v3 cleanly to full_gate / needsFullShipCheck=false
    const shipCheck = await h.orchestrator.runFullShipVerification();
    expect(shipCheck.promotable).toBe(true);
    expect(shipCheck.reasons).toEqual([]);
    expect(shipCheck.evidence.verificationLevel).toBe("gameplay_verified");
    expect(shipCheck.revision.verificationTrack).toBe("full_gate");
    expect(shipCheck.revision.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // Calling runFullShipVerification again with skipIfAlreadyVerified avoids redundant browser run
    const callsBeforeSkip = h.recordedPlaytestCalls.length;
    const skipped = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true });
    expect(skipped.promotable).toBe(true);
    expect(skipped.alreadyFullVerified).toBe(true);
    expect(h.recordedPlaytestCalls.length).toBe(callsBeforeSkip);

    // v4: touching 4 files under auto escalates to full_gate even with a tweak prompt
    h.setFilesToTouch(4);
    const v4 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v4"),
      kind: "edit",
      expectedRevision: 3,
      expectedCasVersion: 3,
      prompt: "Adjust sky color palette",
    });
    expect(v4.committed).toBe(true);
    expect(v4.verificationTrack).toBe("full_gate");
    expect(v4.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // v5: explicit verificationTrack="full_gate" in options always forces full gate
    h.setFilesToTouch(1);
    const v5 = await h.orchestrator.execute(
      {
        ...h.baseCmd("cmd-v5"),
        kind: "edit",
        expectedRevision: 4,
        expectedCasVersion: 4,
        prompt: "Change HUD button color",
      },
      undefined,
      { verificationTrack: "full_gate" },
    );
    expect(v5.committed).toBe(true);
    expect(v5.verificationTrack).toBe("full_gate");
    expect(v5.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
  });

  it("blocks DB-level fast-track smoke commit on v1 even when caller sets allowFastTrackSmoke=true", async () => {
    const h = await setupHarness();
    const cmd = {
      ...h.baseCmd("cmd-v1-bypass"),
      kind: "create" as const,
      expectedRevision: 0 as const,
      expectedCasVersion: 0,
      prompt: "Initial build",
    };
    h.ledger.beginAttempt(cmd, "att-bypass");
    const snap = await h.store.snapshotSource(path.join(tempDirs.at(-1)!, "workspace"));
    const digest = "d".repeat(64);
    h.ledger.recordAttemptBuildCandidate({
      projectId: h.project.projectId,
      attemptId: "att-bypass",
      expectedWorkerEpoch: 1,
      sourceRev: snap.sourceRev,
      artifactDigestHex: digest,
      seed: 42,
      startSceneId: "cove-main",
    });

    const smokeEv = makeFastSmokeEvidence(digest, "1.0.0");
    expect(() =>
      h.ledger.commitVerifiedRevision({
        projectId: h.project.projectId,
        attemptId: "att-bypass",
        commandId: cmd.commandId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        expectedWorkerEpoch: 1,
        sourceRev: snap.sourceRev,
        artifactDigestHex: digest,
        artifactDigestLabel: hexToBase32Digest(digest),
        evidence: smokeEv,
        allowFastTrackSmoke: true,
        sessionSnapshot: {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "test",
          modelId: "test",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        },
        summary: "Attempted v1 smoke bypass",
      }),
    ).toThrow(PromotionGateError);
  });

  it("enforces consecutive fast-tweak drift cap (5) and cumulative changed-files drift cap (6) end-to-end", async () => {
    const h = await setupHarness();
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-drift-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create initial boat game",
    });
    expect(v1.committed).toBe(true);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 1)).toMatchObject({
      hasVerifiedAncestor: true,
      lastFullRevision: 1,
      consecutiveFastTweaks: 0,
    });

    // 5 consecutive fast tweaks (v2..v6) all succeed on fast_tweak
    for (let i = 1; i <= 5; i++) {
      const res = await h.orchestrator.execute({
        ...h.baseCmd(`cmd-drift-fast-${i}`),
        kind: "edit",
        expectedRevision: i,
        expectedCasVersion: i,
        prompt: `Adjust sky color brightness step ${i}`,
        verificationTrack: "fast_tweak",
      });
      expect(res.committed, `step ${i}`).toBe(true);
      expect(res.verificationTrack, `step ${i}`).toBe("fast_tweak");
      expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, i + 1)).toMatchObject({
        hasVerifiedAncestor: true,
        lastFullRevision: 1,
        consecutiveFastTweaks: i,
      });
    }

    // 6th consecutive tweak (v7) MUST escalate to full_gate even with explicit verificationTrack="fast_tweak"!
    const v7 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-drift-v7"),
      kind: "edit",
      expectedRevision: 6,
      expectedCasVersion: 6,
      prompt: "Adjust HUD text color",
      verificationTrack: "fast_tweak",
    });
    expect(v7.committed).toBe(true);
    expect(v7.verificationTrack).toBe("full_gate");
    expect(v7.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 7)).toMatchObject({
      hasVerifiedAncestor: true,
      lastFullRevision: 7,
      consecutiveFastTweaks: 0,
    });

    // Cumulative file drift > 6 across 3 turns (each <=3 files) escalates to full_gate on turn 3
    h.setFilesToTouch(3);
    h.setExtraFileNamePrefix("batchA");
    const v8 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v8"),
      kind: "edit",
      expectedRevision: 7,
      expectedCasVersion: 7,
      prompt: "Tweak sky palette A",
      verificationTrack: "fast_tweak",
    });
    expect(v8.verificationTrack).toBe("fast_tweak"); // 3 cumulative files

    h.setExtraFileNamePrefix("batchB");
    const v9 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v9"),
      kind: "edit",
      expectedRevision: 8,
      expectedCasVersion: 8,
      prompt: "Tweak sky palette B",
      verificationTrack: "fast_tweak",
    });
    expect(v9.verificationTrack).toBe("fast_tweak"); // 5 cumulative files (main + batchA-1,2 + batchB-1,2)

    h.setExtraFileNamePrefix("batchC");
    const v10 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v10"),
      kind: "edit",
      expectedRevision: 9,
      expectedCasVersion: 9,
      prompt: "Tweak sky palette C",
      verificationTrack: "fast_tweak",
    });
    expect(v10.verificationTrack).toBe("full_gate"); // 7 cumulative files > 6!
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
  });

  it("durably persists failed full ship checks, enforces publish guard, verifies sealed artifact before skip, and respects AbortSignal", async () => {
    const h = await setupHarness();
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-ship-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create boat game",
    });
    expect(v1.committed).toBe(true);

    // v2 fast tweak (boot_smoke_only)
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-ship-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Warm up sky lighting",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("fast_tweak");

    // Official publish refuses boot_smoke_only without explicit preview flag
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 2)).toThrow(PromotionGateError);

    // AbortSignal triggered after playtest.run must prevent SQLite mutation
    const abortCtrl = new AbortController();
    h.setOnPlaytestRun(() => {
      abortCtrl.abort();
    });
    await expect(
      h.orchestrator.runFullShipVerification({ signal: abortCtrl.signal }),
    ).rejects.toThrow(/cancelled/i);
    h.setOnPlaytestRun(undefined);
    const revAfterAbort = h.ledger.getRevision(h.project.projectId, 2)!;
    expect(revAfterAbort.evidenceId).toBe(v2.revision!.evidenceId);
    expect(revAfterAbort.needsFullShipCheck).toBe(true);

    // Failed full ship verification durably updates revision to failed evidence
    h.setFailNextFullPlaytest(true);
    const failedShip = await h.orchestrator.runFullShipVerification();
    expect(failedShip.promotable).toBe(false);
    expect(failedShip.evidence.verificationLevel).toBe("failed");
    expect(failedShip.revision.verificationTrack).toBe("full_gate");
    expect(failedShip.revision.needsFullShipCheck).toBe(true);
    const persistedAfterFail = h.ledger.getRevision(h.project.projectId, 2)!;
    expect(persistedAfterFail.evidenceId).toBe(failedShip.evidence.evidenceId);
    expect(h.ledger.getEvidence(persistedAfterFail.evidenceId)?.verificationLevel).toBe("failed");
    expect(h.ledger.getEvidence(persistedAfterFail.evidenceId)?.promotable).toBe(false);

    // Failed ship check blocks even allowPreviewPublish=true and blocks fast_tweak on top of v2!
    expect(() =>
      h.ledger.publishVerifiedRevision(h.project.projectId, 2, { allowPreviewPublish: true }),
    ).toThrow(PromotionGateError);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 2).hasVerifiedAncestor).toBe(false);

    // Re-running full ship check when passing upgrades v2 cleanly and unlocks official publish
    const passedShip = await h.orchestrator.runFullShipVerification();
    expect(passedShip.promotable).toBe(true);
    expect(passedShip.revision.needsFullShipCheck).toBe(false);
    expect(h.ledger.publishVerifiedRevision(h.project.projectId, 2).publishedRev).toBe(2);

    // Corrupting the cached artifact AND backing blobs causes skipIfAlreadyVerified to fail closed
    const v2Digest = passedShip.revision.artifactDigestHex;
    const artifactDir = path.join(h.store.artifactsDir, v2Digest);
    await writeFile(path.join(artifactDir, "files", "index.html"), "CORRUPTED", "utf8");
    await rm(path.join(h.store.storeRoot, "blobs"), { recursive: true, force: true });
    await expect(
      h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true }),
    ).rejects.toThrow();
  });

  it("uses unified optional asset tools without requiring an offline kit for Blank", () => {
    const threeBlank: ProjectMeta = {
      projectId: "proj-unified",
      name: "Unified 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-04T08:00:00.000Z",
    };
    const unified3d = buildSystemPrompt(threeBlank, "## Constraints", [], { toolSurface: "unified" });
    expect(unified3d).toContain('pressmake_verify (action: "playtest_candidate")');
    expect(unified3d).toContain('pressmake_asset (action: "generate_3d_model")');
    expect(unified3d).toContain('pressmake_asset (action: "process_3d_actor")');
    expect(unified3d).toContain('pressmake_asset (action: "resume_media")');
    expect(unified3d).toContain("Optional sources, only when authorized and available");
    expect(unified3d).not.toContain("materialize_art_kit");
    expect(unified3d).not.toContain("pressmake_playtest_candidate");
    expect(unified3d).not.toContain("pressmake_generate_3d_model");
    expect(unified3d).not.toContain("pressmake_process_3d_actor");
    expect(unified3d).not.toContain("pressmake_resume_media_operation");

    const phaser2d: ProjectMeta = {
      ...threeBlank,
      engineId: "phaser-2d",
      archetypeId: "custom-2d-runtime",
    };
    const unified2d = buildSystemPrompt(phaser2d, "## Constraints", [], { toolSurface: "unified" });
    expect(unified2d).toContain('pressmake_asset (action: "process_image")');
    expect(unified2d).toContain('pressmake_audio (action: "sfx")');
    expect(unified2d).not.toContain("pressmake_image_process");
    expect(unified2d).not.toContain("pressmake_generate_sfx");
  });

  it("forces full_gate when design-constraints probes change and blocks DB commitVerifiedRevision beyond drift limits", async () => {
    const h = await setupHarness();
    const baseDesign = {
      schemaVersion: 1,
      gameTitle: "Dual Track Demo",
      engineId: "phaser-2d",
      coreFantasy: "Sail fast",
      coreLoop: "Steer through rings",
      keyChoices: ["Boost vs turn"],
      lockedRules: [],
      visualDirection: {
        palette: ["#0ea5e9", "#f4a261"],
        camera: "Top-down",
        readabilityHierarchy: ["Boat", "Rings"],
        uiSafeZones: "Top bar",
      },
      audioDirection: { mood: "Sunny" },
      experienceProbe: {
        action: "Press Space to boost",
        expected: "Boat speeds up",
        desktop: [{ type: "key", code: "Space", holdMs: 100 }],
        mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
      },
    };
    const wsDir = path.join(tempDirs.at(-1)!, "workspace");
    await writeFile(path.join(wsDir, "design-constraints.json"), JSON.stringify(baseDesign, null, 2), "utf8");

    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-probe-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create boat game",
    });
    expect(v1.committed).toBe(true);

    // Mutate experienceProbe while requesting fast_tweak -> MUST force full_gate!
    h.setCustomSessionEdit(async (workDir, count) => {
      await writeFile(path.join(workDir, "src", "main.ts"), `export const color = 'probe-${count}';\n`, "utf8");
      await writeFile(
        path.join(workDir, "design-constraints.json"),
        JSON.stringify(
          {
            ...baseDesign,
            experienceProbe: {
              ...baseDesign.experienceProbe,
              action: "Hold ArrowRight to steer hard",
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    });
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-probe-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Adjust sky color",
      verificationTrack: "fast_tweak",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("full_gate");
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // Reach five cumulative files, then add two more in a direct DB commit without a caller count.
    h.setCustomSessionEdit(undefined);
    h.setFilesToTouch(3);
    for (let revision = 2; revision <= 3; revision++) {
      h.setExtraFileNamePrefix(`drift-${revision}`);
      const fast = await h.orchestrator.execute({
        ...h.baseCmd(`cmd-probe-drift-${revision}`),
        kind: "edit",
        expectedRevision: revision,
        expectedCasVersion: revision,
        prompt: "Adjust sky color",
        verificationTrack: "fast_tweak",
      });
      expect(fast.verificationTrack).toBe("fast_tweak");
    }
    await writeFile(path.join(wsDir, "src", "last-a.css"), ":root {}\n");
    await writeFile(path.join(wsDir, "src", "last-b.css"), ":root {}\n");
    const cmdBypass = {
      ...h.baseCmd("cmd-cum-bypass"),
      kind: "edit" as const,
      expectedRevision: 4,
      expectedCasVersion: 4,
      prompt: "Tweak color",
    };
    h.ledger.beginAttempt(cmdBypass, "att-cum-bypass");
    const snap = await h.store.snapshotSource(wsDir);
    const digest = "e".repeat(64);
    h.ledger.recordAttemptBuildCandidate({
      projectId: h.project.projectId,
      attemptId: "att-cum-bypass",
      expectedWorkerEpoch: 1,
      sourceRev: snap.sourceRev,
      artifactDigestHex: digest,
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(() =>
      h.ledger.commitVerifiedRevision({
        projectId: h.project.projectId,
        attemptId: "att-cum-bypass",
        commandId: cmdBypass.commandId,
        expectedRevision: 4,
        expectedCasVersion: 4,
        expectedWorkerEpoch: 1,
        sourceRev: snap.sourceRev,
        artifactDigestHex: digest,
        artifactDigestLabel: hexToBase32Digest(digest),
        evidence: makeFastSmokeEvidence(digest, "1.0.0"),
        allowFastTrackSmoke: true,
        sessionSnapshot: {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "test",
          modelId: "test",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        },
        summary: "Bypass attempt over cumulative file drift cap",
      }),
    ).toThrow(/changed source file budget/);
  });

  it("enforces visual-review-v2 formal publish and full ship gate while allowing draft preview", async () => {
    const h = await setupHarness({ visualGateMode: "visual-review-v2" });

    let frameRelPath = "";
    const framePng = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
    h.setOnPlaytestRun(async ({ evidenceOutputDir }) => {
      const frameAbsPath = path.join(evidenceOutputDir, "frames", "visual-review-desktop-01.png");
      await mkdir(path.dirname(frameAbsPath), { recursive: true });
      await writeFile(frameAbsPath, framePng);
      frameRelPath = path.relative(h.store.storeRoot, frameAbsPath).split(path.sep).join("/");
    });
    const frameSha = sha256Hex(framePng);

    const makeManifest = (digestHex: string) => ({
      schemaVersion: 2 as const,
      artifactDigestHex: digestHex,
      seed: 42,
      backend: "webgl2" as const,
      viewport: { id: "desktop" as const, width: 1280, height: 720, dpr: 1 },
      exposure: 1,
      qualityTier: "default",
      inputTraceDigest: sha256Hex("seed=42"),
      frames: [
        {
          id: "desktop-hud-playing",
          kind: "hud_frame" as const,
          tick: 12,
          timestampMs: 420,
          relPath: frameRelPath,
          sha256Hex: frameSha,
        },
      ],
      createdAt: new Date().toISOString(),
    });

    const makePassingVerdict = (digestHex: string, manifestHash: string) => ({
      reviewVersion: 1 as const,
      artifactDigestHex: digestHex,
      evidenceManifestHash: manifestHash,
      reviewerModelId: "blind-critic-v2",
      blindIsolationVerified: true,
      dimensionScores: [
        { dimension: "composition_spatial_depth" as const, score: 86, rationale: "Clear layout." },
        { dimension: "geometry_proportion" as const, score: 85, rationale: "Crisp shapes." },
        { dimension: "lighting_pbr_reflections" as const, score: 86, rationale: "Balanced light." },
        { dimension: "atmosphere_color_cohesion" as const, score: 87, rationale: "Cohesive palette." },
        { dimension: "motion_camera_craft" as const, score: 85, rationale: "Steady camera." },
        { dimension: "gameplay_readability" as const, score: 87, rationale: "Readable goals." },
      ],
      overallScore: 86,
      minCriticalScore: 85,
      defects: [],
      unmetUserRequirements: [],
      confidence: 0.94,
      decision: "visual_passed" as const,
      reviewedAtIso: new Date().toISOString(),
    });

    // 1. Initial playable draft commits under visual-review-v2 with pending_visual_review
    h.setTransformFullEvidence((ev) => ({
      ...ev,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "pending_visual_review",
      visualReviewEvidence: makeManifest(ev.artifactDigestHex),
    }));
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v2-create"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create original visual-review-v2 game",
    });
    expect(v1.committed).toBe(true);
    expect(v1.revision?.revision).toBe(1);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.previewRev).toBe(1);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBeNull();

    // 2. Preview and creator distribution stay allowed, while default formal visual publish rejects
    expect(
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { allowPreviewPublish: true }).revision,
    ).toBe(1);
    expect(
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }).revision,
    ).toBe(1);
    expect(() => h.ledger.assertRevisionPublishable(h.project.projectId, 1)).toThrow(PromotionGateError);
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 1)).toThrow(/visual_passed/);
    expect(
      () =>
        h.ledger.assertRevisionPublishable(h.project.projectId, 1, {
          purpose: "unknown_mode" as never,
        }),
    ).toThrow(PromotionGateError);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBeNull();

    // 3. Full ship verification (skipIfAlreadyVerified) reuses complete pending evidence with 0 new playtests and no auto-publish
    const callsBeforeSkip = h.recordedPlaytestCalls.length;
    const reusedShip = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true });
    expect(reusedShip.promotable).toBe(true);
    expect(reusedShip.alreadyFullVerified).toBe(true);
    expect(h.recordedPlaytestCalls.length).toBe(callsBeforeSkip);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBeNull();

    // 4. Digest-mismatched visualReviewEvidence MUST fail independently, without writing publishedRev
    h.setTransformFullEvidence((ev) => ({
      ...ev,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "visual_passed",
      visualReviewEvidence: makeManifest("0".repeat(64)),
    }));
    await expect(h.orchestrator.runFullShipVerification()).rejects.toThrow(/artifactDigestHex/);
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 1)).toThrow(PromotionGateError);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBeNull();

    // A fresh check cannot supply the previous run's real, byte-identical frame path.
    const previousManifest = reusedShip.evidence.visualReviewEvidence!;
    h.setTransformFullEvidence((ev) => ({
      ...ev, visualGateMode: "visual-review-v2", visualDeliveryStatus: "pending_visual_review",
      visualReviewEvidence: previousManifest,
    }));
    const staleFrames = await h.orchestrator.runFullShipVerification();
    expect(staleFrames.promotable).toBe(false);
    expect(staleFrames.reasons.join(" ")).toContain("outside this attempt");

    // A single-manifest engine cannot bypass the frame check by dropping every manifest.
    h.setTransformFullEvidence((ev) => ({
      ...ev, visualGateMode: "visual-review-v2", visualDeliveryStatus: "pending_visual_review",
    }));
    const missing = await h.orchestrator.runFullShipVerification();
    expect(missing.promotable).toBe(false);
    expect(missing.reasons).toContain("Missing visual review evidence manifest");
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 1, {
      purpose: "creator_distribution",
    })).toThrow(PromotionGateError);

    // 4b. Forged visual_passed status string WITHOUT a bound verdict MUST fail full ship check & formal publish
    h.setTransformFullEvidence((ev) => ({
      ...ev,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "visual_passed",
      visualReviewEvidence: makeManifest(ev.artifactDigestHex),
    }));
    const forgedShip = await h.orchestrator.runFullShipVerification();
    expect(forgedShip.promotable).toBe(false);
    expect(forgedShip.reasons.join(" ")).toContain("visualCriticVerdict");
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 1)).toThrow(PromotionGateError);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBeNull();

    // 5. Digest-matching, manifest-bound visual_passed verdict unlocks full ship check and formal publication
    h.setTransformFullEvidence((ev) => {
      const manifest = makeManifest(ev.artifactDigestHex);
      const { contentHash } = computeVisualReviewManifestHashes(manifest);
      return {
        ...ev,
        visualGateMode: "visual-review-v2",
        playabilityStatus: "verified",
        visualDeliveryStatus: "visual_passed",
        visualReviewEvidence: manifest,
        visualCriticVerdict: makePassingVerdict(ev.artifactDigestHex, contentHash),
      };
    });
    const passedShip = await h.orchestrator.runFullShipVerification();
    expect(passedShip.promotable).toBe(true);
    expect(passedShip.revision.needsFullShipCheck).toBe(false);
    const published = h.ledger.publishVerifiedRevision(h.project.projectId, 1);
    expect(published.publishedRev).toBe(1);
    expect(h.ledger.getProject(h.project.projectId)!.pointers.publishedRev).toBe(1);
  });

  it("recovers v5-style failed ship verification, enforces same-manifest verdict preservation, and blocks tampered/deleted/symlinked frames even without verdict or with score 77", async () => {
    const h = await setupHarness({ visualGateMode: "visual-review-v2" });

    const pngA = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(150) });
    const pngB = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(210) });
    let activePng = pngA;
    let frameSeq = 0;
    const writeFrameForRun = async (png: Buffer, outputDir = h.store.storeRoot) => {
      frameSeq += 1;
      const absPath = path.join(outputDir, "frames", `ship-run-${frameSeq}.png`);
      const relPath = path.relative(h.store.storeRoot, absPath).split(path.sep).join("/");
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, png);
      return { relPath, absPath, sha: sha256Hex(png) };
    };

    let currentFrame = await writeFrameForRun(activePng);
    const makeManifest = (digestHex: string, frame = currentFrame) => ({
      schemaVersion: 2 as const,
      artifactDigestHex: digestHex,
      seed: 42,
      backend: "webgl2" as const,
      viewport: { id: "desktop" as const, width: 1280, height: 720, dpr: 1 },
      exposure: 1,
      qualityTier: "default",
      inputTraceDigest: sha256Hex("seed=42"),
      frames: [
        {
          id: "desktop-hud-playing",
          kind: "hud_frame" as const,
          tick: 12,
          timestampMs: 420,
          relPath: frame.relPath,
          sha256Hex: frame.sha,
        },
      ],
      createdAt: "2026-12-16T00:00:00.000Z",
    });

    const makeVerdict = (
      digestHex: string,
      manifestHash: string,
      score: number,
      decision: "visual_passed" | "needs_targeted_refinement",
      defectCount = 0,
    ) => ({
      reviewVersion: 1 as const,
      artifactDigestHex: digestHex,
      evidenceManifestHash: manifestHash,
      reviewerModelId: "blind-critic-v2",
      blindIsolationVerified: true,
      dimensionScores: [
        { dimension: "composition_spatial_depth" as const, score, rationale: "Depth check." },
        { dimension: "geometry_proportion" as const, score, rationale: "Proportion check." },
        { dimension: "lighting_pbr_reflections" as const, score, rationale: "Lighting check." },
        { dimension: "atmosphere_color_cohesion" as const, score, rationale: "Color check." },
        { dimension: "motion_camera_craft" as const, score, rationale: "Camera check." },
        { dimension: "gameplay_readability" as const, score, rationale: "Readability check." },
      ],
      overallScore: score,
      minCriticalScore: score,
      defects: Array.from({ length: defectCount }, (_, idx) => ({
        defectId: `def-${idx + 1}`,
        severity: "minor" as const,
        dimension: "lighting_pbr_reflections" as const,
        frameIds: ["desktop-hud-playing"],
        regionHint: `Region ${idx + 1}`,
        observedProblem: `Suggestion ${idx + 1}`,
        targetSlotOrModule: "src/render.ts",
        reproducibleCheck: `Inspect suggestion ${idx + 1}`,
      })),
      unmetUserRequirements: [],
      confidence: 0.91,
      decision,
      reviewedAtIso: "2026-12-16T00:00:00.000Z",
    });

    let attachDuringPlaytest: (() => void) | undefined;
    let freshDowngrade = false;
    h.setOnPlaytestRun(async ({ evidenceOutputDir }) => {
      currentFrame = await writeFrameForRun(activePng, evidenceOutputDir);
      attachDuringPlaytest?.();
    });
    h.setTransformFullEvidence((ev) => ({
      ...ev,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: freshDowngrade ? "visual_needs_refinement" : "pending_visual_review",
      visualReviewEvidence: makeManifest(ev.artifactDigestHex, currentFrame),
    }));

    // 1. Commit v1 with pending visual review
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v5-rec-1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create visual-review-v2 game",
    });
    expect(v1.committed).toBe(true);
    const rev1 = h.ledger.getRevision(h.project.projectId, 1)!;
    const rev1Ev = h.ledger.getEvidence(rev1.evidenceId)!;
    const { contentHash: hashA } = computeVisualReviewManifestHashes(rev1Ev.visualReviewEvidence!);

    // The machine checks must observe this exact blind verdict, including
    // when its frame observations reverse a previous lighting decision.
    const checks = vi.spyOn(h.ledger, "creationMachineChecks").mockImplementation((_project, _rev, ev) => ({
      check: { revision: _rev, artifactDigestHex: ev.artifactDigestHex },
      gaps: ev.visualCriticVerdict?.overallScore === 87 ? ["Lighting pending (mobile)"] : [],
    }));
    const attach = (score: number, digest = rev1.artifactDigestHex) => h.ledger.attachVisualCriticVerdict({
      projectId: h.project.projectId, revision: 1, expectedCasVersion: 1,
      expectedArtifactDigestHex: rev1.artifactDigestHex, verdict: makeVerdict(digest, hashA, score, "visual_passed"),
    });
    try {
      expect(attach(87).evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
      expect(attach(88).evidence.visualDeliveryStatus).toBe("visual_passed");
      const latest = attach(87);
      expect(latest.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
      expect(() => attach(88, sha256Hex("other artifact"))).toThrow(PromotionGateError);
      expect(h.ledger.getRevision(h.project.projectId, 1)!.evidenceId).toBe(latest.evidence.evidenceId);
    } finally {
      checks.mockRestore();
    }

    const covered = (sourceRev: string, expectedEvidenceId: string, digest = rev1Ev.visualReviewEvidence!.frames[0]!.sha256Hex) =>
      h.ledger.attachVisualCriticVerdict({
        projectId: h.project.projectId, revision: 1, expectedCasVersion: 1, expectedEvidenceId,
        expectedArtifactDigestHex: rev1.artifactDigestHex,
        verdict: { ...makeVerdict(rev1.artifactDigestHex, hashA, 88, "visual_passed"),
          coverage: { sourceRev, intentDigestHex: sha256Hex("goal"), items: [{
            id: "goal", sourceId: "brief", kind: "subject", quote: "sky", status: "seen",
            observation: "Dark sky", frames: ["Frame 1"], digests: [digest],
          }] } },
      });
    const head = h.ledger.getRevision(h.project.projectId, 1)!;
    expect(() => covered(sha256Hex("other source"), head.evidenceId)).toThrow(/sourceRev/);
    expect(() => covered(head.sourceRev, head.evidenceId, sha256Hex("unknown image"))).toThrow(/observation/);
    const signed = covered(head.sourceRev, head.evidenceId);
    expect(() => covered(head.sourceRev, head.evidenceId)).toThrow(/changed during review/);
    expect(h.ledger.getVerifiedVisualCriticEvidenceForDigest(h.project.projectId,
      rev1.artifactDigestHex, head.sourceRev)?.verdict.coverage?.sourceRev).toBe(head.sourceRev);
    expect(h.ledger.getVerifiedVisualCriticEvidenceForDigest(h.project.projectId,
      rev1.artifactDigestHex, sha256Hex("different source"))?.evidence.evidenceId).not.toBe(signed.evidence.evidenceId);

    // 2. Attach an 86-score visual_passed verdict first -> fresh ship check with SAME frames preserves 86!
    const attached86 = h.ledger.attachVisualCriticVerdict({
      projectId: h.project.projectId,
      revision: 1,
      expectedCasVersion: 1,
      expectedArtifactDigestHex: rev1.artifactDigestHex,
      verdict: makeVerdict(rev1.artifactDigestHex, hashA, 86, "visual_passed"),
    });
    expect(attached86.evidence.visualDeliveryStatus).toBe("visual_passed");

    const shipPreserves86 = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: false });
    expect(shipPreserves86.promotable).toBe(true);
    expect(shipPreserves86.evidence.visualCriticVerdict?.overallScore).toBe(86);
    expect(shipPreserves86.evidence.visualDeliveryStatus).toBe("visual_passed");
    expect(h.ledger.getCurrentShipEvidence(rev1)).toBeNull();
    expect(h.ledger.getCurrentShipEvidence({ ...shipPreserves86.revision, projectId: "foreign" })).toBeNull();

    freshDowngrade = true;
    const downgraded = await h.orchestrator.runFullShipVerification();
    expect(downgraded.promotable).toBe(true);
    expect(downgraded.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
    expect(() => h.ledger.assertRevisionPublishable(h.project.projectId, 1)).toThrow(PromotionGateError);
    freshDowngrade = false;

    // 3. Attach a newer 77-score verdict with 5 suggestions on top of v1:
    //    MUST NOT be masked by the earlier 86-score pass in immutable history!
    const attach77 = () => h.ledger.attachVisualCriticVerdict({
      projectId: h.project.projectId,
      revision: 1,
      expectedCasVersion: 1,
      expectedArtifactDigestHex: rev1.artifactDigestHex,
      verdict: makeVerdict(rev1.artifactDigestHex, hashA, 77, "needs_targeted_refinement", 5),
    });
    attachDuringPlaytest = attach77;
    const shipPreserves77 = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: false });
    attachDuringPlaytest = undefined;
    expect(shipPreserves77.promotable).toBe(true);
    expect(shipPreserves77.evidence.visualCriticVerdict?.overallScore).toBe(77);
    expect(shipPreserves77.evidence.visualCriticVerdict?.defects).toHaveLength(5);
    expect(shipPreserves77.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");

    // A verdict written after the read but before SQLite persistence must win the pointer race.
    const saveBundle = h.store.saveEvidenceBundle.bind(h.store);
    const saveSpy = vi.spyOn(h.store, "saveEvidenceBundle").mockImplementationOnce(async (bundle) => {
      const saved = await saveBundle(bundle);
      attach77();
      return saved;
    });
    try {
      await expect(h.orchestrator.runFullShipVerification()).rejects.toThrow(/evidence changed/);
      expect(h.ledger.getRevision(h.project.projectId, 1)!.evidenceId).not.toBe(shipPreserves77.revision.evidenceId);
    } finally {
      saveSpy.mockRestore();
    }

    // 4. Construct v5-style failed ship check row under lease (playabilityStatus="verified" but verificationLevel="failed")
    const preFailEvidence = h.ledger.getEvidence(h.ledger.getRevision(h.project.projectId, 1)!.evidenceId)!;
    const lease = h.ledger.acquireMaintenanceLease(h.project.projectId);
    const failedEvId = `ev-v5-fail-${Date.now()}`;
    try {
      h.ledger.recordFailedShipVerification({
        projectId: h.project.projectId,
        revision: 1,
        evidence: {
          ...preFailEvidence,
          evidenceId: failedEvId,
          playabilityStatus: "verified",
          verificationLevel: "failed",
          promotable: false,
          needsFullShipCheck: true,
        },
        lease,
      });
    } finally {
      h.ledger.releaseMaintenanceLease(h.project.projectId, lease.leaseId);
    }
    const failedRev = h.ledger.getRevision(h.project.projectId, 1)!;
    expect(failedRev.evidenceId).toBe(failedEvId);
    expect(failedRev.needsFullShipCheck).toBe(true);
    expect(() =>
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }),
    ).toThrow(PromotionGateError);

    // Re-run ship check on failed v5-style revision -> recovers cleanly in place!
    const casBeforeRecover = h.ledger.getProject(h.project.projectId)!.pointers.casVersion;
    const recoveredShip = await h.orchestrator.runFullShipVerification();
    expect(recoveredShip.promotable).toBe(true);
    expect(recoveredShip.revision.revision).toBe(1);
    expect(recoveredShip.revision.needsFullShipCheck).toBe(false);
    expect(recoveredShip.revision.evidenceId).not.toBe(failedEvId);
    expect(h.ledger.getEvidence(failedEvId)?.verificationLevel).toBe("failed"); // immutable failed row preserved
    expect(h.ledger.listRevisions(h.project.projectId)).toHaveLength(1); // no v2 created
    expect(h.ledger.getProject(h.project.projectId)!.pointers.casVersion).toBe(casBeforeRecover);
    expect(recoveredShip.evidence.visualCriticVerdict?.overallScore).toBe(77);
    expect(recoveredShip.evidence.visualCriticVerdict?.defects).toHaveLength(5);
    expect(recoveredShip.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
    expect(
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }).revision,
    ).toBe(1);
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 1)).toThrow(/visual_passed/);

    // 5. Physical file integrity on 77-score (low score) evidence: tamper bytes -> blocks skip and direct full writes. Creator boot does not consume critic frames.
    const lowScoreFrameAbs = path.join(h.store.storeRoot, recoveredShip.evidence.visualReviewEvidence!.frames[0]!.relPath);
    const originalLowScoreBytes = await readFile(lowScoreFrameAbs);
    await writeFile(lowScoreFrameAbs, Buffer.from("TAMPERED_BYTES"));
    expect(() =>
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }),
    ).not.toThrow();
    const badLease = h.ledger.acquireMaintenanceLease(h.project.projectId);
    try {
      expect(() =>
        h.ledger.recordFullShipVerification({
          projectId: h.project.projectId,
          revision: 1,
          evidence: { ...recoveredShip.evidence, evidenceId: "ev-tampered-77" },
          seed: 42,
          startSceneId: "cove-main",
          lease: badLease,
        }),
      ).toThrow(PromotionGateError);
    } finally {
      h.ledger.releaseMaintenanceLease(h.project.projectId, badLease.leaseId);
    }
    const callsBeforeTamperSkip = h.recordedPlaytestCalls.length;
    const rerunAfterTamper = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true });
    expect(rerunAfterTamper.promotable).toBe(true);
    expect(rerunAfterTamper.alreadyFullVerified).toBeUndefined();
    expect(h.recordedPlaytestCalls.length).toBe(callsBeforeTamperSkip + 1);
    // Old tampered frame prevented old verdict carry-forward -> fresh evidence stays pending!
    expect(rerunAfterTamper.evidence.visualCriticVerdict).toBeUndefined();
    expect(rerunAfterTamper.evidence.visualDeliveryStatus).toBe("pending_visual_review");
    await writeFile(lowScoreFrameAbs, originalLowScoreBytes);

    // 6. Changed frame pixels (pngB): fresh frames are valid with a DIFFERENT manifest hash ->
    //    never transplant old 86 or 77 verdict onto different frames; keep pending!
    expect(attach77().evidence.visualCriticVerdict?.overallScore).toBe(77);
    activePng = pngB;
    const changedFramesShip = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: false });
    expect(changedFramesShip.promotable).toBe(true);
    expect(changedFramesShip.evidence.visualCriticVerdict).toBeUndefined();
    expect(changedFramesShip.evidence.visualDeliveryStatus).toBe("pending_visual_review");

    // 7. Physical file integrity on NO-VERDICT (pending) evidence: delete & symlink block full verification only.
    const pendingFrameAbs = path.join(h.store.storeRoot, changedFramesShip.evidence.visualReviewEvidence!.frames[0]!.relPath);
    await unlink(pendingFrameAbs);
    expect(() =>
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }),
    ).not.toThrow();

    // Replace deleted frame with symlink pointing to another valid file -> full verification must still reject it.
    const externalCopy = path.join(h.store.storeRoot, "frames", "symlink-target.png");
    await writeFile(externalCopy, pngB);
    await symlink(externalCopy, pendingFrameAbs);
    expect(() =>
      h.ledger.assertRevisionPublishable(h.project.projectId, 1, { purpose: "creator_distribution" }),
    ).not.toThrow();
    const symLease = h.ledger.acquireMaintenanceLease(h.project.projectId);
    try {
      expect(() =>
        h.ledger.recordFullShipVerification({
          projectId: h.project.projectId,
          revision: 1,
          evidence: { ...changedFramesShip.evidence, evidenceId: "ev-symlink-pending" },
          seed: 42,
          startSceneId: "cove-main",
          lease: symLease,
        }),
      ).toThrow(PromotionGateError);
    } finally {
      h.ledger.releaseMaintenanceLease(h.project.projectId, symLease.leaseId);
    }
    const callsBeforeSymSkip = h.recordedPlaytestCalls.length;
    const rerunAfterSymlink = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true });
    expect(rerunAfterSymlink.promotable).toBe(true);
    expect(rerunAfterSymlink.alreadyFullVerified).toBeUndefined();
    expect(h.recordedPlaytestCalls.length).toBe(callsBeforeSymSkip + 1);
  });
});
