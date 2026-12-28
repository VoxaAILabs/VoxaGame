import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, type TuningParamSpec } from "@pressmake/protocol";
import { resolveChromiumBinary } from "./browser.js";
import {
  createBuiltWorkbenchDistLoader,
  createWorkbenchContextOptions,
  DESKTOP_PREVIEW_ORIGIN as GAME_ORIGIN,
  type WorkbenchFixtureLocale,
} from "./workbench-dist-fixture.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";
// Separate loopback ports keep the browser's same-origin policy active while
// avoiding cross-site process swaps on each about:blank preview remount.
const WORKBENCH_ORIGIN = "http://127.0.0.1:43126";
const SESSION = "fixture-session";
const workbenchDist = createBuiltWorkbenchDistLoader();

type Request = Record<string, unknown>;
type TestTuning = { specs: TuningParamSpec[]; values: Record<string, number | boolean> };
interface FixtureState {
  aiReady: boolean;
  busy: boolean;
  syncPending: boolean;
  hasProject: boolean;
  revision: number;
  casVersion: number;
  engine: "phaser-2d" | "three-3d" | "godot-4";
  hasGlb: boolean;
  rejectBeforeStart: boolean;
  agentRequests: Request[];
  planRequests: Request[];
  previewRequests: Request[];
  tuning: TestTuning | null;
  rollbackRequests: Request[];
  resolveExternalRequests: Request[];
  imageRequests: Request[];
  savedAiSettings: Request[];
  openedExternalUrls: string[];
  exports: Array<{ format: string; revision: number }>;
  checkpointRequests: Request[];
  emit(event: Request, turnToken?: string): void;
  complete?: (res: Request) => void;
  historyNode?: Element | null;
  liveNode?: Element | null;
}

type FixtureWindow = typeof window & {
  qa: FixtureState;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    syncFromHost(): Promise<unknown>;
    openAiSettings(): Promise<void>;
    closeAiSettings(): void;
    getState(): { activeTab: string; bridgeMode: string; currentPreview: { revision: number } | null; dirtyKeys: string[]; abState: Request | null };
    getLastProjection(): { phase: string } | null;
    startAbCompare(a: number, b: number): Promise<void>;
    switchAbSide(side: "A" | "B"): Promise<void>;
    setActiveTab(tab: "assets" | "game" | "tuning"): void;
    pickAtNormalized(x: number, y: number): Promise<unknown>;
    getCodeEditorValue(): string;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
});

afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); });

async function openWorkbench(opts: {
  aiReady?: boolean;
  uiMode?: "creator" | "developer";
  locale?: WorkbenchFixtureLocale;
  godotEnabled?: boolean;
  history?: number;
  hasProject?: boolean;
  revision?: number;
  width?: number;
  height?: number;
  tuning?: TestTuning;
  assets?: boolean;
  imageReady?: boolean;
  creatorSession?: boolean;
  readyCli?: "codex" | "claude";
  chatItems?: Array<{ id: string; role: "user" | "assistant"; text: string }>;
  interruptedTurn?: {
    attemptId: string;
    kind: "create" | "edit";
    status: "cancelled" | "failed" | "rejected";
    baseRevision: number;
    prompt: string;
    startedAt: string;
    finishedAt?: string;
  };
} = {}): Promise<Page> {
  page = await browser.newPage(createWorkbenchContextOptions({
    viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 },
    locale: opts.locale ?? "zh-CN",
  }));
  page.setDefaultTimeout(4500);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><script>
        const qaGame = window.qaGame = { tuning: {}, tuneRequests: [], ackTune: true, pendingTune: null };
        window.addEventListener("message", ({ data, origin, ports, source }) => {
          if (source !== parent || origin !== ${JSON.stringify(WORKBENCH_ORIGIN)}) return;
          if (data?.type !== "pm:bridge:connect" || ports.length !== 1) return;
          const port = ports[0];
          port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
          qaGame.phase = (phase) => port.postMessage({
            type: "pm:bridge:projection", phase, protocolVersion: 1, sceneId: "main", seed: 1, tick: 200,
            ringsPassed: 0, totalRings: 0, score: 0, hull: 1, maxHull: 1, boostCharge: 0,
            objects: [], viewport: { cssWidth: 640, cssHeight: 400, dpr: 1 }
          });
          port.onmessage = ({ data: request }) => {
            const { type, reqId, normX, normY, objectId } = request;
            if (type === "pm:bridge:pick") {
              port.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: {
                sceneId: "main", objectId: "boat", label: "Boat", kind: "player", screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }
              } });
            } else if (type === "pm:bridge:select") {
              port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
            } else if (type === "pm:bridge:teardown") {
              port.postMessage({ type: "pm:bridge:torn_down", reqId });
            } else if (type === "pm:bridge:tune") {
              qaGame.tuneRequests.push(request.patch);
              qaGame.pendingTune = () => {
                Object.assign(qaGame.tuning, request.patch);
                port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: Object.keys(request.patch), tuning: qaGame.tuning });
              };
              if (qaGame.ackTune) qaGame.pendingTune();
            } else if (type === "pm:bridge:patch_object") {
              port.postMessage({ type: "pm:bridge:object_patched", reqId, ok: true, objectId,
                appliedKeys: Object.keys(request.patch), rejectedKeys: [], props: request.patch,
                appliedRevision: request.documentRevision, applyPolicy: request.applyPolicy,
                ack: { ok: true, entityId: objectId, operationId: request.operationId,
                  appliedRevision: request.documentRevision, appliedProps: request.patch, applyPolicy: request.applyPolicy } });
            }
          };
        });
      </script>` });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    return workbenchDist.fulfillRoute(route, url.pathname);
  });
  await page.addInitScript(({ opts, gameOrigin, session, png }) => {
    let emitToApp: ((ev: unknown) => void) | undefined;
    let seq = 0;
    const qa: FixtureState = {
      aiReady: opts.aiReady ?? false,
      hasProject: opts.hasProject ?? true,
      busy: false, syncPending: false, hasGlb: false,
      revision: opts.revision ?? 1, casVersion: opts.revision ?? 1,
      engine: "phaser-2d", rejectBeforeStart: false,
      agentRequests: [], planRequests: [], previewRequests: [], rollbackRequests: [], resolveExternalRequests: [], imageRequests: [], savedAiSettings: [], openedExternalUrls: [], exports: [],
      checkpointRequests: [],
      tuning: opts.tuning ?? null,
      emit(event, turnToken) {
        emitToApp?.({ seq: ++seq, projectId: "fixture-project", projectSessionId: session, event, turnToken });
      },
    };
    const now = () => new Date().toISOString();
    let nextRevision = opts.revision ?? 1;
    const cliStatus = (ready: boolean) => ready ? {
      found: true, signedIn: true, compatible: true, binaryPath: "/usr/bin/fixture",
      models: [{
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        reasoningEfforts: ["medium", "high"],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "2x speed" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest" },
        ],
      }],
      discoveredMcpServers: [], version: "1.0", imageGenerationAvailable: false,
    } : null;
    const makeSnapshot = () => ({
      projectSessionId: session,
      project: { projectId: "fixture-project", name: "Fixture", engineId: qa.engine, skeletonId: "sunlit-cove" },
      workspaceDir: "/fixture",
      pointers: { previewRev: qa.revision, casVersion: qa.casVersion, updatedAt: now() },
      syncState: { syncedCasVersion: qa.casVersion, pendingSyncSourceRev: qa.syncPending ? "1".repeat(64) : null },
      bootstrapState: "ready", config: qa.tuning ? { schemaVersion: 1, ...qa.tuning } : null,
      assetsManifest: opts.assets ? { schemaVersion: 1, slots: [
        { slotId: "title-poster", label: "Poster", kind: "poster", adoptedPath: "assets/poster.png" },
        { slotId: "hero-boat", label: "Boat", kind: "sprite", adoptedPath: "assets/boat.png" },
      ] } : null,
      constraints: null, preview: null,
      revisions: Array.from({ length: nextRevision = Math.max(nextRevision, qa.revision) }, (_, i) => ({
        revision: i + 1, parentRevision: i || null, summary: "Saved revision " + (i + 1),
        sourceRev: String(i + 1).repeat(64), createdAt: now(),
      })),
      busyByOtherProcess: qa.busy, needsRepair: false, activeTurn: null,
      costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
    });
    const exportResult = (format: string, req: { revision: number }) => {
      qa.exports.push({ format, revision: req.revision });
      return {
        fileCount: 1, zipBytes: 1024, outZipPath: "/test.zip", htmlBytes: 1024, gzipBytes: 256,
        budgetTier: "fits-2mib", embeddedAssetCount: 1, outHtmlPath: "/test.html", playableAdMode: format,
      };
    };
    let creatorDirty = true;
    const makeCreatorSnapshot = () => ({
      projectId: "fixture-project", projectSessionId: session, projectSessionEpoch: creatorDirty ? 3 : 4,
      documentRevision: creatorDirty ? 2 : 0, activeRuntimeRevision: 0, lastStageAckRevision: 0,
      dirty: creatorDirty, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0, lastCheckpointId: null,
      documentView: { schemaVersion: 1, projectId: "fixture-project", engineId: qa.engine,
        documentRevision: creatorDirty ? 2 : 0, specs: qa.tuning?.specs ?? [], values: qa.tuning?.values ?? {},
        entities: [{ entityId: "boat", sceneId: "main", label: "Boat", kind: "player", tuningKeys: [], assetSlotId: null,
          editableProps: [{ key: "scale", label: "Scale", type: "number", group: "transform", min: 0.5, max: 3, step: 0.1, applyPolicy: "live" }], props: { scale: 1.5 } }], assetSlots: [] },
      ...(creatorDirty ? { entityPatchOverlay: { boat: { scale: 1.5 } } } : {}),
    });
    let currentAiSettings: Record<string, unknown> = {
      activeEngine: "codex-cli",
      byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
      codex: { enabled: qa.aiReady, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
    };
    Object.assign(window, {
      qa,
      pressmakeDesktop: {
        ...(opts.creatorSession ? {
          getCreatorSessionState: async () => makeCreatorSnapshot(),
          dispatchEditCommand: async ({ command }: { command: { operationId: string; patch: Request } }) => ({
            result: { status: "accepted", operationId: command.operationId, normalizedPatch: command.patch,
              documentRevision: 2, requiresBuild: false, impactScope: "object_prop", applyPolicy: "live" }, snapshot: makeCreatorSnapshot(),
          }),
          ackStageRevision: async (request: Request) => ({ accepted: true, ack: request, snapshot: makeCreatorSnapshot() }),
          createCreatorCheckpoint: async (request: Request) => {
            qa.checkpointRequests.push(request);
            if (request.promoteToRevision) { qa.revision++; qa.casVersion++; creatorDirty = false; }
            return { ok: true, checkpointId: "creator-checkpoint", documentRevision: 2,
              committedRevision: request.promoteToRevision ? qa.revision : null, persistedMs: 1, snapshot: makeCreatorSnapshot() };
          },
        } : {}),
        setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
        openExternalUrl: async ({ url }: { url: string }) => { qa.openedExternalUrls.push(url); return { ok: true }; },
        notifyTurnFinished: async () => ({ ok: true }),
        onStudioEvent(cb: typeof emitToApp) { emitToApp = cb; },
        getDesktopInfo: async () => null,
        getAiSettings: async () => ({
          ...currentAiSettings,
          codex: {
            ...(currentAiSettings.codex as Record<string, unknown>),
            enabled: qa.aiReady,
          },
        }),
        saveAiSettings: async (next: Record<string, unknown>) => {
          currentAiSettings = next;
          qa.savedAiSettings.push(next);
          return next;
        },
        listConfiguredProviders: async () => opts.imageReady ? ["openai"] : [],
        getByokPresets: async () => [],
        listEngineCatalog: async () => [],
        listManagedProjects: async () => qa.hasProject ? [{
          projectId: "fixture-project",
          name: "Fixture",
          engineId: qa.engine,
          skeletonId: "sunlit-cove",
          workspaceDir: "/fixture",
          updatedAt: now(),
          previewRev: qa.revision,
          revisionCount: qa.revision,
          diskBytes: 0,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        }] : [],
        getProjectStorageStats: async () => null,
        probeCodexStatus: async () => cliStatus(opts.readyCli === "codex"),
        probeClaudeCodeStatus: async () => cliStatus(opts.readyCli === "claude"),
        getProjectState: async () => qa.hasProject ? makeSnapshot() : null,
        getChatHistory: async () => ({
          revision: qa.revision,
          items: opts.chatItems
            ? opts.chatItems.map((item) => ({ ...item, timestamp: now(), adapterKind: "mock" }))
            : Array.from({ length: opts.history ?? 0 }, (_, i) => ({
                id: String(i), role: "assistant", text: `Message ${i} - ${"Earlier context. ".repeat(35)}`,
                timestamp: now(), adapterKind: "mock",
              })),
          ...(opts.interruptedTurn ? { interruptedTurn: opts.interruptedTurn } : {}),
        }),
        startPreview: async (req: Request) => {
          qa.previewRequests.push(req);
          return {
            projectSessionId: session, baseUrl: gameOrigin + "/", origin: gameOrigin,
            bridgeNonce: "test-nonce", revision: req.revision ?? qa.revision, seed: 1, sceneId: "main",
          };
        },
        getRevisionSummary: async () => ({ configValues: qa.tuning?.values ?? {} }),
        captureStageFrame: async () => ({ dataUrl: null }),
        listWorkspaceFiles: async () => [
          { path: "src/main.ts", kind: "code", bytes: 32, editable: true },
          ...(qa.hasGlb ? [{ path: "assets/test.GLB", kind: "model3d", bytes: 100, editable: false }] : []),
        ],
        readWorkspaceFile: async () => ({ path: "src/main.ts", content: "// external edit", sha256Hex: "f".repeat(64), kind: "code" }),
        readWorkspaceMediaAsset: async () => ({ kind: "image", dataUrl: png, bytes: 64, width: 1, height: 1 }),
        async submitPlanTurn(req: Request) {
          qa.planRequests.push(req);
          return { ok: true, finalText: "Planned", baseRevision: qa.revision };
        },
        async submitAgentTurn(req: Request) {
          qa.agentRequests.push(req);
          if (qa.rejectBeforeStart) throw new Error("\u672a\u914d\u7f6e AI \u5f15\u64ce");
          return new Promise<Request>((resolve) => {
            qa.complete = (result) => { delete qa.complete; resolve(result); };
          });
        },
        submitRollback: async (req: Request) => {
          qa.rollbackRequests.push(req);
          qa.revision = Number(req.targetRevision);
          qa.casVersion++;
          return { committed: true, revision: { revision: qa.revision } };
        },
        resolveExternalWorkspaceChanges: async (req: Request) => {
          qa.resolveExternalRequests.push(req);
          if (req.mode === "adopt") {
            qa.revision++;
            qa.casVersion++;
            return { ok: true, mode: "adopt", revision: qa.revision, snapshot: makeSnapshot() };
          }
          return { ok: true, mode: "restore", backupDir: "/fixture/.pressmake/restore-1/backup", snapshot: makeSnapshot() };
        },
        generateAndAdoptAsset: async (req: Request) => {
          qa.imageRequests.push(req);
          if (req.previewOnly) {
            return { committed: false, candidateId: "fixture-candidate", previewDataUrl: png };
          }
          qa.revision++;
          qa.casVersion++;
          return { committed: true, revision: { revision: qa.revision } };
        },
        pickExportZipPath: async () => ({ canceled: false, path: "/test.zip" }),
        pickExportHtmlPath: async () => ({ canceled: false, path: "/test.html" }),
        exportRevisionZip: async (req: { revision: number }) => exportResult("web", req),
        exportSourceZip: async (req: { revision: number }) => exportResult("source", req),
        exportSingleFileHtml: async (req: { revision: number; playableAdMode: string }) => exportResult(req.playableAdMode, req),
      },
    });
  }, { opts, gameOrigin: GAME_ORIGIN, session: SESSION, png: `data:image/png;base64,${PNG}` });
  await page.addInitScript(({ godotEnabled }) => {
    if (godotEnabled) localStorage.setItem("pressmake.plugin.godot-4", "1");
    else localStorage.removeItem("pressmake.plugin.godot-4");
  }, { godotEnabled: Boolean(opts.godotEnabled) });
  const targetUrl = opts.uiMode ? `${WORKBENCH_ORIGIN}/?uiMode=${opts.uiMode}` : WORKBENCH_ORIGIN;
  await page.goto(targetUrl);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return page;
}

async function send(text: string): Promise<void> {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
}

it("saves object-only drafts from the inspector through complete-document promotion with a cancellable turn token", async () => {
  await openWorkbench({ creatorSession: true, uiMode: "developer" });
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
  const inspector = page.locator("#stage-object-inspector");
  await inspector.getByRole("button", { name: "\u4fdd\u5b58\u4e3a\u6b63\u5f0f\u7248\u672c" }).click();
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.checkpointRequests.length)).toBe(1);
  const request = await page.evaluate(() => (window as FixtureWindow).qa.checkpointRequests[0]);
  expect(request).toMatchObject({ projectId: "fixture-project", projectSessionId: SESSION, promoteToRevision: true });
  expect(request?.turnToken).toMatch(/^tune-/);
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.revision)).toBe(2);
  await expect.poll(() => page.locator("#toast").textContent(), { timeout: 3500 }).toContain("\u5df2\u4fdd\u5b58\u5b8c\u6574\u6b63\u5f0f\u7248\u672c");
});

it("keeps composer text, image and object selection through blocked sends until the host starts the turn", async () => {
  await openWorkbench({ uiMode: "developer" });
  const composer = page.locator("#composer-input");
  const attachment = page.locator("#composer-attachments-row img");
  const chip = page.locator("#composer-selection-chip");
  const draft = "  Give the boat a wake  ";
  await composer.fill(draft);
  await page.locator("#inp-composer-file").setInputFiles({
    name: "wake.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64"),
  });
  await expect.poll(() => attachment.count()).toBe(1);
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
  const expectDraft = async () => {
    expect(await composer.inputValue()).toBe(draft);
    expect(await attachment.count()).toBe(1);
    expect(await chip.getAttribute("class")).toContain("open");
  };
  await expectDraft();
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("\u5c1a\u672a\u8fde\u63a5 AI \u5f15\u64ce");
  await expectDraft();

  await page.locator("#composer-options > summary").click();
  await page.locator("#btn-mode-plan").click();
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("\u518d\u4f7f\u7528\u89c4\u5212\u6a21\u5f0f");
  await expectDraft();
  expect(await page.evaluate(() => (window as FixtureWindow).qa.planRequests)).toHaveLength(0);
  if (!(await page.locator("#composer-options").evaluate((el: HTMLDetailsElement) => el.open))) {
    await page.locator("#composer-options > summary").click();
  }
  await page.locator("#btn-mode-execute").click();

  await page.evaluate(async () => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.aiReady = true;
    qa.syncPending = true;
    await app.openAiSettings();
    app.closeAiSettings();
    await app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#toast").textContent()).toContain("\u7b49\u5f85\u540c\u6b65");
  await expectDraft();

  await page.evaluate(() => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.syncPending = false;
    qa.busy = true;
    return app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.locator("#toast").textContent()).toContain("\u5176\u4ed6\u4efb\u52a1");
  await expectDraft();
  expect(await page.evaluate(() => (window as FixtureWindow).qa.agentRequests)).toHaveLength(0);

  await page.evaluate(() => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.busy = false;
    qa.rejectBeforeStart = true;
    return app.syncFromHost();
  });
  await page.locator("#btn-composer-send").click();
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.agentRequests.length)).toBe(1);
  await expect.poll(() => page.locator(".live-stream-card").count()).toBe(0);
  await expectDraft();

  await page.evaluate(() => { (window as FixtureWindow).qa.rejectBeforeStart = false; });
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
  await expectDraft();
  const request = await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    const req = qa.agentRequests.at(-1)!;
    qa.emit({ type: "turn_started" }, String(req.turnToken));
    return req;
  });
  expect(request).toMatchObject({
    prompt: draft.trim(), selectedObject: { objectId: "boat" },
    userAttachments: [{ name: "wake.png", dataUrl: `data:image/png;base64,${PNG}` }],
  });
  expect(await composer.inputValue()).toBe("");
  expect(await attachment.count()).toBe(0);
  expect(await chip.getAttribute("class")).not.toContain("open");
});

it("patches only the live assistant during streaming, never hijacks 20px+ scroll-up, and resumes auto-follow via Jump-to-Latest", async () => {
  await openWorkbench({ aiReady: true, history: 18 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await send("Test streaming");
  const baseline = await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    qa.emit({ type: "turn_started" }, String(qa.agentRequests[0]?.turnToken));
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    chat.scrollTop = 90;
    chat.dispatchEvent(new Event("scroll"));
    qa.historyNode = chat.querySelector(".proof-line");
    qa.liveNode = chat.querySelector(".live-stream-card .agent-prose");
    qa.emit({ type: "assistant_delta", text: "First delta " });
    qa.emit({ type: "thinking_pulse", thinkingChars: 8 });
    qa.emit({ type: "assistant_delta", text: "second delta" });
    return { top: 90, liveTimer: chat.querySelector(".live-stream-card .timeline-head-right span")?.textContent };
  });
  const conversation = page.locator("#chat-scroll");
  await expect.poll(() => conversation.locator(".live-stream-card .timeline-head-right span").first().textContent())
    .not.toBe(baseline.liveTimer);
  expect(await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    return {
      top: chat.scrollTop,
      sameHistory: qa.historyNode === chat.querySelector(".proof-line"),
      sameAssistant: qa.liveNode === chat.querySelector(".live-stream-card .agent-prose"),
      text: qa.liveNode?.textContent,
    };
  })).toEqual({ top: baseline.top, sameHistory: true, sameAssistant: true, text: "First delta second delta" });

  // Scrolled up by 20px (> 2px bottom threshold): new deltas MUST NOT hijack scroll, and Jump-to-Latest appears.
  const scrollUpState = await page.evaluate(() => {
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    const pinnedTop = Math.max(0, chat.scrollHeight - chat.clientHeight - 20);
    chat.scrollTop = pinnedTop;
    chat.dispatchEvent(new Event("scroll"));
    (window as FixtureWindow).qa.emit({ type: "assistant_delta", text: "\nWhile scrolled up".repeat(6) });
    const latestBtn = document.querySelector<HTMLButtonElement>(".stream-latest");
    return {
      pinnedTop,
      scrollTopAfterDelta: chat.scrollTop,
      distanceToBottom: chat.scrollHeight - chat.clientHeight - chat.scrollTop,
      latestVisible: Boolean(latestBtn && !latestBtn.hidden),
    };
  });
  expect(scrollUpState.scrollTopAfterDelta).toBeCloseTo(scrollUpState.pinnedTop, 0);
  expect(scrollUpState.distanceToBottom).toBeGreaterThanOrEqual(20);
  expect(scrollUpState.latestVisible).toBe(true);

  // Clicking Jump-to-Latest scrolls to true bottom (<= 2px) and resumes auto-follow on subsequent deltas.
  await page.locator(".stream-latest").click();
  await expect.poll(() => page.evaluate(() => {
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    return chat.scrollHeight - chat.clientHeight - chat.scrollTop;
  })).toBeLessThanOrEqual(2);
  const followDistance = await page.evaluate(() => {
    const chat = document.querySelector<HTMLElement>("#chat-scroll")!;
    (window as FixtureWindow).qa.emit({ type: "assistant_delta", text: "\nAnother line".repeat(20) });
    return {
      distance: chat.scrollHeight - chat.clientHeight - chat.scrollTop,
      sameHistory: (window as FixtureWindow).qa.historyNode === chat.querySelector(".proof-line"),
      sameAssistant: (window as FixtureWindow).qa.liveNode === chat.querySelector(".live-stream-card .agent-prose"),
    };
  });
  expect(followDistance.distance).toBeLessThan(2);
  expect(followDistance.sameHistory).toBe(true);
  expect(followDistance.sameAssistant).toBe(true);
});

const diagnosis = {
  stage: "playtest", headlineZh: "\u79fb\u52a8\u6d4b\u8bd5\u672a\u901a\u8fc7", summaryZh: "\u4fee\u590d\u79fb\u52a8\u8f93\u5165",
  itemsZh: ["\u89e6\u5c4f\u8f93\u5165\u4e0d\u54cd\u5e94"], rawReasons: ["input failed"],
  failedAssertions: [], consoleErrors: [], pageErrors: [], frames: [],
  candidateSourceRev: "a".repeat(64),
  baseline: { attemptId: "failed-v1", baseRevision: 1, baseCasVersion: 1, baseSourceRev: "1".repeat(64) },
};

it.each(["known newer version", "host rejection"])("offers a current-version repair with the old diagnosis after %s", async (scenario) => {
  await openWorkbench({ aiReady: true });
  await send("Add a touch control");
  await page.evaluate((failure) => {
    (window as FixtureWindow).qa.complete!({ committed: false, failedDiagnosis: failure, errorCode: "PLAYTEST_REJECTED" });
  }, diagnosis);
  const button = page.locator(".failure-repair-btn");
  await expect.poll(() => button.textContent()).toContain("\u5b9a\u5411\u7eed\u4fee");
  if (scenario === "host rejection") {
    await button.click();
    await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
    expect(await page.evaluate(() => (window as FixtureWindow).qa.agentRequests.at(-1))).toMatchObject({
      resumeFromCandidateSourceRev: diagnosis.candidateSourceRev, resumeCandidateBaseline: diagnosis.baseline,
    });
  }
  await page.evaluate(async (scenario) => {
    const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
    qa.revision = 2;
    qa.casVersion = 2;
    if (scenario === "host rejection") qa.complete!({ committed: false, errorCode: "STALE_FAILURE_CANDIDATE" });
    else await app.syncFromHost();
  }, scenario);
  await expect.poll(() => button.textContent()).toBe("\u57fa\u4e8e\u5f53\u524d v2 \u91cd\u65b0\u4fee\u6539");
  expect(await page.locator(".failure-diagnosis-card").textContent()).toContain("\u89e6\u5c4f\u8f93\u5165\u4e0d\u54cd\u5e94");
  await button.click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));
  const retry = await page.evaluate(() => (window as FixtureWindow).qa.agentRequests.at(-1));
  expect(retry).toMatchObject({
    expectedRevision: 2, expectedCasVersion: 2, prompt: expect.stringContaining("\u57fa\u4e8e\u5f53\u524d\u9879\u76ee\u4ee3\u7801"),
    resumeFailureContext: { stage: "playtest", summary: diagnosis.summaryZh },
  });
  expect(retry?.prompt).toContain("Add a touch control");
  expect(retry).not.toHaveProperty("resumeFromCandidateSourceRev");
  expect(retry).not.toHaveProperty("resumeCandidateBaseline");
});

it("opens the externally changed source from the conflict card", async () => {
  await openWorkbench();
  await page.evaluate(() => (window as FixtureWindow).qa.emit({
    type: "turn_failed", code: "MANUAL_EDIT_CONFLICT",
    workspaceConflict: { reason: "changed", changedFiles: ["src/main.ts"], changedFileCount: 1 },
  }));
  expect(await page.locator("#chat-scroll").textContent()).toContain("src/main.ts");
  await page.getByRole("button", { name: "\u5728\u4ee3\u7801\u4e2d\u67e5\u770b" }).click();
  expect(await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().activeTab)).toBe("code");
  await expect.poll(() => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getCodeEditorValue()))
    .toBe("// external edit");
});

it("resolves external workspace edits in one click and automatically resumes the paused AI turn", async () => {
  await openWorkbench({ aiReady: true });
  await page.locator("#composer-input").fill("\u4f18\u5316\u753b\u5708\u5904\u7684\u89c6\u89c9\u7ec6\u8282");
  await page.locator("#btn-composer-send").click();
  await page.waitForFunction(() => Boolean((window as FixtureWindow).qa.complete));

  const conflict = { reason: "changed", changedFiles: ["scripts/main.gd"], changedFileCount: 1 };
  await page.evaluate((c) => {
    const qa = (window as FixtureWindow).qa;
    qa.emit({ type: "turn_failed", code: "MANUAL_EDIT_CONFLICT", workspaceConflict: c });
    qa.complete?.({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT", workspaceConflict: c });
  }, conflict);

  const adoptBtn = page.getByRole("button", { name: "\u4fdd\u7559\u5916\u90e8\u4fee\u6539\u5e76\u7ee7\u7eed" });
  await expect.poll(() => adoptBtn.isVisible()).toBe(true);
  await expect.poll(() => page.getByRole("button", { name: "\u6062\u590d\u4e0a\u6b21\u7248\u672c\u5e76\u7ee7\u7eed" }).isVisible()).toBe(true);

  await adoptBtn.click();
  await page.waitForFunction(() => (window as FixtureWindow).qa.agentRequests.length === 2);
  const { resolveReqs, agentReqs } = await page.evaluate(() => ({
    resolveReqs: (window as FixtureWindow).qa.resolveExternalRequests,
    agentReqs: (window as FixtureWindow).qa.agentRequests,
  }));
  expect(resolveReqs).toHaveLength(1);
  expect(resolveReqs[0]).toMatchObject({ mode: "adopt", expectedCasVersion: 1 });
  expect(agentReqs[1]).toMatchObject({
    prompt: "\u4f18\u5316\u753b\u5708\u5904\u7684\u89c6\u89c9\u7ec6\u8282",
    expectedRevision: 2,
    expectedCasVersion: 2,
  });
});

it("keeps 3D controls available only on 3D-capable projects or when a GLB is present", async () => {
  await openWorkbench();
  const pill = page.locator('[data-assets-cat="model3d"]');
  const shell = page.locator("#studio3d-shell");
  const inputSection = page.locator("#assets-ai-3d-section");
  const promptInput = page.locator("#ai-3d-prompt-input");
  const scan = () => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("assets"));
  await scan();
  // Legacy 6-preset UI, mode tabs, and custom procedural output field must not exist in DOM
  expect(await page.locator("#studio3d-mode-tabs").count()).toBe(0);
  expect(await page.locator("#assets-3d-section").count()).toBe(0);
  expect(await page.locator("#prop3d-output-path-input").count()).toBe(0);
  expect(await pill.isVisible()).toBe(false);
  expect(await shell.isVisible()).toBe(false);
  expect(await inputSection.isVisible()).toBe(false);
  await page.evaluate(() => { (window as FixtureWindow).qa.hasGlb = true; });
  await scan();
  await expect.poll(() => pill.isVisible()).toBe(true);
  await pill.click();
  expect(await pill.getAttribute("aria-selected")).toBe("true");
  await expect.poll(() => shell.isVisible()).toBe(true);
  expect(await inputSection.isVisible()).toBe(true);
  expect(await promptInput.isVisible()).toBe(true);
  await page.evaluate(() => { (window as FixtureWindow).qa.hasGlb = false; });
  await scan();
  await expect.poll(() => pill.isVisible()).toBe(false);
  expect(await shell.isVisible()).toBe(false);
  expect(await inputSection.isVisible()).toBe(false);
  expect(await page.locator('[data-assets-cat="visual"]').getAttribute("aria-selected")).toBe("true");
  for (const engine of ["three-3d", "godot-4"] as const) {
    await page.evaluate((engine) => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
      qa.engine = engine;
      return app.syncFromHost();
    }, engine);
    expect(await pill.isVisible()).toBe(true);
    if (engine === "godot-4") await pill.click();
    expect(await shell.isVisible()).toBe(true);
    expect(await inputSection.isVisible()).toBe(true);
    expect(await promptInput.isVisible()).toBe(true);
  }
});

it("keeps the Plan A Home lobby top visible at 960×620 and centered with 4 columns at taller sizes", async () => {
  await openWorkbench({ hasProject: false, width: 960, height: 620 });
  const measure = () => page.locator("#welcome-overlay").evaluate((overlay) => {
    overlay.scrollTop = 0;
    const port = overlay.getBoundingClientRect();
    const lobby = overlay.querySelector(".pm-lobby")!.getBoundingClientRect();
    const hero = overlay.querySelector(".pm-hero")!.getBoundingClientRect();
    const grid = overlay.querySelector("#welcome-quick-templates")!;
    const firstCard = grid.querySelector(".welcome-quick-card")!.getBoundingClientRect();
    const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
    return {
      surface: document.getElementById("appWindow")?.getAttribute("data-surface"),
      heroTopGap: hero.top - port.top,
      templatesInView: firstCard.height > 0 && firstCard.top >= hero.bottom && firstCard.top < port.bottom,
      lobbyLeftGap: lobby.left - port.left,
      lobbyRightGap: port.right - lobby.right,
      lobbyWidth: lobby.width,
      overflowX: overlay.scrollWidth - overlay.clientWidth,
      scrollTop: overlay.scrollTop,
      cols,
    };
  });
  const short = await measure();
  expect(short.surface).toBe("home");
  expect(short.scrollTop).toBe(0);
  expect(short.heroTopGap).toBeGreaterThanOrEqual(0);
  expect(short.templatesInView).toBe(true);
  expect(short.overflowX).toBeLessThanOrEqual(1);
  expect(short.cols).toBe(2);
  await page.setViewportSize({ width: 1440, height: 1100 });
  const tall = await measure();
  expect(tall.cols).toBe(4);
  expect(tall.templatesInView).toBe(true);
  expect(tall.lobbyWidth).toBeGreaterThan(short.lobbyWidth);
  expect(Math.min(tall.lobbyLeftGap, tall.lobbyRightGap)).toBeGreaterThan(0);
  expect(Math.abs(tall.lobbyLeftGap - tall.lobbyRightGap)).toBeLessThanOrEqual(2);
  expect(tall.overflowX).toBeLessThanOrEqual(1);
});

it("exports the same revision in all four formats on each A/B side", async () => {
  await openWorkbench({ revision: 2, uiMode: "developer" });
  await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.startAbCompare(1, 2));
  expect(await page.locator("#exportPopover").count()).toBe(0);
  const publishModal = page.locator("#cloud-publish-modal");
  let completed = 0;
  for (const [side, revision] of [["A", 1], ["B", 2]] as const) {
    if (side === "B") await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.switchAbSide("B"));
    expect(await page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision))
      .toBe(revision);
    await publishModal.waitFor({ state: "hidden" });
    await page.locator("#btn-export-zip").evaluate((button: HTMLButtonElement) => button.click());
    await publishModal.waitFor({ state: "visible" });
    expect(await page.locator("#cloud-publish-target-meta").textContent()).toContain(`${side} \u4fa7 · v${revision}`);
    await page.locator('#cloud-publish-mode-bar [data-cloud-mode="self-host"]').click();
    const advDetails = page.locator("#cloud-publish-selfhost-details");
    await advDetails.waitFor({ state: "visible" });
    for (const [format, selector, needsAdvanced] of [
      ["web", '[data-cloud-action="export-zip"]', false],
      ["standard", '[data-cloud-action="export-html"]', false],
      ["mraid", "#btn-export-mraid-html", true],
      ["source", "#btn-export-menu-source-zip", true],
    ] as const) {
      const formatButton = page.locator(selector);
      if (needsAdvanced && !(await advDetails.evaluate((el: HTMLDetailsElement) => el.open))) {
        expect(await formatButton.isVisible()).toBe(false);
        await advDetails.locator("> summary").click();
      }
      expect(await formatButton.isEnabled(), `export ${format} on side ${side}`).toBe(true);
      await formatButton.click();
      completed++;
      await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.exports.length), {
        message: `export ${format} on side ${side}`,
      }).toBe(completed);
    }
    await page.locator("#btn-close-cloud-publish").click();
  }
  const exported = await page.evaluate(() => (window as FixtureWindow).qa.exports);
  expect(exported).toEqual([1, 2].flatMap((revision) =>
    ["web", "standard", "mraid", "source"].map((format) => ({ format, revision })),
  ));
});

type FixtureGameWindow = typeof window & {
  qaGame: {
    phase(value: "playing" | "menu" | "failed"): void;
    ackTune: boolean;
    pendingTune: (() => void) | null;
    tuneRequests: Request[];
    tuning: Record<string, number>;
  };
};

const tuning: TestTuning = {
  specs: [
    { key: "gravity", label: "\u91cd\u529b\u52a0\u901f\u5ea6", type: "number", category: "difficulty", min: 100, max: 1000, step: 25, defaultValue: 500 },
    { key: "runSpeed", label: "\u5c4b\u6a90\u5954\u8dd1\u901f\u5ea6", type: "number", category: "feel", min: 100, max: 300, step: 5, defaultValue: 160 },
    { key: "jumpVelocity", label: "\u8d77\u8df3\u521d\u901f\u5ea6", type: "number", category: "feel", min: 200, max: 500, step: 10, defaultValue: 300 },
  ],
  values: { runSpeed: 160, jumpVelocity: 300, gravity: 500 },
};

function gameFrame() {
  return page.frames().find((frame) => frame.url().startsWith(GAME_ORIGIN))!;
}

async function mountAfter(action: () => Promise<void>) {
  // A preview request can be recorded while the iframe is still on about:blank.
  // Subscribe before clicking so neither the old bridge nor a fast navigation wins.
  const [frame] = await Promise.all([
    page.waitForEvent("framenavigated", next => next.url().startsWith(GAME_ORIGIN)),
    action(),
  ]);
  await frame.waitForLoadState("load");
  expect(await frame.evaluate(() => location.origin)).toBe(GAME_ORIGIN);
  expect(await page.locator("#stage-frame").evaluate(el => (el as HTMLIFrameElement).contentDocument === null)).toBe(true);
  await frame.waitForFunction(() => typeof (window as FixtureGameWindow).qaGame?.phase === "function");
  await page.waitForFunction(() => {
    const state = (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState();
    return state.currentPreview !== null && state.bridgeMode === "connected";
  });
  return frame;
}

async function setGamePhase(phase: "playing" | "menu" | "failed"): Promise<void> {
  await gameFrame().evaluate((next) => (window as FixtureGameWindow).qaGame.phase(next), phase);
  await page.waitForFunction((expected) => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getLastProjection()?.phase === expected, phase);
}

async function completeAiEdit(): Promise<void> {
  await page.evaluate(() => {
    const { qa } = window as FixtureWindow;
    qa.revision++;
    qa.casVersion++;
    qa.complete!({ committed: true, revision: { revision: qa.revision, summary: "Updated gameplay" } });
  });
}

describe("Phase B — Quiet Workbench and creator flow", () => {
  it("keeps secondary stage tools in More and surfaces live errors and warnings in both themes", async () => {
    await openWorkbench({ uiMode: "developer" });
    const more = page.locator("#btn-stage-more");
    const popover = page.locator("#stage-more-popover");
    const visibleDevPopoverButtons = [
      "btn-pick-mode",
      "btn-capture-cover",
      "btn-record-clip",
      "btn-stage-annotate",
      "btn-inspector-toggle",
      "btn-clip-studio",
      "btn-theatre-toggle",
      "btn-stage-title",
      "btn-ab-toggle",
      "bridgeIcon",
      "btn-console-toggle",
      "btn-diagnostics-toggle",
      "btn-rail-ai-settings",
    ];
    const visibleStageHud = page.locator("#stage-floating-hud .stage-hud-actions > button:visible");
    expect(await page.locator(".stage-icons").count()).toBe(0);
    expect(await visibleStageHud.evaluateAll((buttons) => buttons.map((button) => button.id))).toEqual([
      "btn-stage-point-edit", "btn-stage-restart", "btn-aspect-toggle", "btn-stage-fullscreen", "btn-stage-more",
    ]);
    expect(await page.locator("#btn-pick-mode").isVisible()).toBe(false);
    expect(await page.locator("#btn-stage-point-edit").textContent()).toContain("改这里");
    expect(await page.locator("#btn-lan-preview").isVisible()).toBe(true);
    expect(await popover.isVisible()).toBe(false);
    await gameFrame().evaluate((workbenchOrigin) => {
      parent.postMessage({ type: "pm:preview:console", level: "error", message: "Game fixture error" }, workbenchOrigin);
      parent.postMessage({ type: "pm:preview:console", level: "warn", message: "Game fixture warning" }, workbenchOrigin);
    }, WORKBENCH_ORIGIN);
    await expect.poll(() => more.getAttribute("aria-label")).toContain("1 \u6761\u8fd0\u884c\u9519\u8bef\uff0c1 \u6761\u8b66\u544a");
    expect(await page.locator("#stage-more-err-badge").isVisible()).toBe(true);
    expect(await page.locator("#stage-more-warn-badge").isVisible()).toBe(true);
    await more.click();
    expect(await more.getAttribute("aria-expanded")).toBe("true");
    expect(await popover.locator("button:visible").evaluateAll((buttons) => buttons.map((button) => button.id)))
      .toEqual(visibleDevPopoverButtons);
    // Flush Chromium's cross-origin iframe hit-test regions after showing the overlay.
    await page.screenshot();
    await page.locator("#btn-console-toggle").click();
    expect(await popover.isVisible()).toBe(false);
    await expect.poll(() => page.locator("#stage-console-drawer").textContent()).toContain("Game fixture error");

    await more.click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="diagnostics"]').click();
    await page.locator("#btn-theme-toggle").click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    await page.locator("#btn-close-ai-modal").click();
    await more.click();
    expect(await popover.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await popover.isVisible()).toBe(false);
    expect(await more.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the full template gallery from Plan A Home with a single primary CTA and filters cleanly", async () => {
    await openWorkbench({ hasProject: false, godotEnabled: true });
    expect(await page.locator("#welcome-quick-templates .welcome-quick-card").count()).toBe(4);
    expect(await page.locator("#btn-welcome-hero-create").isVisible()).toBe(true);
    expect(await page.locator("#btn-welcome-new").count()).toBe(0);
    expect(await page.locator("#welcome-quick-templates .pm-arcade-blank-card").count()).toBe(0);
    expect(await page.locator("#btn-welcome-start").getAttribute("class")).toContain("pm-more-link");
    await page.locator("#btn-welcome-start").click();
    const modal = page.locator("#new-project-modal");
    const cards = modal.locator("[data-skeleton-id]");
    const totalTemplates = CANONICAL_TEMPLATE_CATALOG.length;
    const phaserCount = CANONICAL_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d").length;
    const threeCount = CANONICAL_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d").length;
    await expect.poll(() => cards.count()).toBe(totalTemplates);
    expect(await modal.locator('[data-template-engine="all"]').textContent()).toBe(`\u5168\u90e8 (${totalTemplates})`);
    expect(await modal.locator('[data-template-engine="all"]').getAttribute("aria-pressed")).toBe("true");
    expect(await cards.locator("text=Phaser 2D").count()).toBe(phaserCount);
    expect(await cards.locator("text=Three.js 3D").count()).toBe(threeCount);
    expect(await modal.locator('[data-skeleton-id="harbor-post-pilot"]').count()).toBe(0);
    expect(await modal.locator('[data-skeleton-id="reedlight-post"]').count()).toBe(1);
    expect(await modal.locator('[data-skeleton-id="lantern-hopper"]').textContent()).toContain("\u672c\u673a Godot 4.3+");
    expect(await modal.locator('[data-skeleton-id="forward-plus-3d"]').textContent()).toContain("\u672c\u673a Godot 4.7+");
    expect(await modal.locator('[data-starter-mode="blank"]').textContent()).not.toContain("\u63a8\u8350");

    await modal.locator('[data-template-engine="three-3d"]').click();
    expect(await cards.count()).toBe(threeCount);
    await modal.locator('[data-template-engine="all"]').click();
    expect(await cards.count()).toBe(totalTemplates);
    await modal.locator('[data-skeleton-id="lantern-hopper"]').click();
    expect(await modal.locator("#inp-new-proj-name").inputValue()).toBe(CANONICAL_TEMPLATE_CATALOG.find(t => t.skeletonId === "lantern-hopper")!.nameZh);
  });

  it.each([
    [undefined, "pi-byok"],
    ["codex", "codex-cli"],
    ["claude", "claude-code"],
  ] as const)("selects the useful Agent setup for a %s CLI and keeps the chat draft", async (readyCli, engine) => {
    await openWorkbench(readyCli ? { readyCli } : {});
    const composer = page.locator("#composer-input");
    await composer.fill("\u4ee5\u540e\u7ee7\u7eed\u6539\u8fd9\u4e2a\u6e38\u620f");
    await page.locator("#btn-composer-ai").click();
    const settings = page.locator("#ai-settings-modal");
    await settings.waitFor();
    await expect.poll(() => settings.locator(".agent-engine-tab.active").getAttribute("data-agent-engine")).toBe(engine);
    expect(await settings.locator("#codex-mcp-box").getAttribute("open")).toBeNull();
    expect(await settings.locator("#claude-advanced-details").getAttribute("open")).toBeNull();
    await settings.locator('[data-settings-tab="providers"]').click();
    expect(await settings.locator("[data-cap-filter]").allTextContents()).toEqual(["\u5168\u90e8", "3D", "\u8bed\u8a00", "\u56fe\u7247", "\u97f3\u9891"]);
    expect(await settings.locator("#provider-defaults-rows").textContent()).toContain("3D \u6a21\u578b");
    await settings.locator("#btn-close-ai-modal").click();
    expect(await composer.inputValue()).toBe("\u4ee5\u540e\u7ee7\u7eed\u6539\u8fd9\u4e2a\u6e38\u620f");
  });

  it("applies non-boating natural language only after the preview bridge confirms it", async () => {
    await openWorkbench({ tuning });
    const game = gameFrame();
    await game.evaluate(() => { (window as FixtureGameWindow).qaGame.ackTune = false; });
    const composer = page.locator("#composer-input");
    const prompt = "\u8dd1\u5feb\u4e00\u70b9\uff0c\u540c\u65f6\u628a\u91cd\u529b\u8c03\u5230 400";
    await composer.fill(prompt);
    await page.locator("#btn-composer-send").click();
    await game.waitForFunction(() => (window as FixtureGameWindow).qaGame.tuneRequests.length === 1);
    expect(await composer.inputValue()).toBe(prompt);
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("160");
    expect(await page.locator("#chat-scroll").textContent()).not.toContain("\u5df2\u5373\u65f6\u70ed\u8c03");
    await game.evaluate(() => (window as FixtureGameWindow).qaGame.pendingTune!());
    await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("\u91cd\u529b\u52a0\u901f\u5ea6 → 400");
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("190");
    expect(await composer.inputValue()).toBe("");
    expect(await game.evaluate(() => (window as FixtureGameWindow).qaGame.tuning)).toEqual({ runSpeed: 190, gravity: 400 });

    const missingAck = "\u8df3\u5f97\u66f4\u9ad8";
    await composer.fill(missingAck);
    await page.locator("#btn-composer-send").click();
    await expect.poll(() => page.locator("#toast").textContent(), { timeout: 3500 }).toContain("\u821e\u53f0\u672a\u786e\u8ba4\u8fd9\u6b21\u8c03\u53c2");
    expect(await composer.inputValue()).toBe(missingAck);
    expect(await page.locator("#quick-jumpVelocity").inputValue()).toBe("300");
  });

  it("jumps from the selected object to its tuning rows and visual slot", async () => {
    await openWorkbench({ tuning, assets: true });
    const pick = () => page.evaluate(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
    await pick();
    await page.locator("#btn-sel-tune").click();
    expect(await page.locator("#view-tuning").isVisible()).toBe(true);
    expect(await page.locator('[data-tuning-row="runSpeed"]').getAttribute("class")).toContain("creator-target-focus");
    expect(await page.locator('[data-tuning-row="gravity"]').getAttribute("class")).not.toContain("creator-target-focus");

    await page.locator('[data-tab="assets"]').click();
    await page.locator('[data-assets-cat="audio"]').click();
    await page.locator('[data-tab="game"]').click();
    await pick();
    await page.locator("#btn-sel-asset").click();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    await expect.poll(() => slot.getAttribute("class")).toContain("creator-target-focus");
    expect(await slot.isVisible()).toBe(true);
    expect(await page.locator('[data-assets-cat="visual"]').getAttribute("aria-selected")).toBe("true");
    expect(await page.locator("#btn-jump-creator-rules").count()).toBe(0);
    await page.locator('[data-tab="tuning"]').click();
    await page.locator("#tuning-adv-details summary").click();
    expect(await page.locator("#guardrails-section").isVisible()).toBe(true);
    await page.locator("#btn-jump-art-bible").click();
    expect(await page.locator("#assets-art-bible-section").isVisible()).toBe(true);
    expect(await page.locator("#art-bible-drawer").isVisible()).toBe(true);
  });

  it("keeps a generated slot image in the gallery until the creator adopts that candidate", async () => {
    await openWorkbench({ assets: true, imageReady: true });
    await page.locator('[data-tab="assets"]').click();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    // Flush the old game iframe's hit-test region after switching to the assets view.
    await page.screenshot();
    await slot.locator("[data-gen-slot-id]").click();
    await slot.getByRole("textbox", { name: "\u63cf\u8ff0\u5019\u9009\u56fe\u7247" }).fill("\u753b\u4e00\u8258\u6c34\u5f69\u5e06\u8239");
    await slot.getByRole("button", { name: "\u751f\u6210\u5019\u9009\u56fe\u7247" }).click();
    const candidate = slot.locator(".slot-candidate");
    await candidate.waitFor();
    expect(await candidate.locator("img").getAttribute("src")).toBe("data:image/png;base64," + PNG);
    expect(await page.locator("#view-assets").isVisible()).toBe(true);
    expect(await page.evaluate(() => (window as FixtureWindow).qa.revision)).toBe(1);
    await candidate.getByRole("button", { name: "\u91c7\u7528\u6b64\u56fe" }).click();
    await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
    const imageRequests = await page.evaluate(() => (window as FixtureWindow).qa.imageRequests);
    expect(imageRequests).toHaveLength(2);
    expect(imageRequests[0]).toMatchObject({ previewOnly: true, prompt: "\u753b\u4e00\u8258\u6c34\u5f69\u5e06\u8239", slotId: "hero-boat" });
    expect(imageRequests[1]).toMatchObject({ previewCandidateId: "fixture-candidate", expectedRevision: 1, slotId: "hero-boat" });
    expect(imageRequests[1]).not.toHaveProperty("prompt");
    expect(await page.locator("#view-game").isVisible()).toBe(true);
  });

  it.each(["play", "compare", "undo"] as const)("leaves a live run mounted until the creator chooses %s", async (choice) => {
    await openWorkbench({ aiReady: true, tuning, ...(choice === "compare" ? { width: 960, height: 620 } : {}) });
    await setGamePhase("playing");
    const slider = page.locator("#quick-runSpeed");
    await slider.fill("200");
    await send("\u8ba9\u6e38\u620f\u66f4\u6709\u8282\u594f\u611f");
    await completeAiEdit();
    const actions = page.locator('.ai-revision-actions[data-revision="2"]');
    await expect.poll(() => actions.getByRole("button", { name: "\u8bd5\u73a9 v2" }).isEnabled()).toBe(true);
    expect(await actions.locator("button").allTextContents()).toEqual(["\u8bd5\u73a9 v2", "\u540c\u8d77\u70b9\u5bf9\u6bd4", "\u64a4\u56de"]);
    expect(await page.evaluate(() => {
      const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
      return { requestCount: qa.previewRequests.length, revision: app.getState().currentPreview?.revision, phase: app.getLastProjection()?.phase };
    })).toEqual({ requestCount: 1, revision: 1, phase: "playing" });
    expect(await slider.inputValue()).toBe("200");
    expect(await page.locator("#chat-scroll").textContent()).toContain("\u5df2\u4fdd\u7559\u6ed1\u6761\u8349\u7a3f");

    if (choice === "play") {
      const played = await mountAfter(() => actions.getByRole("button", { name: "\u8bd5\u73a9 v2" }).click());
      await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
      await played.waitForFunction(() => (window as FixtureGameWindow).qaGame.tuning.runSpeed === 200);
    } else if (choice === "compare") {
      await mountAfter(() => actions.getByRole("button", { name: "\u540c\u8d77\u70b9\u5bf9\u6bd4" }).click());
      await page.waitForFunction(() => {
        const { qa, __PM_WORKBENCH_TEST__: app } = window as FixtureWindow;
        return qa.previewRequests.length === 2 && app.getState().abState?.active === true &&
          app.getState().currentPreview?.revision === 1;
      });
      const sideA = page.locator("#btn-ab-a");
      const sideB = page.locator("#btn-ab-b");
      await expect.poll(() => sideA.getAttribute("aria-pressed")).toBe("true");
      expect(await sideB.getAttribute("aria-pressed")).toBe("false");
      for (const button of [sideA, sideB]) {
        expect(await button.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && el.contains(hit);
        })).toBe(true);
      }
      await sideA.focus();
      await page.keyboard.press("Tab");
      expect(await sideB.evaluate(el => el === document.activeElement)).toBe(true);
      await mountAfter(() => page.keyboard.press("Enter"));
      await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
      await expect.poll(() => sideB.getAttribute("aria-pressed")).toBe("true");
      expect(await sideA.getAttribute("aria-pressed")).toBe("false");
      const requests = await page.evaluate(() => (window as FixtureWindow).qa.previewRequests.slice(1));
      expect(requests).toMatchObject([{ revision: 1, seed: 1, sceneId: "main" }, { revision: 2, seed: 1, sceneId: "main" }]);
    } else {
      await actions.getByRole("button", { name: "\u64a4\u56de" }).click();
      await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.rollbackRequests)).toMatchObject([
        { targetRevision: 1, expectedRevision: 2 },
      ]);
    }
  });

  it("automounts on the game menu and restores compatible drafts over the new baseline", async () => {
    await openWorkbench({ aiReady: true, tuning });
    await setGamePhase("menu");
    await page.locator("#quick-runSpeed").fill("210");
    await page.locator("#quick-jumpVelocity").fill("350");
    await send("\u4fdd\u7559\u52a8\u4f5c\uff0c\u66f4\u65b0\u753b\u9762");
    await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      qa.tuning = {
        specs: qa.tuning!.specs.filter((spec) => spec.key !== "jumpVelocity"),
        values: { runSpeed: 175, gravity: 550 },
      };
    });
    await completeAiEdit();
    await page.waitForFunction(() => (window as FixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === 2);
    await expect.poll(() => page.locator("#chat-scroll").textContent()).toContain("\u8d77\u8df3\u521d\u901f\u5ea6 350");
    expect(await page.locator("#quick-runSpeed").inputValue()).toBe("210");
    expect(await page.locator("#quick-gravity").inputValue()).toBe("550");
    await gameFrame().waitForFunction(() => (window as FixtureGameWindow).qaGame.tuning.runSpeed === 210);
    await page.locator(".ai-revision-actions").getByRole("button", { name: "\u64a4\u56de" }).click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.rollbackRequests.length)).toBe(1);
  });

  it("returns to Welcome home and game title screen in one click and surfaces inline adopt errors", async () => {
    await openWorkbench({ assets: true, imageReady: true, uiMode: "developer" });
    // 1. One-click return to Press Make Home lobby & resume same session via recent project card
    await page.locator("#btn-rail-home").click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await expect.poll(() => page.locator("#welcome-overlay").isVisible()).toBe(true);
    expect(await page.locator("#btn-welcome-resume").count()).toBe(0);
    // Flush the game iframe's OOPIF hit-test surface after covering it with the welcome overlay.
    await page.screenshot();
    const recentCard = page.locator('#welcome-recents-list .pm-recent-card[data-project-id="fixture-project"]');
    await recentCard.waitFor({ state: "visible" });
    await recentCard.click();
    await expect.poll(() => page.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await expect.poll(() => page.locator("#welcome-overlay").isVisible()).toBe(false);

    // 2. One-click return to the game's own start/title screen via More -> #btn-stage-title
    const previewsBefore = await page.evaluate(() => (window as FixtureWindow).qa.previewRequests.length);
    await page.locator("#btn-stage-more").click();
    await page.locator("#stage-more-popover").waitFor({ state: "visible" });
    await page.screenshot();
    await page.locator("#btn-stage-title").click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.previewRequests.length)).toBe(previewsBefore + 1);

    // 3. Inline Chinese error alert when adopting a slot candidate fails
    await page.locator('[data-tab="assets"]').click();
    await page.screenshot();
    const slot = page.locator('[data-asset-slot-id="hero-boat"]');
    await slot.locator("[data-gen-slot-id]").click();
    expect(await slot.locator(".slot-gen-context-hint").textContent()).toContain("\u81ea\u52a8\u9644\u5e26\u5f53\u524d\u6e38\u620f");
    await slot.getByRole("textbox", { name: "\u63cf\u8ff0\u5019\u9009\u56fe\u7247" }).fill("\u6d4b\u8bd5\u8d34\u56fe");
    await slot.getByRole("button", { name: "\u751f\u6210\u5019\u9009\u56fe\u7247" }).click();
    const candidate = slot.locator(".slot-candidate");
    await candidate.waitFor();
    await page.evaluate(() => {
      const desktop = (window as unknown as { pressmakeDesktop: { generateAndAdoptAsset: (req: unknown) => Promise<unknown> } }).pressmakeDesktop;
      const orig = desktop.generateAndAdoptAsset;
      desktop.generateAndAdoptAsset = async (req: unknown) => {
        if (req && typeof req === "object" && "previewCandidateId" in req) {
          return {
            committed: false,
            errorCode: "ASSET_ADOPTION_REJECTED",
            errorMessage: 'Decoded candidate aspect ratio (1672x941=1.777) deviates from slot "hero-boat" (1.000) by 77.7% > 15.0%',
            candidateId: "fixture-candidate",
            idempotencyKey: "k",
          };
        }
        return orig(req);
      };
    });
    await candidate.getByRole("button", { name: "\u91c7\u7528\u6b64\u56fe" }).click();
    await expect.poll(() => slot.locator(".slot-candidate-error").textContent()).toContain("\u5bbd\u9ad8\u6bd4\u4f8b");
  });

  it("auto-scrolls the live timeline body to the latest step without snapping back on timer ticks or manual scroll-up", async () => {
    await openWorkbench({ aiReady: true });
    await send("Build a tiny glade garden");
    const state1 = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.emit({ type: "turn_started" }, token);
      for (let i = 1; i <= 16; i++) {
        qa.emit({ type: "tool_started", callId: `c-${i}`, toolName: "commandExecution", target: `step-${i}` }, token);
        qa.emit({
          type: "tool_finished",
          callId: `c-${i}`,
          toolName: "commandExecution",
          ok: true,
          durationMs: 25 + i,
          summary: `Completed step ${i}`,
        }, token);
      }
      qa.emit({ type: "tool_started", callId: "c-17", toolName: "pressmake_playtest_candidate", target: "desktop+mobile" }, token);
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      if (body.hidden) document.querySelector<HTMLButtonElement>(".live-stream-card .timeline-head")!.click();
      (window as unknown as { __liveTimelineBody?: HTMLElement }).__liveTimelineBody = body;
      return {
        overflow: body.scrollHeight > body.clientHeight,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
        scrollTop: body.scrollTop,
        timer: document.querySelector(".live-stream-card .timeline-head-right span")?.textContent ?? "",
        headline: document.querySelector(".live-stream-card .timeline-headline")?.textContent ?? "",
      };
    });

    expect(state1.overflow).toBe(true);
    expect(state1.scrollTop).toBeGreaterThan(0);
    expect(state1.distanceToBottom).toBeLessThanOrEqual(2);
    expect(state1.headline).toMatch(/^(?:\u6b63\u5728\u5236\u4f5c|Creating)(?:$|[\s·•|\uff08(])/u);

    // Wait past a 1s live progress timer tick: timer updates, DOM node persists, and scroll stays at the bottom (never resets to 0).
    await expect.poll(() => page.locator(".live-stream-card .timeline-head-right span").first().textContent())
      .not.toBe(state1.timer);
    const afterTick = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      return {
        sameNode: body === (window as unknown as { __liveTimelineBody?: HTMLElement }).__liveTimelineBody,
        scrollTop: body.scrollTop,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
      };
    });
    expect(afterTick.sameNode).toBe(true);
    expect(afterTick.scrollTop).toBeGreaterThan(0);
    expect(afterTick.distanceToBottom).toBeLessThanOrEqual(2);

    // Manually scroll up to inspect early steps: subsequent steps and ticks must NOT yank the user away.
    const afterManualScrollUp = await page.evaluate(() => {
      const { qa } = window as FixtureWindow;
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      body.scrollTop = 12;
      body.dispatchEvent(new Event("scroll"));
      const token = String(qa.agentRequests[0]?.turnToken);
      qa.emit({ type: "tool_finished", callId: "c-17", toolName: "pressmake_playtest_candidate", ok: true, durationMs: 420, summary: "12/12 passed" }, token);
      qa.emit({ type: "tool_started", callId: "c-18", toolName: "godot_run_headless", target: "scripts/main.gd" }, token);
      return { scrollTop: body.scrollTop };
    });
    expect(afterManualScrollUp.scrollTop).toBe(12);

    // Collapse & re-expand the timeline header: body hides cleanly when collapsed, then resumes following the bottom when reopened.
    const head = page.locator(".live-stream-card .timeline-head");
    await head.click();
    await expect.poll(() => page.locator(".live-stream-card .timeline-body").isVisible()).toBe(false);
    await head.click();
    await expect.poll(() => page.locator(".live-stream-card .timeline-body").isVisible()).toBe(true);
    const afterReopen = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".live-stream-card .timeline-body")!;
      return {
        scrollTop: body.scrollTop,
        distanceToBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
      };
    });
    expect(afterReopen.scrollTop).toBeGreaterThan(0);
    expect(afterReopen.distanceToBottom).toBeLessThanOrEqual(2);
  });

  it("supports Codex speed pills (Normal/Fast/Ultra Fast), safe Markdown prose, and interrupted-turn recovery", async () => {
    await openWorkbench({
      aiReady: true,
      readyCli: "codex",
      revision: 3,
      chatItems: [
        {
          id: "m1",
          role: "assistant",
          text: [
            "### \u672c\u6b21\u66f4\u65b0",
            "\u5df2\u5b8c\u6210 **\u66f2\u7ebf\u77f3\u5899** \u4e0e `src/config.json` \u8c03\u4f18\uff1a",
            "- \u652f\u6301\u62d6\u62fd\u62c9\u5899",
            "- \u67e5\u770b [\u8bbe\u8ba1\u6587\u6863](https://example.com/docs) \u4e0e [\u62e6\u622a\u6d4b\u8bd5](javascript:alert(1))",
          ].join("\n"),
        },
      ],
      interruptedTurn: {
        attemptId: "att-lost-1",
        kind: "edit",
        status: "cancelled",
        baseRevision: 2,
        prompt: "\u52a0\u4e0a\u663c\u591c\u5207\u6362\u6ed1\u6761\u548c\u5c4b\u9876\u708a\u70df",
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:02:15.000Z",
      },
    });

    // 1. Safe Markdown rendering: strong/code/list/safe external link button, zero javascript: links
    const chat = page.locator("#chat-scroll");
    expect(await chat.locator(".md-heading").textContent()).toBe("\u672c\u6b21\u66f4\u65b0");
    expect(await chat.locator("strong", { hasText: "\u66f2\u7ebf\u77f3\u5899" }).count()).toBe(1);
    expect(await chat.locator("code.md-inline-code", { hasText: "src/config.json" }).count()).toBe(1);
    expect(await chat.locator("ul.md-list li").count()).toBe(2);
    expect(await chat.locator("a").count()).toBe(0);
    expect(await chat.locator("button.md-link").count()).toBe(1);
    await chat.locator("button.md-link", { hasText: "\u8bbe\u8ba1\u6587\u6863" }).click();
    await expect.poll(() => page.evaluate(() => (window as FixtureWindow).qa.openedExternalUrls))
      .toEqual(["https://example.com/docs"]);

    // 2. Interrupted-turn recovery card renders and fills composer on click
    const card = page.locator(".interrupted-turn-card");
    expect(await card.isVisible()).toBe(true);
    expect(await card.textContent()).toContain("\u52a0\u4e0a\u663c\u591c\u5207\u6362\u6ed1\u6761\u548c\u5c4b\u9876\u708a\u70df");
    expect(await card.textContent()).toContain("\u57fa\u4e8e\u5f53\u524d v3 \u91cd\u8bd5");
    await card.getByRole("button", { name: "\u586b\u5165\u8f93\u5165\u6846" }).click();
    expect(await page.locator("#composer-input").inputValue()).toBe("\u52a0\u4e0a\u663c\u591c\u5207\u6362\u6ed1\u6761\u548c\u5c4b\u9876\u708a\u70df");
    expect(await card.count()).toBe(0);

    // 3. Codex speed selector (Normal / Fast / Ultra Fast) in quick model switcher
    await page.locator("#btn-composer-ai").click();
    const speedPills = page.locator("#model-switcher-speed-pills button");
    await expect.poll(() => speedPills.count()).toBe(3);
    expect(await speedPills.allTextContents()).toEqual(["\u666e\u901a", "Fast", "Ultra Fast"]);
    await page.locator('#model-switcher-speed-pills button[data-speed-value="priority"]').click();
    await expect.poll(() => page.locator("#composer-mode-label").textContent()).toContain("Fast");
    await page.locator('#model-switcher-speed-pills button[data-speed-value="ultrafast"]').click();
    await expect.poll(() => page.locator("#composer-mode-label").textContent()).toContain("Ultra Fast");
    const savedTiers = await page.evaluate(() =>
      (window as FixtureWindow).qa.savedAiSettings.map((s) => (s.codex as { serviceTier?: string })?.serviceTier),
    );
    expect(savedTiers).toEqual(["priority", "ultrafast"]);
  });

  it("defaults to ultra-clean Creator Mode hiding dev-only controls and switches cleanly to Developer Mode", async () => {
    await openWorkbench({ aiReady: true, readyCli: "codex", tuning });
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("creator");
    for (const devSel of [
      "#composer-options",
      "#btn-composer-skills",
      "#btn-composer-enhance",
      "#btn-composer-effort",
      "#composer-mode-seg",
      "#btn-chat-compact",
      '[data-tab="code"]',
      '[data-tab="diff"]',
      "#btn-inspector-toggle",
      "#btn-clip-studio",
      "#btn-ab-toggle",
    ]) {
      expect(await page.locator(devSel).isVisible(), `${devSel} hidden in creator mode`).toBe(false);
    }
    expect(await page.locator("#btn-composer-send").isVisible()).toBe(true);
    expect(await page.locator("#btn-composer-attach").isVisible()).toBe(true);
    expect(await page.locator("#btn-export-zip").textContent()).toContain("分享");

    await page.locator("#btn-stage-more").click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="studio"]').click();
    await page.locator("#studio-dev-mode-switch").click();
    await page.locator("#btn-close-ai-modal").click();
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("developer");
    expect(await page.locator('[data-tab="code"]').isVisible()).toBe(true);
    expect(await page.locator("#composer-options > summary").isVisible()).toBe(true);
    expect(await page.locator("#btn-composer-skills").isVisible()).toBe(false);
    await page.locator("#composer-options > summary").click();
    expect(await page.locator("#btn-composer-skills").isVisible()).toBe(true);
    await page.locator("#composer-options > summary").click();
    await page.locator('[data-tab="code"]').click();
    await page.keyboard.press("ControlOrMeta+,");
    await page.locator('[data-settings-tab="studio"]').click();
    await page.locator("#studio-dev-mode-switch").click();
    await page.locator("#btn-close-ai-modal").click();
    expect(await page.evaluate(() => document.documentElement.dataset.uiMode)).toBe("creator");
    expect(await page.locator('[data-tab="game"]').getAttribute("class")).toContain("active");
  });

  it("keeps collapsed and expanded composer options inside .chat-pane without overlapping #quick-tune-strip across viewports", async () => {
    await openWorkbench({ aiReady: true, readyCli: "codex", tuning, uiMode: "developer" });
    const collapsedControls = [
      "#btn-composer-attach",
      "#btn-composer-ai",
      "#composer-options > summary",
      "#btn-composer-send",
    ];
    const expandedOptionControls = [
      "#btn-composer-skills",
      "#btn-composer-enhance",
      "#btn-composer-auto-enhance",
      "#btn-composer-effort",
      "#btn-mode-execute",
      "#btn-mode-plan",
    ];
    const checkNoOverlap = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    for (const [width, height] of [[1440, 900], [1280, 720], [1024, 768], [960, 740]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const chatPaneBox = await page.locator(".chat-pane").boundingBox();
      const composerBox = await page.locator("#composer-box").boundingBox();
      const quickTuneBox = await page.locator("#quick-tune-strip").boundingBox();
      expect(chatPaneBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect(quickTuneBox).not.toBeNull();
      expect(composerBox!.x + composerBox!.width).toBeLessThanOrEqual(chatPaneBox!.x + chatPaneBox!.width);

      // Collapsed layout: options stay collapsed, footer controls stay inside #composer-box & .chat-pane, and pass hit-testing.
      if (await page.locator("#composer-options").evaluate((el: HTMLDetailsElement) => el.open)) {
        await page.locator("#composer-options > summary").click();
      }
      expect(await page.locator("#btn-composer-skills").isVisible()).toBe(false);
      for (const selector of collapsedControls) {
        const box = await page.locator(selector).boundingBox();
        expect(box, `collapsed ${selector} at ${width}x${height}`).not.toBeNull();
        expect(box!.x, `${selector} left edge at ${width}x${height}`).toBeGreaterThanOrEqual(composerBox!.x - 0.5);
        expect(box!.x + box!.width, `${selector} right edge in composer at ${width}x${height}`).toBeLessThanOrEqual(
          composerBox!.x + composerBox!.width + 0.5,
        );
        expect(box!.x + box!.width, `${selector} right edge in chat pane at ${width}x${height}`).toBeLessThanOrEqual(
          chatPaneBox!.x + chatPaneBox!.width + 0.5,
        );
        expect(checkNoOverlap(box!, quickTuneBox!), `${selector} overlap with #quick-tune-strip at ${width}x${height}`).toBe(false);
      }

      // Expanded layout: opening #composer-options reveals every dev option cleanly within .chat-pane, non-overlapping and hit-testable.
      await page.locator("#composer-options > summary").click();
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      for (const selector of expandedOptionControls) {
        const box = await page.locator(selector).boundingBox();
        expect(box, `expanded ${selector} at ${width}x${height}`).not.toBeNull();
        expect(box!.x, `${selector} left edge in chat pane at ${width}x${height}`).toBeGreaterThanOrEqual(chatPaneBox!.x - 0.5);
        expect(box!.x + box!.width, `${selector} right edge in chat pane at ${width}x${height}`).toBeLessThanOrEqual(
          chatPaneBox!.x + chatPaneBox!.width + 0.5,
        );
        expect(box!.y, `${selector} top edge at ${width}x${height}`).toBeGreaterThanOrEqual(0);
        expect(checkNoOverlap(box!, quickTuneBox!), `${selector} overlap with #quick-tune-strip at ${width}x${height}`).toBe(false);
      }

      const sendHit = await page.evaluate(() => {
        const checkIds = ["btn-composer-skills", "btn-composer-effort", "btn-mode-plan", "btn-composer-send"];
        return checkIds.every((id) => {
          const el = document.getElementById(id);
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return Boolean(hit && (hit === el || el.contains(hit)));
        });
      });
      expect(sendHit, `hit-test at ${width}x${height}`).toBe(true);
    }

    // Verify direct clicking on #btn-mode-plan / #btn-composer-send and unclipped upward popover at tightest width
    await page.locator("#btn-mode-plan").click();
    expect(await page.locator("#btn-mode-plan").getAttribute("class")).toContain("active");
    if (!(await page.locator("#composer-options").evaluate((el: HTMLDetailsElement) => el.open))) {
      await page.locator("#composer-options > summary").click();
    }
    await page.locator("#btn-mode-execute").click();
    if (await page.locator("#composer-options").evaluate((el: HTMLDetailsElement) => el.open)) {
      await page.locator("#composer-options > summary").click();
    }
    await page.locator("#btn-composer-ai").click();
    const popoverBox = await page.locator("#model-switcher-popover").boundingBox();
    expect(popoverBox).not.toBeNull();
    expect(popoverBox!.y).toBeGreaterThanOrEqual(0);
    expect(popoverBox!.height).toBeGreaterThan(80);
  });

  it("follows system en-US locale by default, renders key English translations, and switches cleanly between locales", async () => {
    await openWorkbench({ hasProject: false, locale: "en-US" });
    expect(await page.evaluate(() => ({
      stored: localStorage.getItem("pressmake.locale"),
      lang: document.documentElement.lang,
      navigatorLang: navigator.language,
    }))).toEqual({ stored: null, lang: "en-US", navigatorLang: "en-US" });
    await page.locator("#welcome-overlay").getByRole("heading", { name: "What game would you like to make?" }).waitFor();
    expect(await page.locator("#welcome-overlay").textContent()).not.toContain("\u4eca\u5929\u60f3\u505a\u4ec0\u4e48\u6e38\u620f");
    await page.close();

    await openWorkbench({ hasProject: true, locale: "en-US", revision: 1 });
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("en-US");
    expect(await page.locator('#stage-tabs [data-tab="game"]').textContent()).toBe("Play");
    expect(await page.locator('#stage-tabs [data-tab="tuning"]').textContent()).toBe("Tuning");
    expect(await page.locator('#stage-tabs [data-tab="assets"]').textContent()).toBe("Assets");
    expect(await page.locator("#btn-export-zip").textContent()).toContain("Share");

    await page.locator("#btn-stage-more").click();
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="studio"]').click();
    const localeSelect = page.locator("#sel-studio-locale");
    expect(await localeSelect.inputValue()).toBe("system");

    await localeSelect.selectOption("zh-CN");
    expect(await page.evaluate(() => ({
      stored: localStorage.getItem("pressmake.locale"),
      lang: document.documentElement.lang,
    }))).toEqual({ stored: "zh-CN", lang: "zh-CN" });
    expect(await page.locator('#stage-tabs [data-tab="game"]').textContent()).toBe("\u8bd5\u73a9");
    expect(await page.locator("#btn-export-zip").textContent()).toContain("分享");

    await localeSelect.selectOption("system");
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("en-US");
    expect(await page.locator('#stage-tabs [data-tab="game"]').textContent()).toBe("Play");
    expect(await page.locator("#btn-export-zip").textContent()).toContain("Share");
  });
});
