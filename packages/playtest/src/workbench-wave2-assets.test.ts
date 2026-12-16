import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader, createWorkbenchContextOptions } from "./workbench-dist-fixture.js";

const workbenchDist = createBuiltWorkbenchDistLoader();

type Request = {
  projectId: string; projectSessionId: string; idempotencyKey?: string; operationId?: string;
  durationSec?: number; query?: string; prompt?: string; expectedRevision?: number; expectedCasVersion?: number; turnToken?: string; assetProfile?: string;
};
type Fixture = {
  projectId: string;
  session: string;
  calls: Array<{ kind: string; request: Request; savedId?: string | null }>;
  release: Record<string, () => void>;
};
interface FixtureWindow extends Window {
  fixture: Fixture;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    setActiveTab(tab: "assets"): void;
    syncFromHost(): Promise<unknown>;
  };
}

it("scopes Wave 2 asset controls, stored operation IDs and delayed responses to the current project", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage(createWorkbenchContextOptions({ viewport: { width: 1400, height: 920 }, locale: "zh-CN" }));
    page.setDefaultTimeout(4500);
    const origin = "http://127.0.0.1:42991";
    const previewOrigin = "http://game.fixture";
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === previewOrigin) return route.fulfill({ body: "<!doctype html><title>Fixture game</title>", contentType: "text/html" });
      if (url.origin !== origin) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });
    await page.addInitScript(({ previewOrigin }) => {
      const fixture: Fixture = { projectId: "project-a", session: "session-a", calls: [], release: {} };
      const snapshot = () => ({
        projectSessionId: fixture.session, workspaceDir: `/fixture/${fixture.session}`,
        project: { projectId: fixture.projectId, name: fixture.projectId, engineId: "three-3d", skeletonId: "skyward-drift" },
        pointers: { previewRev: 2, casVersion: 5, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: 5 }, bootstrapState: "ready", config: null, assetsManifest: null,
        constraints: null, preview: null, revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
      });
      const wait = (key: string): Promise<void> => new Promise((resolve) => { fixture.release[key] = resolve; });
      const audioResult = (model: string) => ({
        outcome: "completed", provider: "fixture-audio", model, mediaType: "audio/wav",
        bytesBase64: "UklGRg==", sampleRate: 22050, durationSec: 1, costUsd: 0,
      });
      const generateAudio = (kind: string) => async (request: Request) => {
        const savedId = localStorage.getItem(`pressmake.media-operation.${request.projectId}.${kind}`);
        fixture.calls.push({ kind, request, savedId });
        await wait(kind);
        return audioResult(request.projectSessionId);
      };
      Object.assign(window, { fixture, pressmakeDesktop: {
        setWindowTheme: async () => ({}), onStudioEvent() {}, getDesktopInfo: async () => null,
        getAiSettings: async () => ({ activeEngine: "pi-byok", byok: {}, codex: {}, claudeCode: {} }),
        getByokPresets: async () => [], listConfiguredProviders: async () => ["voxa3d", "tripo"], listEngineCatalog: async () => [],
        listManagedProjects: async () => [], getProjectStorageStats: async () => null,
        listProjectSkills: async () => [], getChatHistory: async () => ({ items: [] }),
        getProjectState: async () => snapshot(),
        listWorkspaceFiles: async () => ["assets/loose.jpg", "assets/loose.webp"].map((path) => ({ path, kind: "image", bytes: 123, editable: false })),
        readWorkspaceMediaAsset: async ({ relPath }: { relPath: string }) => ({ path: relPath, kind: "image", bytes: 123 }),
        startPreview: async () => ({
          projectSessionId: fixture.session, baseUrl: previewOrigin + "/", origin: previewOrigin,
          bridgeNonce: "", revision: 2, seed: 1, sceneId: "main",
        }),
        generateSfxAsset: generateAudio("sfx"),
        generateMusicAsset: generateAudio("music"),
        generateModel3dAsset: async (request: Request) => {
          const savedId = localStorage.getItem(`pressmake.media-operation.${request.projectId}.model3d`);
          fixture.calls.push({ kind: "model3d", request, savedId });
          await wait("model3d");
          return { outcome: "completed", provider: "stale-3d", model: "fixture", bytes: 24, glbBase64: "AQIDBA==",
            readiness: { status: "source-only", profile: request.assetProfile, issues: ["missing-humanoid-rig"], actual: { triangles: 240, bytes: 24 } } };
        },
        resumeMediaOperation: async (request: Request) => {
          fixture.calls.push({ kind: "resume", request });
          return { kind: "music", operationId: request.operationId, result: audioResult("recovered-by-id") };
        },
        convertBlendToGlb: async (request: Request) => {
          fixture.calls.push({ kind: "convert", request });
          await wait("convert");
          return { committed: true, revision: { revision: 3 }, assetResult: { outputPath: "assets/stale.glb" } };
        },
      } });
    }, { previewOrigin });
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(async () => {
      const ui = (window as unknown as FixtureWindow).__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      await ui.syncFromHost();
      ui.setActiveTab("assets");
    });
    const button = (id: string) => page.locator(`#${id}`);
    const calls = () => page.evaluate(() => (window as unknown as FixtureWindow).fixture.calls);
    const waits = () => page.evaluate(() => Object.keys((window as unknown as FixtureWindow).fixture.release).sort());
    const release = (...keys: string[]) => page.evaluate((list) => {
      const fixture = (window as unknown as FixtureWindow).fixture;
      for (const key of list) {
        fixture.release[key]?.();
        delete fixture.release[key];
      }
    }, keys);
    const switchProject = (projectId: string, session: string) => page.evaluate(async ([id, sessionId]) => {
      const w = window as unknown as FixtureWindow;
      w.fixture.projectId = id!;
      w.fixture.session = sessionId!;
      await w.__PM_WORKBENCH_TEST__.syncFromHost();
    }, [projectId, session]);
    const openAudioTab = async () => {
      await page.locator('[data-assets-cat="audio"]').click();
      await page.locator('#audio-studio-subtabs [data-audio-mode="ai-audio"]').click();
      const advOpen = await page.locator("#ai-audio-adv-params").evaluate((el: HTMLDetailsElement) => el.open);
      if (!advOpen) await page.locator("#ai-audio-adv-params > summary").click();
    };
    const open3dPopover = async (triggerId: string, popoverId: string) => {
      if (await button(popoverId).isHidden()) {
        await button(triggerId).click();
        await button(popoverId).waitFor({ state: "visible" });
      }
    };

    // Enter Audio Studio via the real Audio tab and verify duration bounds + validation
    await openAudioTab();
    const duration = button("ai-audio-duration-input");
    expect(await duration.inputValue()).toBe("2.5");
    expect(await duration.getAttribute("max")).toBe("30");
    const kind = button("ai-audio-kind-select");
    await kind.selectOption("music");
    expect(await duration.inputValue()).toBe("10");
    expect(await duration.getAttribute("min")).toBe("3");
    expect(await duration.getAttribute("max")).toBe("180");
    await kind.selectOption("sfx");
    expect(await duration.inputValue()).toBe("2.5");
    expect(await duration.getAttribute("min")).toBe("0.5");
    await kind.selectOption("music");
    await button("ai-audio-prompt-input").fill("music A");
    await duration.fill("181");
    await button("btn-ai-audio-generate").click();
    expect(await calls()).toHaveLength(0);
    await duration.fill("10");
    await button("btn-ai-audio-generate").click();

    // Check All Assets view for loose workspace images & zero nested labels, and confirm removed legacy library tab
    await page.locator('[data-assets-cat="all"]').click();
    await expect.poll(() => page.getByRole("button", { name: "工坊处理" }).count()).toBe(2);
    expect(await page.locator("#assets-ai-audio-section label label, #assets-ai-3d-section label label").count()).toBe(0);
    expect(await page.locator('[data-assets-cat="library"]').count()).toBe(0);
    expect(await page.locator("#assets-library-section").count()).toBe(0);

    // Enter 3D Studio via the real 3D tab and verify engine menu, prompt budget, generation & import popover
    await page.locator('[data-assets-cat="model3d"]').click();
    await open3dPopover("ai-3d-cap-badge", "studio3d-engine-popover");
    const cloudEngineOpt = page.locator('#studio3d-engine-options [role="menuitemradio"][data-engine-option="cloud"]');
    await cloudEngineOpt.waitFor({ state: "visible" });
    expect(await cloudEngineOpt.getAttribute("aria-checked")).toBe("true");
    await page.keyboard.press("Escape");

    const meshPrompt = button("ai-3d-prompt-input");
    await meshPrompt.fill("x".repeat(2001));
    await expect.poll(() => button("ai-3d-prompt-limit").isVisible()).toBe(true);
    const limitText = (await button("ai-3d-prompt-limit").textContent()) ?? "";
    const limitMatch = /^2001\/(\d+)/.exec(limitText);
    expect(limitMatch).not.toBeNull();
    const maxBudget = Number(limitMatch![1]);
    expect(maxBudget).toBeGreaterThan(0);
    expect(maxBudget).toBeLessThanOrEqual(2000);
    expect(limitText).not.toContain("Voxa");
    expect(await meshPrompt.getAttribute("aria-invalid")).toBe("true");
    expect(await button("btn-ai-3d-generate").isDisabled()).toBe(true);
    expect((await calls()).some((x) => x.kind === "model3d")).toBe(false);

    const exactBudgetPrompt = "x".repeat(maxBudget - 1) + "Z";
    await meshPrompt.fill(exactBudgetPrompt);
    expect(await button("btn-ai-3d-generate").isEnabled()).toBe(true);
    await button("btn-ai-3d-generate").click();

    await open3dPopover("btn-studio3d-import-local", "studio3d-import-popover");
    await button("blender-input-path").fill("assets/input.blend");
    await button("blender-output-path").fill("assets/output.glb");
    await button("btn-blender-convert").click();
    await expect.poll(waits).toEqual(["convert", "model3d", "music"]);
    const started = await calls();
    const musicCall = started.find((x) => x.kind === "music")!;
    const meshCall = started.find((x) => x.kind === "model3d")!;
    expect(meshCall.request.prompt).toContain(exactBudgetPrompt);
    for (const call of [musicCall, meshCall]) {
      expect(call.request.projectSessionId).toBe("session-a");
      expect(call.request.idempotencyKey).toMatch(/^[\w-]{36}$/);
      expect(call.savedId).toBe(call.request.idempotencyKey);
    }
    expect(started.find((x) => x.kind === "convert")?.request).toMatchObject({
      projectSessionId: "session-a", expectedRevision: 2, expectedCasVersion: 5, turnToken: expect.any(String),
    });

    // Switch to project-b and verify operation IDs and delayed responses stay strictly isolated
    await switchProject("project-b", "session-b");
    await page.locator('[data-assets-cat="model3d"]').click();
    await open3dPopover("btn-studio3d-task-id-toggle", "studio3d-task-id-popover");
    expect(await button("ai-3d-operation-id").inputValue()).toBe("");
    await page.keyboard.press("Escape");

    await openAudioTab();
    await kind.selectOption("sfx");
    await button("ai-audio-prompt-input").fill("coin B");
    await button("btn-ai-audio-generate").click();
    await expect.poll(waits).toContain("sfx");
    await release("convert", "model3d", "music");
    expect(await button("btn-ai-audio-generate").isDisabled()).toBe(true);
    expect(await button("ai-audio-preview-box").isHidden()).toBe(true);
    expect(await button("asset-lightbox-modal").isHidden()).toBe(true);

    await page.locator('[data-assets-cat="model3d"]').click();
    await open3dPopover("btn-studio3d-import-local", "studio3d-import-popover");
    expect(await button("blender-status-hint").textContent()).not.toContain("assets/stale.glb");
    await page.keyboard.press("Escape");

    await openAudioTab();
    await release("sfx");
    await expect.poll(() => button("ai-audio-preview-meta").textContent()).toContain("session-b");

    // Switch back to project-a and verify persisted operation IDs restore & resume cleanly
    await switchProject("project-a", "reopened-a");
    await page.locator('[data-assets-cat="model3d"]').click();
    await open3dPopover("btn-studio3d-task-id-toggle", "studio3d-task-id-popover");
    expect(await button("ai-3d-operation-id").inputValue()).toBe(meshCall.request.idempotencyKey);
    await page.keyboard.press("Escape");

    await openAudioTab();
    await kind.selectOption("music");
    expect(await button("ai-audio-operation-id").inputValue()).toBe(musicCall.request.idempotencyKey);
    await button("btn-ai-audio-resume").click();
    await expect.poll(() => button("ai-audio-preview-meta").textContent()).toContain("recovered-by-id");
    expect((await calls()).filter((x) => x.kind === "music")).toHaveLength(1);
    expect((await calls()).find((x) => x.kind === "resume")?.request).toMatchObject({
      projectId: "project-a", projectSessionId: "reopened-a", operationId: musicCall.request.idempotencyKey,
    });

    // Select character intent via the current 3D intent menu and verify animated-humanoid readiness feedback
    await page.locator('[data-assets-cat="model3d"]').click();
    await button("ai-3d-prompt-input").fill("animated hero character");
    await expect.poll(() => button("btn-studio3d-intent-change").isVisible()).toBe(true);
    await button("btn-studio3d-intent-change").click();
    await button("studio3d-intent-popover").waitFor({ state: "visible" });
    await button("btn-studio3d-intent-character").click();
    await button("btn-ai-3d-generate").click();
    await expect.poll(waits).toContain("model3d");
    await release("model3d");
    await open3dPopover("btn-studio3d-task-id-toggle", "studio3d-task-id-popover");
    await expect.poll(() => button("ai-3d-status-hint").textContent()).toContain("仅作源模型（未检测到可用人体骨骼）");
    expect((await calls()).filter(x => x.kind === "model3d").at(-1)?.request.assetProfile).toBe("animated-humanoid");
  } finally {
    await browser.close();
  }
});
