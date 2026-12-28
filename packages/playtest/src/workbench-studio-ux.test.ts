import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ART_RECIPE_FAMILY_IDS,
  CANONICAL_TEMPLATE_CATALOG,
  ART_RECIPE_PRESETS,
  type ArtRecipeFamilyId,
  type EnhancePromptResult,
} from "@pressmake/protocol";
import { EXPORT_TARGET_PROFILE_LIST } from "@pressmake/protocol/export-profiles";
import { resolveChromiumBinary } from "./browser.js";
import {
  createBuiltWorkbenchDistLoader,
  createWorkbenchContextOptions,
  DESKTOP_PREVIEW_ORIGIN as GAME_ORIGIN,
} from "./workbench-dist-fixture.js";

const WORKBENCH_ORIGIN = "http://workbench.studio-ux.fixture";
const COMMUNITY_PLAY_URL = "https://play.bigsmart.cc/g/community0001";
const SESSION = "ux-fixture-session";
const workbenchDist = createBuiltWorkbenchDistLoader();

interface UxQaState {
  artApplies: string[];
  artUndos: number;
  feelReplays: Array<{ bookmarkId: string; variantA: Record<string, unknown>; variantB: Record<string, unknown> }>;
  dispatchedEdits: Array<{ target: unknown; patch: unknown; source: string }>;
  shareRequests: Array<{ channel: string }>;
  importedFeedbackIds: string[];
  selectedOnStage: Array<string | null>;
  stageArtPatches: Array<Record<string, unknown>>;
  stageArtAcks: number[];
  createdProjects: Array<{ name?: string; skeletonId?: string; initialPrompt?: string }>;
  submittedTurns: Array<{ prompt?: string }>;
  finishOpen?: () => void;
  coverRequests?: Array<() => void>;
}

type UxFixtureWindow = typeof window & {
  pressmakeDesktop: {
    enhancePrompt(request: { prompt: string }): Promise<EnhancePromptResult>;
    cancelEnhancePrompt(): Promise<{ cancelled: number }>;
    createManagedProject(request: { name?: string; skeletonId?: string; initialPrompt?: string; engineId?: string }): Promise<object>;
    pickProjectDirectory(): Promise<{ canceled: false; path: string }>;
    getProjectState(): Promise<{ project: object; pointers: object }>;
    openProject(request?: { projectDir?: string }): Promise<object>;
    captureStageFrame(): Promise<{ dataUrl: string }>;
    saveProjectCover(request: { pngDataUrl: string }): Promise<{ ok: true; coverDataUrl: string }>;
  };
  uxQa: UxQaState;
  waveOneRace: {
    cancelled: number;
    enhanceCalls?: number;
    savedCovers: number;
    finishCreate?: () => void;
    finishPreparation?: () => void;
    finishPicker?: () => void;
    finishCapture?: () => void;
    finishOpen?: () => void;
  };
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    getState(): { currentPreview: { revision: number | null } | null };
    setActiveTab(tab: "assets" | "game" | "tuning"): void;
    setUiMode(mode: "creator" | "developer"): void;
    setLocale(locale: "zh-CN" | "en-US"): string;
    pickAtNormalized(nx: number, ny: number): Promise<unknown>;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
});

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
});

async function openStudioUxWorkbench(opts: {
  hasProject: boolean;
  projectEngine?: "three-3d" | "godot-4";
  aiReady?: boolean;
  imageReady?: boolean;
  communityFixture?: boolean;
  managedProjects?: Array<{
    projectId: string;
    name: string;
    engineId: string;
    skeletonId: string;
    workspaceDir: string;
    updatedAt: string;
    previewRev: number | null;
    revisionCount: number;
    diskBytes: number;
    isExternal: boolean;
    missing: boolean;
    coverDataUrl: string | null;
  }>;
}): Promise<{
  page: Page;
  pageErrors: string[];
  consoleErrors: string[];
}> {
  page = await browser.newPage(createWorkbenchContextOptions({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" }));
  page.setDefaultTimeout(5000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (
      opts.communityFixture &&
      (url.href === `${COMMUNITY_PLAY_URL}?embed=1` ||
        url.href === `${COMMUNITY_PLAY_URL}?embed=1&lang=en` ||
        url.href === `${COMMUNITY_PLAY_URL}?embed=1&lang=zh-CN`)
    ) {
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Community game fixture</p>" });
    }
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><script>
          window.addEventListener("message", ({ data, origin, ports, source }) => {
            if (source !== parent || origin !== ${JSON.stringify(WORKBENCH_ORIGIN)}) return;
            if (data?.type !== "pm:bridge:connect" || ports.length !== 1) return;
            const port = ports[0];
            port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
            port.postMessage({
              type: "pm:bridge:projection",
              phase: "playing",
              protocolVersion: 1,
              sceneId: "track-1",
              seed: 101,
              tick: 120,
              ringsPassed: 1,
              totalRings: 6,
              score: 120,
              hull: 1,
              maxHull: 1,
              boostCharge: 0.5,
              objects: [
                {
                  sceneId: "track-1",
                  objectId: "hero-kart",
                  label: "\u4e3b\u89d2\u5361\u4e01\u8f66",
                  kind: "vehicle",
                  screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
                  tuningKeys: ["steerResponsiveness"],
                  editableProps: [
                    { key: "color", label: "\u8f66\u8eab\u4e3b\u8272", group: "material", type: "color", defaultValue: "#2563eb", applyPolicy: "live" }
                  ],
                  props: { color: "#2563eb" }
                }, {
                  sceneId: "track-1",
                  objectId: "world-art-recipe",
                  label: "\u89c6\u89c9\u5bb6\u65cf",
                  kind: "art_recipe",
                  pickable: false,
                  editableProps: [
                    { key: "artRecipeId", group: "material", type: "string", defaultValue: "kinetic-arcade-coastal", applyPolicy: "live" }
                  ],
                  props: { artRecipeId: "kinetic-arcade-coastal" }
                }
              ],
              viewport: { cssWidth: 960, cssHeight: 540, dpr: 1 }
            });
            port.onmessage = ({ data: req }) => {
              const { type, reqId, objectId, patch } = req;
              if (type === "pm:bridge:select") {
                parent.postMessage({ type: "qa:stage-selected", objectId }, origin);
                port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
              } else if (type === "pm:bridge:patch_object") {
                if (objectId === "world-art-recipe") {
                  parent.postMessage({ type: "qa:stage-art-patch", patch }, origin);
                }
                port.postMessage({
                  type: "pm:bridge:object_patched",
                  reqId,
                  ok: true,
                  objectId,
                  appliedKeys: Object.keys(patch || {}),
                  rejectedKeys: [],
                  props: patch || {},
                  appliedRevision: req.documentRevision ?? 1,
                  applyPolicy: req.applyPolicy ?? "live",
                  ack: {
                    ok: true,
                    entityId: objectId,
                    operationId: req.operationId,
                    appliedRevision: req.documentRevision ?? 1,
                    appliedProps: patch || {},
                    applyPolicy: req.applyPolicy ?? "live"
                  }
                });
              } else if (type === "pm:bridge:tune") {
                port.postMessage({
                  type: "pm:bridge:tuned",
                  reqId,
                  appliedKeys: Object.keys(req.patch || {}),
                  tuning: req.patch || {},
                  ack: {
                    ok: true,
                    operationId: req.operationId,
                    appliedRevision: req.documentRevision ?? 1,
                    appliedProps: req.patch || {},
                    applyPolicy: req.applyPolicy ?? "live"
                  }
                });
              } else if (type === "pm:bridge:teardown") {
                port.postMessage({ type: "pm:bridge:torn_down", reqId });
              }
            };
          });
        </script>`,
      });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    return workbenchDist.fulfillRoute(route, url.pathname);
  });

  const recipesPayload = ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]);

  await page.addInitScript(
    ({ hasProject, aiReady, imageReady, gameOrigin, session, recipes, communityPlayUrl, managedProjects, projectEngine }) => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      const uxQa: UxQaState = {
        artApplies: [],
        artUndos: 0,
        feelReplays: [],
        dispatchedEdits: [],
        shareRequests: [],
        importedFeedbackIds: [],
        selectedOnStage: [],
        stageArtPatches: [],
        stageArtAcks: [],
        createdProjects: [],
        submittedTurns: [],
      };
      window.addEventListener("message", ({ data, origin }) => {
        if (origin !== gameOrigin) return;
        if (data?.type === "qa:stage-selected") uxQa.selectedOnStage.push(data.objectId);
        if (data?.type === "qa:stage-art-patch") uxQa.stageArtPatches.push(data.patch);
      });

      let currentRecipeId: ArtRecipeFamilyId | "original" = "kinetic-arcade-coastal";
      const recipeHistory: (ArtRecipeFamilyId | "original")[] = [];
      const redoRecipes: (ArtRecipeFamilyId | "original")[] = [];
      let docRevision = 1;
      const paramValues: Record<string, number | boolean> = { steerResponsiveness: 1.8 };
      const now = () => new Date().toISOString();

      const makeCreatorSnapshot = () => ({
        projectId: "ux-proj-1",
        projectSessionId: session,
        projectSessionEpoch: 1,
        documentRevision: docRevision,
        activeRuntimeRevision: docRevision,
        lastStageAckRevision: docRevision,
        dirty: docRevision > 1,
        canUndo: recipeHistory.length > 0,
        canRedo: redoRecipes.length > 0,
        undoCount: recipeHistory.length,
        redoCount: redoRecipes.length,
        lastCheckpointId: "chk-v1-ux",
        documentView: {
          schemaVersion: 1,
          projectId: "ux-proj-1",
          engineId: projectEngine,
          skeletonId: "skyward-drift",
          documentRevision: docRevision,
          specs: [
            {
              key: "steerResponsiveness",
              label: "\u8f6c\u5411\u7075\u654f\u5ea6",
              type: "number",
              min: 0.5,
              max: 4.0,
              step: 0.1,
              defaultValue: 1.8,
              unit: "x",
              category: "feel",
            },
          ],
          values: { ...paramValues },
          entities: [
            {
              entityId: "hero-kart",
              sceneId: "track-1",
              label: "\u4e3b\u89d2\u5361\u4e01\u8f66",
              kind: "vehicle",
              tuningKeys: ["steerResponsiveness"],
              assetSlotId: null,
              editableProps: [
                {
                  key: "color",
                  label: "\u8f66\u8eab\u4e3b\u8272",
                  group: "material",
                  type: "color",
                  defaultValue: "#2563eb",
                  applyPolicy: "live",
                },
              ],
              props: { color: "#2563eb" },
            },
            {
              entityId: "world-art-recipe",
              sceneId: "main",
              label: "\u89c6\u89c9\u5bb6\u65cf (ArtRecipe)",
              kind: "art_recipe",
              tuningKeys: [],
              assetSlotId: null,
              editableProps: [
                {
                  key: "artRecipeId",
                  label: "\u89c6\u89c9\u5bb6\u65cf",
                  group: "material",
                  type: "string",
                  options: ["original", ...recipes.map((r) => r.family)],
                  defaultValue: "kinetic-arcade-coastal",
                  applyPolicy: "live",
                },
              ],
              props: { artRecipeId: currentRecipeId },
            },
          ],
          assetSlots: [],
          cameraEntityId: "main-camera",
        },
      });

      function changeRecipeHistory(redo: boolean) {
        const from = redo ? redoRecipes : recipeHistory;
        const to = redo ? recipeHistory : redoRecipes;
        if (!redo) uxQa.artUndos += 1;
        const prev = from.pop() ?? "kinetic-arcade-coastal";
        to.push(currentRecipeId);
        currentRecipeId = prev;
        docRevision += 1;
        const opId = (redo ? "redo-" : "undo-") + docRevision;
        return {
          result: {
            status: "accepted",
            operationId: opId,
            normalizedPatch: { artRecipeId: prev },
            impactScope: "object_prop",
            documentRevision: docRevision,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: makeCreatorSnapshot(),
          appliedCommand: {
            operationId: opId,
            projectSessionEpoch: 1,
            expectedDocumentRevision: docRevision - 1,
            target: { kind: "material", entityId: "world-art-recipe" },
            patch: { artRecipeId: prev },
            applyPolicy: "live",
            source: "undo_redo",
          },
        };
      }

      const makeProjectSnap = () => ({
        projectSessionId: session,
        project: {
          projectId: "ux-proj-1",
          name: "Coastal Kart",
          engineId: projectEngine,
          skeletonId: "skyward-drift",
        },
        workspaceDir: "/fixture/coastal-kart",
        pointers: { previewRev: 1, casVersion: 1, updatedAt: now() },
        syncState: { syncedCasVersion: 1, pendingSyncSourceRev: null },
        bootstrapState: "ready",
        config: {
          schemaVersion: 1,
          specs: [
            {
              key: "steerResponsiveness",
              label: "\u8f6c\u5411\u7075\u654f\u5ea6",
              type: "number",
              min: 0.5,
              max: 4.0,
              step: 0.1,
              defaultValue: 1.8,
              unit: "x",
              category: "feel",
            },
          ],
          values: { ...paramValues },
        },
        assetsManifest: null,
        constraints: null,
        preview: null,
        revisions: [
          {
            revision: 1,
            parentRevision: null,
            summary: "v1 playable",
            sourceRev: "a".repeat(64),
            artifactDigestHex: "b".repeat(64),
            artifactDigestLabel: "bbbbbbbbbbbb",
            evidenceId: "ev-1",
            piActiveLeafId: null,
            createdAt: now(),
          },
        ],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });

      const allFeedbacks: unknown[] = [];

      Object.assign(window, {
        uxQa,
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "codex-cli",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: Boolean(aiReady), modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
          }),
          listConfiguredProviders: async () => imageReady ? ["openai"] : [],
          getByokPresets: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => {
            if (managedProjects && managedProjects.length > 0) return managedProjects;
            if (!hasProject) return [];
            const snap = makeProjectSnap();
            return [{
              projectId: snap.project.projectId,
              name: snap.project.name,
              engineId: snap.project.engineId,
              skeletonId: snap.project.skeletonId,
              workspaceDir: snap.workspaceDir,
              updatedAt: snap.pointers.updatedAt,
              previewRev: snap.pointers.previewRev,
              revisionCount: snap.revisions.length,
              diskBytes: 0,
              isExternal: false,
              missing: false,
              coverDataUrl: null,
            }];
          },
          createManagedProject: async (req: { name?: string; skeletonId?: string; initialPrompt?: string }) => {
            uxQa.createdProjects.push({
              ...(req.name !== undefined ? { name: req.name } : {}),
              ...(req.skeletonId !== undefined ? { skeletonId: req.skeletonId } : {}),
              ...(req.initialPrompt !== undefined ? { initialPrompt: req.initialPrompt } : {}),
            });
            return makeProjectSnap();
          },
          submitAgentTurn: async (req: { prompt?: string }) => {
            uxQa.submittedTurns.push({ ...(req.prompt !== undefined ? { prompt: req.prompt } : {}) });
            return { committed: true, turnId: "turn-ux-1", revision: { revision: 1, summary: "\u66f4\u65b0\u5df2\u5b8c\u6210" } };
          },
          getProjectStorageStats: async () => null,
          getProjectState: async () => (hasProject ? makeProjectSnap() : null),
          getChatHistory: async () => ({ revision: 1, items: [] }),
          getRevisionSummary: async () => ({ configValues: { ...paramValues } }),
          startPreview: async () => ({
            projectSessionId: session,
            baseUrl: `${gameOrigin}/`,
            origin: gameOrigin,
            bridgeNonce: "ux-nonce",
            revision: 1,
            seed: 101,
            sceneId: "track-1",
          }),
          getCreatorSessionState: async () => makeCreatorSnapshot(),
          dispatchEditCommand: async ({
            command,
          }: {
            command: { operationId: string; target: unknown; patch: Record<string, number | boolean | string>; source: string };
          }) => {
            uxQa.dispatchedEdits.push({
              target: command.target,
              patch: command.patch,
              source: command.source,
            });
            for (const [k, v] of Object.entries(command.patch)) {
              if (typeof v === "number" || typeof v === "boolean") paramValues[k] = v;
            }
            if (command.patch.artRecipeId === "original") {
              recipeHistory.push(currentRecipeId);
              redoRecipes.length = 0;
              currentRecipeId = "original";
            }
            docRevision += 1;
            return {
              result: {
                status: "accepted",
                operationId: command.operationId,
                normalizedPatch: command.patch,
                impactScope: "declared_param",
                documentRevision: docRevision,
                requiresBuild: false,
                applyPolicy: "live",
              },
              snapshot: makeCreatorSnapshot(),
            };
          },
          ackStageRevision: async (req: { entityId?: string; appliedRevision: number }) => {
            if (req.entityId === "world-art-recipe") uxQa.stageArtAcks.push(req.appliedRevision);
            return {
              accepted: true,
              ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" },
              snapshot: makeCreatorSnapshot(),
            };
          },
          undoEditCommand: async () => changeRecipeHistory(false),
          redoEditCommand: async () => changeRecipeHistory(true),
          listArtRecipes: async () => ({
            defaultFamilyId: "sunlit-craft-ceramic",
            recipes,
          }),
          applyArtRecipe: async ({ recipeId }: { recipeId: ArtRecipeFamilyId }) => {
            uxQa.artApplies.push(recipeId);
            recipeHistory.push(currentRecipeId);
            redoRecipes.length = 0;
            currentRecipeId = recipeId;
            docRevision += 1;
            const recipe = recipes.find((r) => r.family === recipeId) ?? recipes[0]!;
            return {
              result: {
                status: "accepted",
                operationId: `art-${docRevision}`,
                normalizedPatch: { artRecipeId: recipeId },
                impactScope: "object_prop",
                documentRevision: docRevision,
                requiresBuild: false,
                applyPolicy: "live",
              },
              snapshot: makeCreatorSnapshot(),
              recipe,
              runtimeBinding: {},
              entityId: "world-art-recipe",
            };
          },
          runFeelABReplay: async (req: {
            bookmarkId: string;
            variantA: Record<string, number | boolean>;
            variantB: Record<string, number | boolean>;
          }) => {
            uxQa.feelReplays.push(req);
            return {
              projectId: "ux-proj-1",
              bookmarkId: req.bookmarkId,
              bookmarkLabel: "\u6838\u5fc3\u52a8\u4f5c\u4e3b\u7247\u6bb5",
              capabilityPack: "action-driving",
              seed: 101,
              totalTicks: 110,
              wallClockMs: 1.8,
              deterministic: true,
              variantA: req.variantA,
              variantB: req.variantB,
              metrics: [
                {
                  key: "meanTurnRadiusMeters",
                  labelZh: "\u5e73\u5747\u8fc7\u5f2f\u534a\u5f84",
                  unit: "m",
                  valueA: 12.2,
                  valueB: 9.8,
                  delta: -2.4,
                  betterDirection: "lower",
                },
                {
                  key: "brakingDistanceMeters",
                  labelZh: "\u5236\u52a8\u8ddd\u79bb",
                  unit: "m",
                  valueA: 8.4,
                  valueB: 8.1,
                  delta: -0.3,
                  betterDirection: "lower",
                },
              ],
              summaryZh: "\u5df2\u4ece\u56fa\u5b9a\u4e66\u7b7e\u5b8c\u6210 110 \u6b65\u65e0\u5899\u949f\u91cd\u653e\uff0c\u68c0\u6d4b\u5230 2 \u9879\u624b\u611f\u6307\u6807\u53d8\u5316\u3002",
            };
          },
          getQualificationReport: async () => ({
            schemaVersion: 1,
            projectId: "ux-proj-1",
            checkpointId: "v1",
            layers: {
              engineering_runnable: {
                layer: "engineering_runnable",
                status: "passed",
                coverageScope: "browser_integration",
                fullBrowserIntegrationVerified: true,
                buildSucceeded: true,
                assetIntegrityOk: true,
                offlineCompliant: true,
                hardDefects: [],
                summary: "\u6d4f\u89c8\u5668\u96c6\u6210\u53ef\u8fd0\u884c\u5df2\u901a\u8fc7\u3002",
              },
              explicit_requirements: {
                layer: "explicit_requirements",
                status: "passed",
                requirements: [],
                milestonesCovered: ["first_impression", "core_action", "restart_continue"],
                milestonesFailed: [],
                milestonesMissing: [],
                summary: "\u6838\u5fc3\u663e\u5f0f\u9700\u6c42\u5df2\u901a\u8fc7\u3002",
              },
              target_device_budget: {
                layer: "target_device_budget",
                status: "unverified_on_target_device",
                budgetCalibrationStatus: "provisional_pending_device_calibration",
                perDevice: [
                  {
                    profileId: "desktop_baseline",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "desktop_dual_viewport",
                    reasons: ["\u684c\u9762\u89c6\u53e3\u6a21\u62df\u4e0d\u4ee3\u8868\u771f\u673a\u901a\u8fc7"],
                  },
                  {
                    profileId: "ios_safari_min",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "none",
                    reasons: ["\u5c1a\u672a\u5728 iOS Safari \u771f\u673a\u9a8c\u8bc1"],
                  },
                  {
                    profileId: "android_chrome_min",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "none",
                    reasons: ["\u5c1a\u672a\u5728 Android Chrome \u771f\u673a\u9a8c\u8bc1"],
                  },
                ],
                unverifiedProfiles: ["desktop_baseline", "ios_safari_min", "android_chrome_min"],
                failedProfiles: [],
                metricSeparationDisclaimers: ["rAF \u56de\u8c03\u8282\u594f ≠ GPU \u6e32\u67d3\u5e27\u7387"],
                summary: "\u5f85\u771f\u673a\u9a8c\u8bc1",
              },
              human_preference: {
                layer: "human_preference",
                status: "unverified",
                blindProtocolVerified: false,
                participantCount: 0,
                thresholdsMet: false,
                reasons: ["\u5f85\u771f\u4eba\u76f2\u8bc4"],
                summary: "\u5f85\u771f\u4eba\u76f2\u8bc4",
              },
            },
            highQualityBadge: {
              eligible: false,
              label: "not_eligible",
              blockingLayers: ["target_device_budget", "human_preference"],
              honestSummary: "\u5f85\u771f\u673a\u9a8c\u8bc1\u4e0e\u771f\u4eba\u76f2\u8bc4",
            },
            generatedAt: now(),
          }),
          createStatefulShareBundle: async ({ channel }: { channel: "lan_qr" | "public_static" }) => {
            uxQa.shareRequests.push({ channel });
            if (channel === "public_static") {
              throw new Error(
                "public_static sharing requires explicit hosting provider credentials (Cloudflare Pages, GitHub Pages, or S3/R2).",
              );
            }
            return {
              sharePayload: {
                schemaVersion: 1,
                shareId: "share-lan-ux1",
                projectId: "ux-proj-1",
                projectTitle: "Coastal Kart",
                channel: "lan_qr",
                requiresCredentials: false,
                hostingProvider: "lan-preview",
                isPubliclyReachable: false,
                shareCheckpointId: "chk-v1-ux",
                documentRevision: docRevision,
                artifactDigest: "b".repeat(64),
                shareUrl: "http://192.168.1.50:43210/s/tok/?pm_share_chk=chk-v1-ux",
                qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/></svg>',
                targetDeviceProfile: "ios_safari_min",
                honestChannelNotice: "Zero-config LAN QR preview (same Wi-Fi network only; not publicly reachable on the internet).",
                createdAt: now(),
              },
              existingFeedbacks: allFeedbacks,
            };
          },
          importShareFeedback: async ({ feedback }: { feedback: string }) => {
            const parsed = typeof feedback === "string" ? JSON.parse(feedback) : feedback;
            uxQa.importedFeedbackIds.push(parsed.feedbackId);
            const stored = { feedback: parsed, shareChannel: "lan_qr", status: "open" };
            allFeedbacks.push(stored);
            return {
              stored,
              shareBindingStatus: "matched_registered_share",
              focusedSceneId: parsed.sceneId,
              focusedEntityId: parsed.entityId ?? null,
              bookmarkId: parsed.replayBookmark.bookmarkId,
              bookmarkTick: parsed.replayBookmark.tick,
              bookmarkLabel: parsed.replayBookmark.label,
              candidateEditableTargets: [
                { kind: "material", key: "color", entityId: "hero-kart", label: "\u4e3b\u89d2\u5361\u4e01\u8f66 · \u8f66\u8eab\u4e3b\u8272" },
              ],
              sessionSnapshot: makeCreatorSnapshot(),
              allFeedbacks,
            };
          },
          copyTextToClipboard: async () => ({ ok: true }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          notifyTurnFinished: async () => ({ ok: true }),
          captureStageFrame: async () => {
            if (!communityPlayUrl) return { dataUrl: null };
            const canvas = document.createElement("canvas");
            canvas.width = 160;
            canvas.height = 90;
            return { dataUrl: canvas.toDataURL() };
          },
          listWorkspaceFiles: async () => [],
          listExportTargetProfiles: async () => [],
          ...(communityPlayUrl ? {
            listProjectSkills: async () => ({ skills: [{
              slug: "fixture-skill", name: "Fixture Skill", description: "Fixture skill for completion",
              scope: "project", editable: true,
            }] }),
            cloudGetAuthStatus: async () => ({
              signedIn: true,
              portalOrigin: new URL(communityPlayUrl).origin,
              user: { id: "fixture-author", handle: "fixture", displayName: "Fixture Author" },
            }),
            cloudFetchFeed: async () => ({
              source: "d1",
              nextCursor: null,
              items: [{
                releaseId: "community0001",
                title: "Community Game",
                engineId: "phaser-2d",
                tags: [],
                author: { id: "fixture-author", handle: "fixture", displayName: "Fixture Author" },
                playUrl: communityPlayUrl,
                viewCount: 0,
              }],
            }),
            cloudRecordView: async ({ releaseId }: { releaseId: string }) => ({ releaseId, counted: true, viewCount: 1 }),
          } : {}),
        },
      });
    },
    {
      hasProject: opts.hasProject,
      aiReady: Boolean(opts.aiReady),
      imageReady: Boolean(opts.imageReady),
      gameOrigin: GAME_ORIGIN,
      session: SESSION,
      recipes: recipesPayload,
      communityPlayUrl: opts.communityFixture ? COMMUNITY_PLAY_URL : null,
      managedProjects: opts.managedProjects ?? [],
      projectEngine: opts.projectEngine ?? "three-3d",
    },
  );

  // Allow a cold bundle load, then wait for Workbench initialization without blocking on unrelated media.
  await page.goto(`${WORKBENCH_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 15_000 });
  await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return { page, pageErrors, consoleErrors };
}

describe("Workbench Phase 2/3 Studio UX — Real Chromium Regression", () => {
  it("uses the same Godot compatibility for grouped exports and the factory select", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true, projectEngine: "godot-4" });
    await p.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setUiMode("developer"));
    await p.locator("#btn-export-zip").click();
    await p.locator("#cloud-publish-modal").waitFor({ state: "visible" });
    await p.locator('#cloud-publish-mode-bar [data-cloud-mode="self-host"]').click();
    await p.locator("#cloud-publish-selfhost-details > summary").click();
    await p.locator("#btn-open-share-feedback").click();
    const modal = p.locator("#export-factory-modal");
    const advanced = modal.locator("#export-extensions-details");
    await advanced.locator("summary").click();
    await modal.locator("#export-factory-legacy-config > summary").click();
    const select = modal.locator("#sel-export-factory-target");
    const run = modal.locator("#btn-export-factory-run");

    for (const profile of EXPORT_TARGET_PROFILE_LIST) {
      const supported = profile.supportedEngines.includes("godot-4");
      const selector = profile.surfaceTier === "core_web"
        ? `[data-core-export-id="${profile.id}"]`
        : `[data-extension-target-id="${profile.id}"]`;
      expect(await modal.locator(selector).isEnabled(), profile.id).toBe(supported);
      await select.selectOption(profile.id);
      expect(await run.isEnabled(), profile.id).toBe(supported);
    }
  });

  it("keeps Welcome & Composer inputs 0-jump and 0-flicker without any style dropdown DOM, sending pure user text", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: false });

    // Plan A: Home input bar has zero style dropdown trigger or popover menu DOM
    expect(await p.locator("#composer-fast-brief-bar").count()).toBe(0);
    expect(await p.locator("[data-art-pill-trigger]").count()).toBe(0);
    expect(await p.locator(".pm-art-pill-menu").count()).toBe(0);

    const welcomeInput = p.locator("#inp-welcome-hero-idea");
    const beforeWelcomeRect = await welcomeInput.boundingBox();

    // Type, simulate IME composition, and delete characters — assert 0px jump & 0 DOM flicker
    await welcomeInput.click();
    await p.keyboard.type("\u505a\u4e00\u6b3e\u6d77\u8fb9\u5361\u4e01\u8f66\u6f02\u79fb\u7ade\u901f", { delay: 15 });
    const cdp = await p.context().newCDPSession(p);
    await cdp.send("Input.imeSetComposition", { text: "saiche", selectionStart: 6, selectionEnd: 6 });
    await welcomeInput.evaluate((el) => (el as HTMLTextAreaElement).form!.requestSubmit());
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects)).toEqual([]);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await p.keyboard.press("Backspace");
    await p.keyboard.press("Backspace");

    const afterWelcomeRect = await welcomeInput.boundingBox();
    expect(afterWelcomeRect?.y).toBe(beforeWelcomeRect?.y);
    expect(afterWelcomeRect?.height).toBe(beforeWelcomeRect?.height);

    // Zero internal engineering jargon anywhere on the page
    const welcomeBodyText = await p.locator("#welcome-overlay").textContent();
    expect(welcomeBodyText).not.toContain("\u5168\u65b0\u81ea\u7814\u89c4\u5219");
    expect(welcomeBodyText).not.toContain("\u663e\u5f0f\u9700\u6c42");
    expect(welcomeBodyText).not.toContain("\u9996\u7248\u8303\u56f4 vs \u540e\u7eed\u6269\u5c55");
    expect(welcomeBodyText).not.toContain("\u521b\u4f5c\u524d\u89c4\u5212");

    // An original needs a connection. Keep the exact input until a second explicit submit.
    await p.locator("#btn-welcome-hero-create").click();
    await p.locator("#ai-settings-modal.open").waitFor();
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects)).toEqual([]);
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    await p.locator("#btn-ai-save-apply").click();
    expect(await welcomeInput.inputValue()).toBe("做一款海边卡丁车漂移");
    // Explicit template adaptation still enters the workspace without an account.
    await welcomeInput.fill("改编 reedlight-post 模板，做一款海边卡丁车漂移");
    await p.locator("#btn-welcome-hero-create").click();
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects.length),
    ).toBe(1);
    const created = await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects[0]);
    expect(created?.skeletonId).toBe("reedlight-post");

    // Workspace composer also has zero style dropdown DOM and 0px jump while typing + IME
    expect(await p.locator("#ws-composer-tools-slot #composer-fast-brief-bar").count()).toBe(0);
    expect(await p.locator("[data-art-pill-trigger]").count()).toBe(0);
    const composerInput = p.locator("#composer-input");
    expect(await composerInput.inputValue()).toBe("改编 reedlight-post 模板，做一款海边卡丁车漂移");
    await composerInput.fill("");

    const beforeComposerBox = await p.locator("#composer-box").boundingBox();
    const beforeComposerInputBox = await composerInput.boundingBox();

    await composerInput.click();
    await p.keyboard.type("\u7ed9\u8d5b\u9053\u52a0\u4e0a\u96e8\u591c\u9713\u8679\u8def\u706f", { delay: 15 });
    await cdp.send("Input.imeSetComposition", { text: "deng", selectionStart: 4, selectionEnd: 4 });
    await composerInput.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    for (let line = 0; line < 4; line++) await p.keyboard.press("Shift+Enter");
    expect(await composerInput.inputValue()).toContain("\n\n\n\n");
    expect((await composerInput.boundingBox())?.height).toBe(beforeComposerInputBox?.height);
    for (let line = 0; line < 4; line++) await p.keyboard.press("Backspace");

    const afterComposerBox = await p.locator("#composer-box").boundingBox();
    const afterComposerInputBox = await composerInput.boundingBox();
    expect(afterComposerBox?.height).toBe(beforeComposerBox?.height);
    expect(afterComposerInputBox?.y).toBe(beforeComposerInputBox?.y);
    expect(afterComposerInputBox?.height).toBe(beforeComposerInputBox?.height);

    const composerPaneText = await p.locator(".chat-pane").textContent();
    expect(composerPaneText).not.toContain("\u5168\u65b0\u81ea\u7814\u89c4\u5219");
    expect(composerPaneText).not.toContain("\u663e\u5f0f\u9700\u6c42");
    expect(composerPaneText).not.toContain("\u9996\u7248\u8303\u56f4 vs \u540e\u7eed\u6269\u5c55");
    expect(composerPaneText).not.toContain("\u521b\u4f5c\u524d\u89c4\u5212");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("opens a named template and submits pure user follow-up prompts without manual style suffix", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: false, aiReady: true });
    await p.locator("#inp-welcome-hero-idea").fill("reedlight-post");
    await p.locator("#inp-welcome-hero-idea").press("Enter");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects[0]?.skeletonId))
      .toBe("reedlight-post");
    const composer = p.locator("#composer-input");
    await expect.poll(() => composer.inputValue()).toBe("reedlight-post");
    await composer.fill("\u8ba9\u90ae\u8239\u7ecf\u8fc7\u6728\u6865\u65f6\u54cd\u8d77\u4e00\u58f0\u94c3\u94db");
    const height = (await composer.boundingBox())?.height;
    await composer.press("Enter");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns[0]?.prompt))
      .toBe("\u8ba9\u90ae\u8239\u7ecf\u8fc7\u6728\u6865\u65f6\u54cd\u8d77\u4e00\u58f0\u94c3\u94db");
    await expect.poll(() => composer.inputValue()).toBe("");
    expect((await composer.boundingBox())?.height).toBe(height);
  });

  it("keeps stage thumbnail presets reachable and legible at 960px and 560px in both themes", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true });

    for (const vp of [{ width: 960, height: 720 }, { width: 560, height: 760 }]) {
      await p.setViewportSize(vp);
      const dock = p.locator("#stage-art-recipe-bar");
      await dock.waitFor({ state: "visible" });
      const layout = await dock.evaluate((node) => {
        const grid = node.querySelector(".pm-art-switcher-grid")!;
        const stage = document.querySelector("iframe")!;
        const composerFoot = document.querySelector(".composer-foot")!;
        return {
          dockWidth: node.clientWidth,
          dockScrollWidth: node.scrollWidth,
          gridWidth: grid.clientWidth,
          dockHeight: node.clientHeight,
          stageHeight: stage.getBoundingClientRect().height,
          composerFootOverflow: composerFoot.scrollWidth - composerFoot.clientWidth,
        };
      });
      expect(layout.dockScrollWidth).toBeLessThanOrEqual(layout.dockWidth + 1);
      expect(layout.gridWidth).toBeLessThanOrEqual(layout.dockWidth);
      expect(layout.dockHeight).toBeLessThanOrEqual(64);
      expect(layout.stageHeight).toBeGreaterThan(0);
      expect(layout.composerFootOverflow).toBeLessThanOrEqual(2);
      const lastPreset = dock.locator(".pm-art-card").last();
      await lastPreset.scrollIntoViewIfNeeded();
      expect(await lastPreset.isVisible()).toBe(true);

      for (const theme of ["dark", "light"] as const) {
        await p.evaluate((value) => {
          document.documentElement.dataset.theme = value;
          document.getElementById("appWindow")?.setAttribute("data-theme", value);
        }, theme);
        const cardContrast = await dock.locator('[data-art-recipe-id="kinetic-arcade-coastal"]').evaluate((node) => {
          const rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number);
          const lumen = (values: number[]) => values.reduce((total, value, i) => {
            const channel = value / 255;
            return total + (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
              * [0.2126, 0.7152, 0.0722][i]!;
          }, 0);
          const text = lumen(rgb(getComputedStyle(node.querySelector(".pm-art-card-name")!).color));
          const bg = lumen(rgb(getComputedStyle(document.getElementById("stage-art-recipe-bar")!).backgroundColor));
          return (Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05);
        });
        expect(cardContrast).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("mounts ArtRecipe switcher, Feel A/B replay, 4-layer honest qualification, grouped exports, and share feedback reflow cleanly in Creator Mode", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true });

    // 1. ArtRecipe 4-family visual thumbnail switcher visible right below stage in Creator Mode + Undo support
    const artBar = p.locator("#stage-art-recipe-bar");
    await artBar.waitFor({ state: "visible" });
    const artBarText = await artBar.textContent();
    expect(artBarText).toContain("\u753b\u98ce");
    expect(artBarText).toContain("\u6e29\u6696\u7c98\u571f");
    expect(artBarText).toContain("\u6696\u9633\u624b\u4f5c\u9676\u571f");
    expect(artBarText).toContain("\u660e\u5feb\u5361\u901a");
    expect(artBarText).toContain("\u6e05\u723d\u4eae\u8272\u8857\u673a");
    expect(artBarText).toContain("\u7cbe\u81f4\u5fae\u7f29");
    expect(artBarText).toContain("\u9ec4\u94dc\u73a9\u5177\u76d2");
    expect(artBarText).toContain("\u66ae\u5149\u6c1b\u56f4");
    expect(artBarText).toContain("\u9713\u8679\u66ae\u8272\u5149\u5f71");
    expect(artBarText).not.toContain("ArtRecipe");
    expect(artBarText).not.toContain("\u6e29\u6da6\u9676\u827a\u624b\u4f5c");
    expect(await artBar.locator(".pm-art-card").count()).toBe(4);
    expect(await artBar.locator(".pm-art-swatch").count()).toBe(0);

    // All 4 real 16:9 WebP thumbnails decode cleanly (naturalWidth > 0) and zero text labels truncate with ellipsis
    const thumbAudit = await artBar.evaluate(async (bar) => {
      const imgs = Array.from(bar.querySelectorAll<HTMLImageElement>("img.pm-art-thumb"));
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener("load", () => resolve(), { once: true });
                img.addEventListener("error", () => resolve(), { once: true });
                setTimeout(resolve, 2500);
              }),
        ),
      );
      const labels = Array.from(bar.querySelectorAll<HTMLElement>(".pm-art-card-name, .pm-art-card-sub"));
      return {
        imgCount: imgs.length,
        loadedCount: imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
        srcs: imgs.map((img) => img.getAttribute("src") ?? ""),
        truncatedLabels: labels
          .filter((el) => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === "ellipsis")
          .map((el) => el.textContent),
      };
    });
    expect(thumbAudit.imgCount).toBe(4);
    expect(thumbAudit.loadedCount).toBe(4);
    expect(thumbAudit.srcs.every((src) => src.startsWith("./media/art-style-") && src.endsWith(".webp"))).toBe(true);
    expect(thumbAudit.truncatedLabels).toEqual([]);

    // Also verify en-US labels and subtitles render completely with zero truncation
    await p.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    const enAudit = await artBar.evaluate((bar) => {
      const labels = Array.from(bar.querySelectorAll<HTMLElement>(".pm-art-card-name, .pm-art-card-sub"));
      return {
        text: bar.textContent ?? "",
        truncated: labels
          .filter((el) => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === "ellipsis")
          .map((el) => el.textContent),
      };
    });
    expect(enAudit.text).toContain("Warm Clay");
    expect(enAudit.text).toContain("Sunlit matte craft");
    expect(enAudit.text).toContain("Bright Arcade");
    expect(enAudit.text).toContain("Crisp vibrant cel");
    expect(enAudit.text).toContain("Miniature Craft");
    expect(enAudit.text).toContain("Brass toy diorama");
    expect(enAudit.text).toContain("Twilight Noir");
    expect(enAudit.text).toContain("Moody neon dusk");
    expect(enAudit.truncated).toEqual([]);
    await p.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("zh-CN"));

    await artBar.locator('[data-art-recipe-id="sunlit-craft-ceramic"]').click();
    await expect.poll(() =>
      artBar.locator('[data-art-recipe-id="sunlit-craft-ceramic"]').getAttribute("aria-pressed"),
    ).toBe("true");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.length),
    ).toBe(1);

    // Undo restores previous visual family
    const undoBtn = artBar.locator('[data-art-action="undo"]');
    // The iframe reports a patch before the MessagePort round trip completes.
    // Wait for the host to acknowledge this revision and unlock undo.
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtAcks)).toEqual([2]);
    await expect.poll(() => undoBtn.isEnabled()).toBe(true);
    await p.keyboard.press("ControlOrMeta+z");
    await expect.poll(() =>
      artBar.locator('[data-art-recipe-id="kinetic-arcade-coastal"]').getAttribute("aria-pressed"),
    ).toBe("true");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.map((patch) => patch.artRecipeId)),
    ).toEqual(["sunlit-craft-ceramic", "kinetic-arcade-coastal"]);
    await p.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.map((patch) => patch.artRecipeId)),
    ).toEqual(["sunlit-craft-ceramic", "kinetic-arcade-coastal", "sunlit-craft-ceramic"]);
    await artBar.locator('[data-art-action="reset"]').click();
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.at(-1)?.artRecipeId))
      .toBe("original");
    expect(await artBar.locator('.pm-art-card[aria-pressed="true"]').count()).toBe(0);
    await p.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.at(-1)?.artRecipeId))
      .toBe("sunlit-craft-ceramic");

    // 2. Replay the feel comparison without waiting for real time, then adopt the edit.
    await p.locator('#stage-tabs [data-tab="tuning"]').click();
    const feelPanel = p.locator("#studio-feel-ab-panel");
    await feelPanel.waitFor({ state: "visible" });
    await feelPanel.locator('[data-feel-action="run"]').click();
    await expect.poll(() => feelPanel.textContent()).toContain("\u5e73\u5747\u8fc7\u5f2f\u534a\u5f84");
    expect(await feelPanel.textContent()).toContain("-2.4 m");

    await feelPanel.locator('[data-feel-action="adopt"]').click();
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.dispatchedEdits.filter((edit) => (edit.target as { kind: string }).kind === "param").length),
    ).toBe(1);

    // 3. Single-click Publish opens #cloud-publish-modal directly -> Export -> Advanced -> Qualification & Feedback modal
    expect(await p.locator("#exportPopover").count()).toBe(0);
    await p.locator("#btn-export-zip").click();
    await p.locator("#cloud-publish-modal").waitFor({ state: "visible" });
    await p.locator('#cloud-publish-mode-bar [data-cloud-mode="self-host"]').click();
    await p.locator("#cloud-publish-selfhost-details > summary").click();
    await p.locator("#btn-open-share-feedback").click();
    const modal = p.locator("#export-factory-modal");
    await modal.waitFor({ state: "visible" });

    // Detailed 4-layer honest qualification badges
    const modalQualText = await p.locator("#export-modal-qualification").textContent();
    expect(modalQualText).toContain("\u5de5\u7a0b\u53ef\u8fd0\u884c");
    expect(modalQualText).toContain("\u663e\u5f0f\u9700\u6c42");
    expect(modalQualText).toContain("\u76ee\u6807\u8bbe\u5907");
    expect(modalQualText).toContain("\u5ba1\u7f8e\u504f\u597d");
    expect(modalQualText).toContain("iOS Safari \u771f\u673a\uff1a\u5f85\u771f\u673a\u9a8c\u8bc1");
    expect(modalQualText).toContain("\u684c\u9762\u89c6\u53e3\u6a21\u62df\u4e0d\u4ee3\u8868\u624b\u673a\u771f\u673a\u901a\u8fc7");

    // 3 core Web exports default expanded + advanced extensions & scaffolds default collapsed
    const groupedPanel = p.locator("#export-grouped-panel");
    expect(await groupedPanel.locator("[data-core-export-id]").count()).toBe(3);
    const advDetails = groupedPanel.locator("#export-extensions-details");
    expect(await advDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);

    // Expand advanced extensions and verify the scaffold badges.
    await advDetails.locator("summary").click();
    expect(await advDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true);
    expect(await advDetails.locator(".pm-scaffold-tag").count()).toBeGreaterThanOrEqual(4);
    expect(await advDetails.locator("[data-extension-target-id]").count()).toBe(14);
    const selectedProfile = modal.locator("#sel-export-factory-target");
    const availableProfiles = selectedProfile.locator("option");
    expect(await availableProfiles.evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value)))
      .toEqual(EXPORT_TARGET_PROFILE_LIST.map(({ id }) => id));
    expect(await selectedProfile.locator('option[value="meta"]').textContent()).toContain(".html · ≤2 MB");
    expect(await selectedProfile.evaluate((el: HTMLSelectElement) =>
      Array.from(el.options).filter((option) => !option.hidden).map((option) => option.value),
    )).toEqual(["itch-zip"]);

    await advDetails.locator('[data-extension-target-id="mraid"]').click();
    expect(await selectedProfile.inputValue()).toBe("mraid");
    expect(await selectedProfile.evaluate((el: HTMLSelectElement) => {
      const option = el.selectedOptions[0]!;
      const group = option.parentElement as HTMLOptGroupElement;
      return !option.disabled && !group.disabled && getComputedStyle(option).display !== "none" &&
        getComputedStyle(group).display !== "none";
    })).toBe(true);
    expect(await modal.locator("#btn-export-factory-run").isEnabled()).toBe(true);

    // 4. Stateful share bundle (LAN zero-config vs honest public_static credential requirement)
    const fbPanel = p.locator("#studio-share-feedback-panel");
    await fbPanel.locator('[data-share-action="generate"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("LAN \u514d\u914d\u7f6e · \u4ec5\u9650\u540c Wi-Fi");
    expect(await fbPanel.locator(".pm-share-qr-thumb").isVisible()).toBe(true);

    // Public static fails closed honestly when credentials are not configured
    await fbPanel.locator('[data-share-channel="public_static"]').click();
    await fbPanel.locator('[data-share-action="generate"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("public_static sharing requires");

    // Import stateful player feedback and locate hero-kart in stage object inspector
    const feedbackPayload = {
      schemaVersion: 1,
      feedbackId: "fb-e2e-1",
      shareId: "share-lan-ux1",
      shareCheckpointId: "chk-v1-ux",
      artifactDigest: "b".repeat(64),
      sceneId: "track-1",
      entityId: "hero-kart",
      replayBookmark: {
        schemaVersion: 1,
        bookmarkId: "bm-turn-2",
        label: "2\u53f7\u5f2f",
        milestone: "core_action",
        seed: 101,
        rngState: 9,
        tick: 42,
        elapsedSec: 0.7,
        documentRevision: 1,
        paramValues: { steerResponsiveness: 1.8 },
        entityProps: { "hero-kart": { color: "#2563eb" } },
        moduleSnapshots: {},
      },
      deviceProfile: "ios_safari_min",
      category: "feel_issue",
      note: "2\u53f7\u5f2f\u8f6c\u5411\u7565\u91cd\u4e14\u8f66\u8eab\u989c\u8272\u504f\u6697",
      submittedAt: new Date().toISOString(),
    };
    await fbPanel.locator("#inp-share-feedback-json").fill(JSON.stringify(feedbackPayload));
    await fbPanel.locator('[data-feedback-action="import"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("\u573a\u666f track-1 · \u5bf9\u8c61 hero-kart · \u4e66\u7b7e bm-turn-2 @t42");

    // Locate object -> closes publish modal, selects hero-kart on stage, opens object inspector
    await fbPanel.locator('[data-feedback-locate="fb-e2e-1"]').click();
    await modal.waitFor({ state: "hidden" });
    await p.locator("#stage-object-inspector").waitFor({ state: "visible" });
    expect(await p.locator("#stage-object-inspector").textContent()).toContain("\u4e3b\u89d2\u5361\u4e01\u8f66");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.selectedOnStage),
    ).toContain("hero-kart");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("anchors #verPopover below #verBtn, keeps template draft clickable with Save as v1, and executes 1-click rollback to v(N-1)", async () => {
    // Keep repeated blank-to-game navigations cross-origin without swapping renderer processes.
    const workbenchOrigin = "http://127.0.0.1:41730";
    page = await browser.newPage(createWorkbenchContextOptions({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" }));
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === GAME_ORIGIN) {
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Game</title>" });
      }
      if (url.origin !== workbenchOrigin) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(({ gameOrigin, session }) => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      window.localStorage.removeItem("pressmake.locale");
      const now = () => new Date().toISOString();
      let casVersion = 1;
      let previewRev: number | null = null;
      let revisions: Array<{
        revision: number;
        parentRevision: number | null;
        summary: string;
        sourceRev: string;
        artifactDigestHex: string;
        artifactDigestLabel: string;
        evidenceId: string;
        piActiveLeafId: null;
        createdAt: string;
      }> = [];
      const calls = { bootstraps: 0, rollbacks: [] as number[] };

      const makeSnap = () => ({
        projectSessionId: session,
        project: { projectId: "ver-ux-1", name: "Sunlit Cove", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        workspaceDir: "/fixture/sunlit-cove",
        pointers: { previewRev, casVersion, updatedAt: now() },
        syncState: { syncedCasVersion: casVersion, pendingSyncSourceRev: null },
        bootstrapState: revisions.length > 0 ? "ready" : "uninitialized",
        config: {
          schemaVersion: 1,
          specs: [{ key: "turnRate", label: "\u8235\u5411\u7075\u654f\u5ea6", type: "number", min: 1.5, max: 5, step: 0.1, defaultValue: 3.1 }],
          values: { turnRate: 3.1 },
        },
        assetsManifest: null,
        constraints: null,
        preview: null,
        revisions: [...revisions],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
      });

      Object.assign(window, {
        verUxQa: {
          calls,
          seedThreeRevisions: () => {
            revisions = [
              { revision: 1, parentRevision: null, summary: "\u521d\u59cb\u53ef\u73a9\u7248", sourceRev: "a".repeat(64), artifactDigestHex: "1".repeat(64), artifactDigestLabel: "111111111111", evidenceId: "e1", piActiveLeafId: null, createdAt: now() },
              { revision: 2, parentRevision: 1, summary: "\u5f3a\u5316\u6f02\u79fb\u624b\u611f", sourceRev: "b".repeat(64), artifactDigestHex: "2".repeat(64), artifactDigestLabel: "222222222222", evidenceId: "e2", piActiveLeafId: null, createdAt: now() },
              { revision: 3, parentRevision: 2, summary: "\u65b0\u589e\u6d77\u6e7e\u706f\u5854", sourceRev: "c".repeat(64), artifactDigestHex: "3".repeat(64), artifactDigestLabel: "333333333333", evidenceId: "e3", piActiveLeafId: null, createdAt: now() },
            ];
            previewRev = 3;
            casVersion = 5;
          },
        },
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => ({ platform: "darwin", arch: "arm64", appVersion: "0.2.0", electronVersion: "35", nodeVersion: "22" }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          getAiSettings: async () => ({ activeEngine: "pi-byok", byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" }, codex: { enabled: false, projectPermissions: {} } }),
          listConfiguredProviders: async () => [],
          getByokPresets: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          getProjectState: async () => makeSnap(),
          getChatHistory: async () => ({ revision: previewRev ?? 0, items: [] }),
          listProjectSkills: async () => [],
          startPreview: async ({ revision }: { revision?: number }) => ({
            projectSessionId: session,
            baseUrl: `${gameOrigin}/`,
            origin: gameOrigin,
            bridgeNonce: "",
            revision: revision ?? previewRev,
            isPrebuiltSample: (revision ?? previewRev) === null,
            seed: 42,
            sceneId: "main",
          }),
          ensureV1Bootstrapped: async () => {
            calls.bootstraps += 1;
            revisions = [
              { revision: 1, parentRevision: null, summary: "\u6a21\u677f\u9996\u7248 v1", sourceRev: "a".repeat(64), artifactDigestHex: "1".repeat(64), artifactDigestLabel: "111111111111", evidenceId: "e1", piActiveLeafId: null, createdAt: now() },
            ];
            previewRev = 1;
            casVersion += 1;
            return { committed: true, revision: revisions[0] };
          },
          submitRollback: async ({ targetRevision }: { targetRevision: number }) => {
            calls.rollbacks.push(targetRevision);
            previewRev = targetRevision;
            casVersion += 1;
            const rev = revisions.find((r) => r.revision === targetRevision)!;
            return { committed: true, revision: rev, rollbackTimingMs: { sqlCommitMs: 4, totalMs: 12 } };
          },
        },
      });
    }, { gameOrigin: GAME_ORIGIN, session: SESSION });

    await page.goto(workbenchOrigin);
    await page.evaluate(() => (window as unknown as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // 1. The clean pre-v1 template pill opens the version menu below the version button.
    const verBtn = page.locator("#verBtn");
    await expect.poll(() => verBtn.isEnabled()).toBe(true);
    expect(await page.locator("#verBtnLabel").textContent()).toBe("\u6a21\u677f\u539f\u7248");
    expect(await page.locator("#verBtnDot").evaluate((el) => el.classList.contains("amber"))).toBe(false);
    expect(await page.locator("#verBtnDot").evaluate((el) => el.classList.contains("hidden"))).toBe(true);

    await verBtn.click();
    const verPop = page.locator("#verPopover");
    await verPop.waitFor({ state: "visible" });

    const btnBox = await verBtn.boundingBox();
    const popBox = await verPop.boundingBox();
    expect(btnBox).not.toBeNull();
    expect(popBox).not.toBeNull();
    // Anchored directly below #verBtn on the left (NEVER top-right!)
    expect(Math.abs(popBox!.x - btnBox!.x)).toBeLessThanOrEqual(24);
    expect(popBox!.x).toBeLessThan(400);
    expect(popBox!.y).toBeGreaterThanOrEqual(btnBox!.y + btnBox!.height);
    expect(popBox!.y).toBeLessThanOrEqual(btnBox!.y + btnBox!.height + 24);
    expect(await verPop.textContent()).toContain("\u5f53\u524d\u4e3a\u5185\u7f6e\u6a21\u677f\u539f\u7248");

    // Save the first version and check the updated pill.
    await verPop.locator('[data-ver-action="save-template-v1"]').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { verUxQa: { calls: { bootstraps: number } } }).verUxQa.calls.bootstraps)).toBe(1);
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v1");

    // Saving updates the pill before the frame completes its blank -> game
    // navigation. Never seed a new history while the first mount is in flight.
    const waitForMounted = async (revision: number) => {
      await page.waitForFunction(expected =>
        (window as unknown as UxFixtureWindow).__PM_WORKBENCH_TEST__.getState().currentPreview?.revision === expected,
      revision);
      const game = page.frameLocator("#stage-frame").locator("title");
      expect(await game.evaluate(el => el.ownerDocument.location.origin)).toBe(GAME_ORIGIN);
      expect(await page.locator("#stage-frame").evaluate(el => (el as HTMLIFrameElement).contentDocument === null)).toBe(true);
    };
    await waitForMounted(1);

    // 2. Multi-revision state (v1..v3): #verBtn shows "v3", popover anchors below #verBtn & 1-click rollback goes to v2!
    await page.evaluate(async () => {
      (window as unknown as { verUxQa: { seedThreeRevisions(): void } }).verUxQa.seedThreeRevisions();
      await (window as unknown as { __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> } }).__PM_WORKBENCH_TEST__.syncFromHost();
    });
    await page.evaluate(async (gameOrigin) => {
      await (window as unknown as { __PM_WORKBENCH_TEST__: { mountPreview(p: unknown, b: boolean): Promise<unknown> } }).__PM_WORKBENCH_TEST__.mountPreview(
        { projectSessionId: "ux-fixture-session", baseUrl: gameOrigin + "/", origin: gameOrigin, bridgeNonce: "", revision: 3, isPrebuiltSample: false, seed: 42, sceneId: "main" },
        false,
      );
      await (window as unknown as { __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> } }).__PM_WORKBENCH_TEST__.syncFromHost();
    }, GAME_ORIGIN);
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v3");
    await waitForMounted(3);

    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    expect(await verPop.locator('[data-ver-action="quick-rollback"]').textContent()).toContain("\u4e00\u952e\u56de\u9000\u5230 v2");
    expect(await verPop.locator("#ver-list .pop-row.current").textContent()).toContain("\u5f53\u524d");

    // CSS clamps the popover even if JavaScript has not caught up with the resize yet.
    await page.evaluate(() => {
      window.addEventListener("resize", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    });
    await page.setViewportSize({ width: 340, height: 205 });
    const resizedBox = await verPop.boundingBox();
    expect(resizedBox).not.toBeNull();
    expect(resizedBox!.x).toBeGreaterThanOrEqual(8);
    expect(resizedBox!.x + resizedBox!.width).toBeLessThanOrEqual(340 - 8 + 1);
    expect(resizedBox!.y + resizedBox!.height).toBeLessThanOrEqual(205 - 8 + 1);
    expect(await verPop.evaluate((el) => el.style.right)).toBe("auto");
    await page.setViewportSize({ width: 960, height: 720 });

    // Leaving the popover for the composer preserves the text field's undo shortcut.
    await page.locator("#composer-input").focus();
    await verPop.waitFor({ state: "hidden" });
    await page.keyboard.press("Meta+z");
    expect(await page.evaluate(() => (window as unknown as { verUxQa: { calls: { rollbacks: number[] } } }).verUxQa.calls.rollbacks)).toEqual([]);

    // The trigger's arrow key enters the version actions, and Enter performs 1-click rollback.
    await verBtn.focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.verAction)).toBe("quick-rollback");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as unknown as { verUxQa: { calls: { rollbacks: number[] } } }).verUxQa.calls.rollbacks)).toEqual([2]);
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v2");

    await waitForMounted(2);

    // Esc closes popover and returns focus to #verBtn
    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await verPop.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("verBtn");

    // Switch to en-US -> clean English copy across topbar & popover, zero mixed zh/en or raw i18n keys
    await page.evaluate(() => (window as unknown as { __PM_WORKBENCH_TEST__: { setLocale(l: "en-US"): void } }).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    expect(await page.locator("#btn-rail-home").textContent()).toContain("Home");
    expect(await page.locator('#stage-tabs [data-tab="game"]').textContent()).toBe("Play");
    expect(await page.locator('#stage-tabs [data-tab="tuning"]').textContent()).toBe("Tuning");
    expect(await page.locator('#stage-tabs [data-tab="assets"]').textContent()).toBe("Assets");
    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    const enPopText = await verPop.textContent();
    expect(enPopText).toContain("Roll back to v1");
    expect(enPopText).toContain("Current");
    expect(enPopText).not.toContain("ver.pop.");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("renders compact model & thinking depth switcher with search, recent recall, all-models expand, settings sync, and Esc close", async () => {
    page = await browser.newPage(createWorkbenchContextOptions({ viewport: { width: 1360, height: 860 }, locale: "zh-CN" }));
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(() => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      window.localStorage.removeItem("pressmake.locale");
      window.localStorage.removeItem("pressmake.modelSwitcher.recent.v1");

      let settings: Record<string, unknown> = {
        activeEngine: "acp-cli",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: {
          enabled: true,
          modelId: "gpt-6.2-sol",
          reasoningEffort: "xhigh",
          imageGenerationEnabled: false,
          webSearchMode: "cached",
          projectPermissions: {},
        },
        claudeCode: { enabled: false, permissionMode: "acceptEdits" },
        acp: {
          activeAgentId: "antigravity",
          agents: {
            antigravity: {
              enabled: true,
              modelId: "gemini-4-neon",
              effort: "xhigh",
              permissionMode: "accept-edits",
              sandbox: true,
            },
          },
        },
      };
      const savedHistory: Record<string, unknown>[] = [];
      const submittedWithSettings: Record<string, unknown>[] = [];
      let openBlankProject = false;
      let holdSave: Promise<void> | undefined;
      let releaseSave: (() => void) | undefined;

      Object.assign(window, {
        msQa: {
          getSettings: () => settings,
          savedHistory,
          submittedWithSettings,
          openBlankProject: () => { openBlankProject = true; },
          deferNextSave: () => { holdSave = new Promise((resolve) => { releaseSave = resolve; }); },
          releaseSave: () => releaseSave?.(),
        },
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => ({ platform: "darwin", arch: "arm64", appVersion: "0.2.0", electronVersion: "35", nodeVersion: "22" }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          getAiSettings: async () => settings,
          saveAiSettings: async (next: Record<string, unknown>) => {
            const wait = holdSave;
            holdSave = undefined;
            if (wait) await wait;
            settings = { ...settings, ...structuredClone(next) };
            savedHistory.push(settings);
            return settings;
          },
          listConfiguredProviders: async () => ["openai"],
          getByokPresets: async () => [
            {
              id: "openai",
              displayName: "OpenAI",
              providerId: "openai",
              defaultModelId: "gpt-4.1",
              suggestedModels: ["gpt-4.1"],
              defaultBaseUrl: "https://api.openai.com/v1",
              defaultApiProtocol: "openai-responses",
              requiresBaseUrl: false,
            },
          ],
          listByokModels: async () => ({
            presetId: "openai",
            providerId: "openai",
            source: "live",
            fetchedAt: new Date().toISOString(),
            models: [
              { id: "gpt-4.1", name: "GPT-4.1", providerId: "openai", reasoning: false, source: "live" },
            ],
          }),
          probeCodexStatus: async () => ({
            found: true,
            compatible: true,
            signedIn: true,
            binaryPath: "/usr/local/bin/codex",
            realPath: "/usr/local/bin/codex",
            source: "path",
            version: "0.180.0",
            accountEmail: null,
            imageGenerationAvailable: false,
            discoveredMcpServers: [],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
            models: [
              { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: ["low", "medium", "high", "xhigh"], serviceTiers: [] },
            ],
          }),
          probeClaudeCodeStatus: async () => ({
            found: false,
            compatible: false,
            signedIn: false,
            binaryPath: null,
            realPath: null,
            source: "none",
            version: null,
            accountEmail: null,
            models: [],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
          }),
          probeAcpAgentStatus: async () => ({
            agentId: "antigravity",
            displayName: "Antigravity CLI",
            found: true,
            compatible: true,
            signedIn: true,
            authStatus: "signed-in",
            binaryPath: "/usr/local/bin/agy",
            realPath: "/usr/local/bin/agy",
            source: "path",
            version: "1.5.0",
            supportsHttpMcp: true,
            supportsFork: true,
            supportsImages: true,
            modes: ["accept-edits"],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
            models: [
              { id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
              { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator", reasoningEfforts: [] },
            ],
          }),
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          getProjectState: async () => openBlankProject ? {
            projectSessionId: "model-switcher-blank",
            project: { projectId: "model-switcher-blank-project", name: "Blank draft", engineId: "phaser-2d", skeletonId: "blank" },
            workspaceDir: "/fixture/blank-draft", pointers: { previewRev: null, casVersion: 1 },
            syncState: { syncedCasVersion: 1, pendingSyncSourceRev: null },
            bootstrapState: "uninitialized", config: null, constraints: null, assetsManifest: null, preview: null,
            revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
          } : null,
          getChatHistory: async () => ({ revision: 0, items: [] }),
          listProjectSkills: async () => [],
          submitAgentTurn: async () => {
            submittedWithSettings.push(structuredClone(settings));
            return { attemptId: "fixture-model-turn", committed: false, keptRevision: null, errorCode: "CANCELLED" };
          },
        },
      });
    });

    await page.goto(WORKBENCH_ORIGIN);
    await page.evaluate(() => (window as unknown as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // 1. The trigger pill displays the vendor logo, model name and extra-high effort.
    const pill = page.locator("#btn-composer-ai");
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("\u6781\u9ad8");
    expect(await page.locator("#composer-model-vendor-icon svg").count()).toBe(1);

    // 2. Click pill -> opens upward compact popover directly above trigger pill & auto-focuses search
    await pill.click();
    const popover = page.locator("#model-switcher-popover");
    await popover.waitFor({ state: "visible" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("inp-switcher-search");

    const pillBox = await pill.boundingBox();
    const popBox = await popover.boundingBox();
    const viewport = page.viewportSize()!;
    expect(pillBox).not.toBeNull();
    expect(popBox).not.toBeNull();
    expect(popBox!.y).toBeGreaterThanOrEqual(0);
    expect(popBox!.y + popBox!.height).toBeLessThanOrEqual(viewport.height - 4);
    // Home composer sits near top-center so the popover opens cleanly downward; Workspace bottom bar opens upward.
    const opensAbove = popBox!.y + popBox!.height <= pillBox!.y + 1;
    const opensBelow = popBox!.y >= pillBox!.y + pillBox!.height - 1;
    expect(opensAbove || opensBelow).toBe(true);
    expect(popBox!.x).toBeGreaterThanOrEqual(8);

    // Row 2 lists the four thinking levels for Antigravity Gemini 4 Neon.
    const thinkingPills = page.locator("#model-switcher-thinking-pills button");
    expect(await thinkingPills.allTextContents()).toEqual(["\u81ea\u52a8", "\u4f4e", "\u4e2d", "\u9ad8", "\u6781\u9ad8"]);
    expect(await page.locator('#model-switcher-thinking-pills button[data-thinking-value="xhigh"]').getAttribute("aria-checked")).toBe("true");

    // 3. Medium effort persists immediately and updates the pill.
    await page.locator('#model-switcher-thinking-pills button[data-thinking-value="medium"]').click();
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("\u4e2d");

    // 4. Expand all models, select GPT-6.2-Sol (Codex) and check recent models.
    await popover.locator('[data-switcher-action="all-models"]').click();
    await popover.locator('[data-switcher-action="back"]').waitFor({ state: "visible" });
    await popover.locator('[data-switcher-model="gpt-6.2-sol"]').click();
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("GPT-6.2-Sol");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("\u6781\u9ad8");

    // 5. Reopening shows both recent models and restores medium effort for Gemini 4 Neon.
    await pill.click();
    await popover.waitFor({ state: "visible" });
    const recentGemini = popover.locator('[data-switcher-source="recent"][data-switcher-model="gemini-4-neon"]');
    await recentGemini.waitFor({ state: "visible" });
    expect(await recentGemini.textContent()).toContain("\u4e2d");
    await recentGemini.click();
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("\u4e2d");

    // 6. Live search + Enter selects non-thinking model (Orchestrator) -> hides Thinking row & hides pill effort!
    await pill.click();
    await popover.waitFor({ state: "visible" });
    await page.locator("#inp-switcher-search").fill("orchestrator");
    await popover.locator('[data-switcher-model="gemini-pro-orchestrator-neon"]').waitFor({ state: "visible" });
    await page.keyboard.press("Enter");
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Orchestrator");
    expect(await page.locator("#composer-model-effort").isVisible()).toBe(false);

    await pill.click();
    await popover.waitFor({ state: "visible" });
    expect(await page.locator("#model-switcher-thinking-row").isVisible()).toBe(false);

    // 7. Esc closes popover
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btn-composer-ai");
    expect(await pill.getAttribute("aria-expanded")).toBe("false");

    // 8. Gear icon closes popover and opens Settings modal; changing model/effort in Settings syncs back to pill!
    await pill.click();
    await popover.waitFor({ state: "visible" });
    await page.locator("#btn-switcher-open-settings").click();
    await popover.waitFor({ state: "hidden" });
    const settingsModal = page.locator("#ai-settings-modal");
    await settingsModal.waitFor({ state: "visible" });

    // Switch back to Antigravity Gemini 4 Neon + high in Settings modal
    await settingsModal.locator('[data-overview-engine="acp-cli"]').click();
    await page.locator("#sel-antigravity-model").selectOption("gemini-4-neon");
    await page.locator('#antigravity-effort-pills button[data-antigravity-effort="high"]').click();
    await page.locator("#btn-ai-save-apply").click();
    await settingsModal.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("\u9ad8");

    // 9. en-US localization check
    await page.evaluate(() => (window as unknown as { __PM_WORKBENCH_TEST__: { setLocale(l: "en-US"): void } }).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("High");
    await pill.click();
    await popover.waitFor({ state: "visible" });
    expect(await page.locator("#inp-switcher-search").getAttribute("placeholder")).toBe("Search models");
    expect(await page.locator("#model-switcher-thinking-label").textContent()).toBe("Thinking");
    expect(await popover.textContent()).toContain("Recent");
    expect(await popover.textContent()).toContain("All models");
    expect(await popover.textContent()).not.toContain("ms.");

    // Immediately opening Settings after a delayed quick switch hydrates the committed model.
    type ModelQaWindow = typeof window & {
      msQa: {
        deferNextSave(): void;
        releaseSave(): void;
        openBlankProject(): void;
        submittedWithSettings: Record<string, unknown>[];
      };
      __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> };
    };
    await page.evaluate(() => (window as ModelQaWindow).msQa.deferNextSave());
    await popover.locator('[data-switcher-source="recent"][data-switcher-model="gpt-6.2-sol"]').click();
    await page.keyboard.press("Meta+,");
    expect(await settingsModal.isVisible()).toBe(false);
    await page.evaluate(() => (window as ModelQaWindow).msQa.releaseSave());
    await settingsModal.waitFor({ state: "visible" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("GPT-6.2-Sol");
    await settingsModal.locator('[data-overview-engine="codex-cli"]').click();
    await expect.poll(() => page.locator("#sel-codex-effort").inputValue()).toBe("xhigh");
    await page.locator("#btn-ai-save-apply").click();
    await settingsModal.waitFor({ state: "hidden" });

    // Send during a delayed effort save, using the normal composer entry point.
    await page.evaluate(async () => {
      const fixture = window as ModelQaWindow;
      fixture.msQa.openBlankProject();
      await fixture.__PM_WORKBENCH_TEST__.syncFromHost();
      fixture.msQa.deferNextSave();
    });
    await pill.click();
    await popover.locator('[data-thinking-value="low"]').click();
    const composer = page.locator("#composer-input");
    await composer.fill("Add a clear tutorial introducing the movement controls to the player.");
    await composer.press("Enter");
    expect(await page.evaluate(() => (window as ModelQaWindow).msQa.submittedWithSettings)).toEqual([]);
    await page.evaluate(() => (window as ModelQaWindow).msQa.releaseSave());
    await expect.poll(() => page.evaluate(() => (window as ModelQaWindow).msQa.submittedWithSettings[0])).toMatchObject({
      activeEngine: "codex-cli", codex: { modelId: "gpt-6.2-sol", reasoningEffort: "low" },
    });
    expect(await page.locator("#composer-model-effort").textContent()).toBe("Low");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("supports Plan A 3-surface navigation (Workspace -> Home -> Community -> Home -> Workspace) with rail-free layout", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true });

    // Left rail is completely removed in Plan A
    expect(await p.locator(".rail").count()).toBe(0);
    expect(await p.locator("#btn-rail-community").count()).toBe(0);
    expect(await p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await p.locator("#tb-ws-left").isVisible()).toBe(true);
    expect(await p.locator("#workspace-mode-seg").isVisible()).toBe(false);
    expect(await p.locator("#stage-tabs").isVisible()).toBe(true);

    // Return home to see the Create and Community switch in the title bar.
    await p.locator("#btn-rail-home").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    const createBtn = p.locator("#nav-mode-create");
    const communityBtn = p.locator("#nav-mode-community");
    expect(await createBtn.getAttribute("aria-selected")).toBe("true");
    expect(await communityBtn.getAttribute("aria-selected")).toBe("false");
    expect(await p.locator("#welcome-overlay").isVisible()).toBe(true);
    expect(await p.locator("#creator-workspace").isVisible()).toBe(false);

    // Community fills the width below the 48px title bar.
    await communityBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    expect(await communityBtn.getAttribute("aria-selected")).toBe("true");
    expect(await createBtn.getAttribute("aria-selected")).toBe("false");
    expect(await p.locator("#btn-export-zip").isVisible()).toBe(false);
    expect(await p.locator("#verBtn").isVisible()).toBe(false);
    expect(await p.locator("#stage-tabs").isVisible()).toBe(false);
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(true);
    const overlayRect = await p.locator("#cloud-community-overlay").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top };
    });
    expect(overlayRect.left).toBe(0);
    expect(overlayRect.top).toBeGreaterThanOrEqual(46);

    // Return to Create and reopen the recent project without reloading the stage.
    await createBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(false);
    expect(await p.locator("#welcome-overlay").isVisible()).toBe(true);
    await p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]').click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await p.locator("#btn-export-zip").isVisible()).toBe(true);
    expect(await p.locator("#verBtn").isVisible()).toBe(true);
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(false);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("keeps Community in front when a pending local project open completes", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true, communityFixture: true });
    await p.locator("#btn-rail-home").click();
    await p.evaluate(() => {
      const bridge = (window as unknown as { pressmakeDesktop: {
        getProjectState(): Promise<{ project: { name: string } }>;
        pickProjectDirectory(): Promise<{ canceled: boolean; path: string }>;
        openProject(): Promise<unknown>;
      } }).pressmakeDesktop;
      const state = bridge.getProjectState();
      const directory = "/fixture/late-open";
      bridge.pickProjectDirectory = async () => ({ canceled: false, path: directory });
      bridge.openProject = () => new Promise((resolve) => {
        (window as UxFixtureWindow).uxQa.finishOpen = () => {
          resolve(state.then((snapshot) => ({
            ...snapshot, project: { ...snapshot.project, name: "Late Open" },
            workspaceDir: directory, projectSessionId: "late-session",
          })));
        };
      });
    });
    await p.locator("#btn-welcome-open").click();
    await p.waitForFunction(() => Boolean((window as UxFixtureWindow).uxQa.finishOpen));
    await p.locator("#nav-mode-community").click();
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.finishOpen!());
    await expect.poll(() => p.locator("#top-project-name").textContent()).toBe("Late Open");
    expect(await p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
  });

  it("backs up a new Home cover request behind an older request across navigation", async () => {
    const cover = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=";
    const { page: p } = await openStudioUxWorkbench({ hasProject: true });
    await p.evaluate(async (cover) => {
      const bridge = (window as unknown as { pressmakeDesktop: {
        listManagedProjects(request?: { coverPurpose?: string }): Promise<Array<{ coverDataUrl: string | null }>>;
      } }).pressmakeDesktop;
      const { uxQa } = window as UxFixtureWindow;
      const requests = uxQa.coverRequests = [] as Array<() => void>;
      const rows = await bridge.listManagedProjects();
      bridge.listManagedProjects = (request) => {
        if (request?.coverPurpose !== "home") return Promise.resolve(rows);
        const withCover = requests.length > 0;
        return new Promise((resolve) => {
          requests.push(() => resolve(rows.map((row) => ({ ...row, coverDataUrl: withCover ? cover : null }))));
        });
      };
    }, cover);
    await p.locator("#btn-rail-home").click();
    await p.waitForFunction(() => (window as UxFixtureWindow).uxQa.coverRequests?.length === 1);
    await p.locator("#nav-mode-community").click();
    await p.locator("#nav-mode-create").click();
    // Let the new Home generation's idle callback run while the old IPC stays pending.
    await p.evaluate(() => new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 500 })));
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.coverRequests![0]!());
    await p.waitForFunction(() => (window as UxFixtureWindow).uxQa.coverRequests?.length === 2);
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.coverRequests![1]!());
    const image = p.locator("#welcome-recents-list img.pm-recent-cover-img");
    await expect.poll(() => image.getAttribute("src")).toBe(cover);
  });

  it("keeps focus in the active workspace and restores it after closing a community game", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      communityFixture: true,
    });
    const create = p.locator("#nav-mode-create");
    const community = p.locator("#nav-mode-community");
    const gallery = p.locator("#cloud-community-overlay");
    const composer = p.locator("#composer-input");
    await p.locator("#btn-rail-home").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await community.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    await composer.evaluate((el: HTMLTextAreaElement) => el.focus());
    expect(await composer.evaluate((el) => document.activeElement === el)).toBe(false);

    const card = gallery.locator('.pm-community-card[data-release-id="community0001"]');
    await card.focus();
    const originalCard = await card.elementHandle();
    await p.keyboard.press("Enter");
    const modal = p.locator("#cloud-community-player-modal");
    const close = modal.locator('[data-community-player-action="close"]');
    await modal.waitFor({ state: "visible" });
    expect(await close.evaluate((el) => document.activeElement === el)).toBe(true);
    await expect.poll(() => originalCard.evaluate((el) => el.isConnected)).toBe(false);
    await expect.poll(() => p.frame({ url: `${COMMUNITY_PLAY_URL}?embed=1&lang=zh-CN` }) !== null).toBe(true);
    const gameFrame = p.frame({ url: `${COMMUNITY_PLAY_URL}?embed=1&lang=zh-CN` })!;

    await close.click();
    expect(await modal.locator("iframe").count()).toBe(0);
    await expect.poll(() => gameFrame.isDetached()).toBe(true);
    expect(await card.evaluate((el) => document.activeElement === el)).toBe(true);

    await p.keyboard.press("Enter");
    await p.keyboard.press("Escape");
    expect(await modal.isVisible()).toBe(false);
    expect(await card.evaluate((el) => document.activeElement === el)).toBe(true);

    const account = p.locator('[data-community-action="toggle-account-menu"]');
    const accountMenu = p.locator('[data-community-account-popover]');
    await account.focus();
    await p.keyboard.press("Enter");
    await accountMenu.waitFor({ state: "visible" });
    await accountMenu.locator('[data-community-filter="mine"]').focus();
    await p.keyboard.press("Escape");
    expect(await accountMenu.isVisible()).toBe(false);
    expect(await account.evaluate((el) => document.activeElement === el)).toBe(true);
    await account.click();
    await create.click();
    expect(await gallery.isVisible()).toBe(false);
    expect(await accountMenu.count()).toBe(0);
    await p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]').click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await composer.focus();
    expect(await composer.evaluate((el) => document.activeElement === el)).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("closes creator suggestions and gates stage undo and redo while browsing Home or Community", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      aiReady: true,
      communityFixture: true,
    });
    const backHome = p.locator("#btn-rail-home");
    const create = p.locator("#nav-mode-create");
    const community = p.locator("#nav-mode-community");
    const gallery = p.locator("#cloud-community-overlay");
    const resumeRecent = p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]');
    const skillMention = p.locator("#skill-mention-popover");
    await p.locator("#composer-input").fill("$fixture");
    await skillMention.waitFor({ state: "visible" });
    await backHome.click();
    expect(await skillMention.evaluate((el) => el.classList.contains("hidden"))).toBe(true);
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");

    await p.locator("#btn-stage-more").click();
    await p.locator("#btn-more-annotate").click();
    const canvas = p.locator("#stage-annotator-canvas");
    await canvas.waitFor({ state: "visible" });
    const bounds = (await canvas.boundingBox())!;
    await p.mouse.move(bounds.x + bounds.width * 0.4, bounds.y + bounds.height * 0.4);
    await p.mouse.down();
    await p.mouse.move(bounds.x + bounds.width * 0.6, bounds.y + bounds.height * 0.6, { steps: 3 });
    await p.mouse.up();
    const annotationUndo = p.locator("#btn-ann-undo");
    await expect.poll(() => annotationUndo.isEnabled()).toBe(true);

    await backHome.click();
    await community.click();
    await p.keyboard.press("ControlOrMeta+z");
    expect(await annotationUndo.isEnabled()).toBe(true);
    await p.keyboard.press("ControlOrMeta+2");
    expect(await gallery.isVisible()).toBe(true);
    await create.click();
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await p.keyboard.press("ControlOrMeta+z");
    expect(await annotationUndo.isEnabled()).toBe(false);

    await backHome.click();
    await community.click();
    await p.keyboard.press("ControlOrMeta+Shift+z");
    expect(await annotationUndo.isEnabled()).toBe(false);
    await create.click();
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await p.keyboard.press("ControlOrMeta+Shift+z");
    expect(await annotationUndo.isEnabled()).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("coexists version capsule & model switcher with Plan A 3-surface transitions without center jitter or popover residue", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });

    const verBtn = p.locator("#verBtn");
    const verPopover = p.locator("#verPopover");
    const stageTabs = p.locator("#stage-tabs");
    const backHome = p.locator("#btn-rail-home");
    const createBtn = p.locator("#nav-mode-create");
    const communityBtn = p.locator("#nav-mode-community");
    const modelPill = p.locator("#btn-composer-ai");
    const modelPopover = p.locator("#model-switcher-popover");
    const resumeRecent = p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]');

    await verBtn.waitFor({ state: "visible" });
    await stageTabs.waitFor({ state: "visible" });
    expect(await p.locator("#btn-rail-community").count()).toBe(0);

    // .tb-center stays horizontally stable even when left project name + version label grow wide
    const tbCenterBefore = await p.locator(".tb-center").boundingBox();
    expect(tbCenterBefore).not.toBeNull();
    await p.evaluate(() => {
      const nameEl = document.getElementById("top-project-name");
      const labelEl = document.getElementById("verBtnLabel");
      if (nameEl) nameEl.textContent = "\u8d85\u957f\u6d4b\u8bd5\u9879\u76ee\u540d\u79f0\u7528\u4e8e\u9a8c\u8bc1\u9876\u680f\u4e2d\u95f4\u5206\u6bb5\u7edd\u4e0d\u6296\u52a8\u504f\u79fb\u7684\u622a\u65ad\u884c\u4e3a";
      if (labelEl) labelEl.textContent = "\u8349\u7a3f · \u672a\u4fdd\u5b58";
    });
    const tbCenterAfter = await p.locator(".tb-center").boundingBox();
    expect(tbCenterAfter).not.toBeNull();
    expect(Math.abs(tbCenterAfter!.x - tbCenterBefore!.x)).toBeLessThanOrEqual(0.5);

    // #verPopover anchors directly below #verBtn without overlapping #stage-tabs
    await verBtn.click();
    await verPopover.waitFor({ state: "visible" });
    const verBtnBox = await verBtn.boundingBox();
    const verPopBox = await verPopover.boundingBox();
    const tabsBox = await stageTabs.boundingBox();
    expect(verBtnBox && verPopBox && tabsBox).toBeTruthy();
    expect(verPopBox!.y).toBeGreaterThanOrEqual(verBtnBox!.y + verBtnBox!.height + 2);
    expect(verPopBox!.y).toBeGreaterThanOrEqual(tabsBox!.y + tabsBox!.height);
    expect(Math.abs(verPopBox!.x - verBtnBox!.x)).toBeLessThanOrEqual(24);

    // Returning to Home while #verPopover is open auto-closes #verPopover cleanly
    await backHome.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    expect(await verPopover.isVisible()).toBe(false);
    expect(await verBtn.getAttribute("aria-expanded")).toBe("false");
    expect(await verBtn.isVisible()).toBe(false);

    // Returning Home offers the last project first. New game exposes the shared composer.
    await resumeRecent.waitFor({ state: "visible" });
    await p.locator("#btn-home-new-game").click();
    expect(await p.locator("#inp-welcome-hero-idea").evaluate(el => el === document.activeElement)).toBe(true);
    // Switch to Community via keyboard ArrowRight while the model popover is open (no pointerdown).
    await modelPill.click();
    await modelPopover.waitFor({ state: "visible" });
    expect(await modelPill.getAttribute("aria-expanded")).toBe("true");

    await p.evaluate(() => {
      document.getElementById("workspace-mode-seg")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    expect(await modelPopover.isVisible()).toBe(false);
    expect(await modelPopover.evaluate((el) => el.classList.contains("hidden"))).toBe(true);
    expect(await modelPill.getAttribute("aria-expanded")).toBe("false");
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(true);

    // Switch back to Home -> resume Workspace: version pill and popovers restore smoothly
    await createBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await verBtn.isVisible()).toBe(true);
    await verBtn.click();
    await verPopover.waitFor({ state: "visible" });
    await p.keyboard.press("Escape");
    await verPopover.waitFor({ state: "hidden" });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Wave 1A / Plan A: renders borderless 16:9 Home template & recent galleries with procedural fallbacks and warm light parity", async () => {
    const now = Date.now();
    const realCoverDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=";
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: false,
      aiReady: true,
      managedProjects: [
        {
          projectId: "proj-rail-tpl",
          name: "Operation Breakwater",
          engineId: "three-3d",
          skeletonId: "breakwater-ops",
          workspaceDir: "/tmp/pm-breakwater-ops",
          updatedAt: new Date(now - 5 * 60_000).toISOString(),
          previewRev: 2,
          revisionCount: 2,
          diskBytes: 420_000,
          isExternal: false,
          missing: false,
          coverDataUrl: realCoverDataUrl,
        },
        {
          projectId: "proj-rail-blank",
          name: "\u6df1\u591c\u4fee\u8868\u94fa",
          engineId: "phaser-2d",
          skeletonId: "blank",
          workspaceDir: "/tmp/pm-watchmaker",
          updatedAt: new Date(now - 3600_000).toISOString(),
          previewRev: null,
          revisionCount: 0,
          diskBytes: 48_000,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        },
        ...Array.from({ length: 6 }, (_, index) => ({
          projectId: `proj-rail-extra-${index}`,
          name: `Extra project ${index}`,
          engineId: "phaser-2d",
          skeletonId: "blank",
          workspaceDir: `/tmp/pm-extra-${index}`,
          updatedAt: new Date(now - 86400_000).toISOString(),
          previewRev: null,
          revisionCount: 0,
          diskBytes: 0,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        })),
      ],
    });

    // 1. The latest project is reachable in the hero, alongside the original composer.
    expect(await p.locator(".rail").count()).toBe(0);
    const recentCards = p.locator("#welcome-recents-list .pm-recent-card");
    await expect.poll(() => recentCards.count()).toBe(4);
    const coveredCard = recentCards.nth(0);
    const blankCard = recentCards.nth(1);
    await expect.poll(() => coveredCard.locator("img.pm-recent-cover-img").count()).toBe(1);
    expect(await coveredCard.locator("img.pm-recent-cover-img").getAttribute("src")).toBe(realCoverDataUrl);
    const resume = p.locator("#btn-home-continue");
    expect(await resume.locator("strong").innerText()).toBe(await coveredCard.locator(".welcome-recent-name").innerText());
    expect(await p.locator("#home-visual").isVisible()).toBe(true);
    expect(await p.locator("#inp-welcome-hero-idea").isVisible()).toBe(true);
    const resumeBox = await resume.boundingBox();
    const templatesBox = await p.locator("#home-templates-section").boundingBox();
    expect(resumeBox && templatesBox).toBeTruthy();
    expect(resumeBox!.y + resumeBox!.height).toBeLessThanOrEqual(templatesBox!.y);

    // New game focuses the same composer without removing the recent gallery.
    await p.locator("#btn-home-new-game").click();
    await p.locator("#inp-welcome-hero-idea").waitFor({ state: "visible" });
    expect(await p.locator("#welcome-recents-list .pm-recent-card:visible").count()).toBe(4);
    expect(await blankCard.locator("img.pm-recent-cover-img").count()).toBe(0);
    expect(await blankCard.locator(".pm-recent-procedural").count()).toBe(1);
    expect(await blankCard.locator(".rail-proj-initial").count()).toBe(0);
    expect(await blankCard.locator("svg").count()).toBe(0);
    expect(await blankCard.locator(".welcome-recent-name").textContent()).toBe("\u6df1\u591c\u4fee\u8868\u94fa");

    // 2. Check each decoded cover against its featured game or film.
    const welcomeInputInsetLeft = await p.locator("#inp-welcome-hero-idea").evaluate((el) => {
      const form = el.closest("#welcome-hero-form")!;
      return (el.getBoundingClientRect().left - form.getBoundingClientRect().left) + parseFloat(getComputedStyle(el).paddingLeft);
    });
    expect(welcomeInputInsetLeft).toBeGreaterThanOrEqual(16);
    expect(await p.locator("#welcome-quick-templates .pm-home-tile").count()).toBe(4);
    expect(await p.locator("#welcome-quick-templates .welcome-remix-badge").count()).toBe(0);
    expect(await p.locator("#welcome-quick-templates .pm-arcade-blank-card").count()).toBe(0);
    expect(await p.locator('[data-quick-skeleton="harbor-post-pilot"]').count()).toBe(0);
    const homeCovers = await p.locator("#welcome-quick-templates .pm-home-tile img")
      .evaluateAll(images => Promise.all(images.map(async node => {
        const img = node as HTMLImageElement;
        await img.decode();
        return [img.closest("button")?.dataset.feature, new URL(img.currentSrc).pathname];
      })));
    expect(homeCovers).toEqual(["unbound-nightline", "basalt-cove", "pixel-dash", "reedlight-post"]
      .map(id => [id, id === "basalt-cove" ? "/media/tpl-basalt-cove.webp" : `/home-art/${id}.webp`]));

    const noHorizontalOverflow = (node: Element) => node.scrollWidth <= node.clientWidth + 1;
    for (const width of [960, 560]) {
      await p.setViewportSize({ width, height: 620 });
      expect(await p.locator("#welcome-overlay").evaluate(noHorizontalOverflow)).toBe(true);
      expect(await p.locator("#home-composer-tools-slot [data-art-pill-trigger]").count()).toBe(0);
      expect(await p.locator("#composer-fast-brief-bar").count()).toBe(0);
    }
    await p.setViewportSize({ width: 960, height: 620 });

    // Toggle warm light theme via real Settings Diagnostics panel
    await p.locator("#btn-rail-ai-settings").click();
    await p.locator('[data-settings-tab="diagnostics"]').click();
    await p.locator("#btn-theme-toggle").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    await p.locator("#btn-close-ai-modal").click();
    expect(await p.locator("#welcome-overlay").evaluate(noHorizontalOverflow)).toBe(true);

    // 3. New Project Modal still renders full 16:9 template wall with decoded covers + blank starter card
    await p.locator("#btn-welcome-start").click();
    const modal = p.locator("#new-project-modal");
    await expect.poll(() => modal.evaluate((el) => el.classList.contains("open"))).toBe(true);
    const tplCards = modal.locator("#new-proj-template-grid .template-card");
    expect(await modal.locator(".modal-card-new-proj").evaluate(noHorizontalOverflow)).toBe(true);
    const tplCount = await tplCards.count();
    const expected = CANONICAL_TEMPLATE_CATALOG.filter(t => t.engineId !== "godot-4").map(t => t.skeletonId);
    expect(await tplCards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-skeleton-id")).sort())).toEqual(expected.sort());
    expect(tplCount).toBe(expected.length);
    expect(await modal.locator('[data-skeleton-id="reedlight-post"] img.pm-arcade-cover-img').getAttribute("src"))
      .toContain("tpl-reedlight-post.webp");
    const loadedImgCount = await modal.locator("#new-proj-template-grid .template-card img.pm-arcade-cover-img").count();
    expect(loadedImgCount).toBe(tplCount);
    const decodedCoverCount = await modal.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>("#new-proj-template-grid .template-card img.pm-arcade-cover-img"));
      for (const img of imgs) img.loading = "eager";
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener("load", () => resolve(), { once: true });
                img.addEventListener("error", () => resolve(), { once: true });
                setTimeout(resolve, 2500);
              }),
        ),
      );
      return imgs.filter((img) => img.complete && img.naturalWidth > 0).length;
    });
    expect(decodedCoverCount).toBe(tplCount);
    expect(await modal.locator("#new-proj-template-grid .pm-arcade-blank-card").count()).toBe(1);

    // The blank project card switches to blank starter mode.
    await modal.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
    await expect.poll(() => modal.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
    await p.locator("#btn-close-new-proj-modal").click();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("plays an unselected modal template directly, keeps failures retryable, and blocks duplicate creation", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: false });
    await p.evaluate(() => {
      const w = window as UxFixtureWindow;
      const pending = w.waveOneRace = { cancelled: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const create = w.pressmakeDesktop.createManagedProject.bind(w.pressmakeDesktop);
      let failFirst = true;
      w.pressmakeDesktop.createManagedProject = async (request) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Project storage temporarily unavailable");
        }
        const snapshot = await create(request);
        await new Promise<void>((resolve) => { pending.finishCreate = resolve; });
        return snapshot;
      };
    });

    await p.locator("#btn-welcome-start").click();
    const modal = p.locator("#new-project-modal");
    const pixelDash = modal.locator('[data-skeleton-id="pixel-dash"]');
    await pixelDash.click();
    expect(await pixelDash.getAttribute("aria-pressed")).toBe("true");
    const gateRush = modal.locator('[data-skeleton-id="gate-rush"]');
    expect(await gateRush.getAttribute("aria-pressed")).toBe("false");
    const play = modal.getByRole("button", { name: "\u7acb\u523b\u5f00\u73a9\u300a\u661f\u95e8\u6218\u56e2\u300b", exact: true });
    expect(await gateRush.locator("button").count()).toBe(0);

    await gateRush.hover();
    await play.click();
    const error = modal.locator("#new-proj-create-error");
    await error.waitFor({ state: "visible" });
    expect(await error.textContent()).toContain("Project storage temporarily unavailable");
    expect(await pixelDash.getAttribute("aria-pressed")).toBe("true");

    await play.focus();
    await p.keyboard.press("Enter");
    await expect.poll(() => modal.locator("#btn-confirm-new-proj").isDisabled()).toBe(true);
    await play.dispatchEvent("click");
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects)).toEqual([
      { name: "\u661f\u95e8\u6218\u56e2", skeletonId: "gate-rush" },
    ]);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await modal.waitFor({ state: "hidden" });
  });

  it("discards pending welcome instant creation and custom folders when their surfaces reopen", async () => {
    const { page: p, pageErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });
    await p.evaluate(() => {
      const w = window as UxFixtureWindow;
      if (!crypto.randomUUID) {
        Object.defineProperty(crypto, "randomUUID", { value: () => "f3beb8ea-7f58-4856-a19e-28e550cb3a60" });
      }
      const pending = w.waveOneRace = { cancelled: 0, enhanceCalls: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const origCreate = w.pressmakeDesktop.createManagedProject.bind(w.pressmakeDesktop);
      w.pressmakeDesktop.enhancePrompt = async ({ prompt }) => {
        pending.enhanceCalls = (pending.enhanceCalls ?? 0) + 1;
        return {
          originalPrompt: prompt,
          enhancedPrompt: "Unexpected prepare-original",
          preparationId: crypto.randomUUID(),
          engineId: "phaser-2d",
        };
      };
      w.pressmakeDesktop.cancelEnhancePrompt = async () => ({ cancelled: ++pending.cancelled });
      w.pressmakeDesktop.createManagedProject = (req) => new Promise((resolve) => {
        pending.finishCreate = () => {
          void origCreate(req).then((snap) => {
            resolve({
              ...(snap as Record<string, unknown>),
              projectSessionId: `instant-sess-${Date.now()}-${Math.random().toString(16).slice(2)}`,
              project: {
                ...((snap as { project: Record<string, unknown> }).project),
                projectId: `instant-proj-${w.uxQa.createdProjects.length}`,
                name: req.name ?? "\u7528\u5f71\u5b50\u4ea4\u6362\u65f6\u95f4\u7684\u539f\u521b\u8c1c\u9898",
                skeletonId: "blank",
              },
              workspaceDir: `/fixture/instant-${w.uxQa.createdProjects.length}`,
              pointers: { previewRev: null, casVersion: 0, updatedAt: new Date().toISOString() },
              revisions: [],
            });
          });
        };
      });
      w.pressmakeDesktop.pickProjectDirectory = () => new Promise((resolve) => {
        pending.finishPicker = () => resolve({ canceled: false, path: "/fixture/earlier-folder" });
      });
      w.__PM_WORKBENCH_TEST__.setUiMode("developer");
    });

    await p.locator("#btn-rail-home").click();
    const brief = p.locator("#inp-welcome-hero-idea");
    const createBtn = p.locator("#btn-welcome-hero-create");
    const statusBar = p.locator("#welcome-original-status");
    const cancelBtn = p.locator("#btn-welcome-original-cancel");
    const idea = "\u505a\u4e00\u6b3e\u7528\u5f71\u5b50\u4ea4\u6362\u65f6\u95f4\u7684\u539f\u521b\u8c1c\u9898";
    await brief.fill(idea);

    // Dedicated cancel button cancels an in-flight instant local creation takeover while keeping the primary button label stable and calling 0 prepare-original.
    await brief.press("Enter");
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("creating");
    expect(await createBtn.textContent()).toBe("\u5f00\u59cb\u521b\u4f5c");
    expect(await createBtn.isDisabled()).toBe(true);
    expect(await cancelBtn.isVisible()).toBe(true);
    expect(await cancelBtn.textContent()).toBe("\u53d6\u6d88");
    await cancelBtn.click();
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("cancelled");
    expect(await cancelBtn.isHidden()).toBe(true);
    expect(await createBtn.isDisabled()).toBe(false);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await p.waitForTimeout(40);
    expect(await p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.enhanceCalls)).toBe(0);
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    expect(await brief.inputValue()).toBe(idea);

    // Leaving and reopening Welcome also discards pending instant-creation foreground takeover without auto-sending a turn.
    await brief.press("Enter");
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("creating");
    expect(await cancelBtn.isVisible()).toBe(true);
    await p.locator("#nav-mode-community").click();
    await expect.poll(() => p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("community");
    await p.locator("#nav-mode-create").click();
    await expect.poll(() => p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await p.waitForTimeout(40);
    expect(await p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    expect(await cancelBtn.isHidden()).toBe(true);
    expect(await createBtn.isDisabled()).toBe(false);
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.enhanceCalls)).toBe(0);
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    expect(await brief.inputValue()).toBe(idea);

    const openCustomLocation = async () => {
      await p.locator("#btn-welcome-start").click();
      await p.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
      const details = p.locator("#new-proj-loc-details");
      if (!await details.evaluate((node) => (node as HTMLDetailsElement).open)) {
        await details.locator("summary").click();
      }
      await p.locator("#rad-loc-custom").check();
    };
    await openCustomLocation();
    await p.locator("#inp-new-proj-name").fill("Earlier project draft");
    await p.locator("#btn-pick-new-proj-dir").click();
    await p.locator("#btn-close-new-proj-modal").click();
    await openCustomLocation();
    await p.locator("#inp-new-proj-name").fill("Current project draft");
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishPicker?.());
    expect(await p.locator("#inp-new-proj-dir").inputValue()).toBe("");
    expect(await p.locator("#inp-new-proj-name").inputValue()).toBe("Current project draft");
    expect(pageErrors).toEqual([]);
  });

  it("keeps a delayed stage capture and composer draft out of the next project", async () => {
    const copiedProject = {
      projectId: "ux-proj-1",
      name: "Copied Game",
      engineId: "three-3d",
      skeletonId: "blank",
      workspaceDir: "/fixture/copied-game",
      updatedAt: new Date().toISOString(),
      previewRev: null,
      revisionCount: 0,
      diskBytes: 0,
      isExternal: true,
      missing: false,
      coverDataUrl: null,
    };
    const { page: p, pageErrors } = await openStudioUxWorkbench({ hasProject: true, managedProjects: [copiedProject] });
    await p.evaluate(async ({ workspaceDir, name }) => {
      const w = window as UxFixtureWindow;
      const pending = w.waveOneRace = { cancelled: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const prior = await w.pressmakeDesktop.getProjectState();
      const next = {
        ...prior,
        projectSessionId: "ux-next-session",
        project: { ...prior.project, name, skeletonId: "blank" },
        workspaceDir,
        pointers: { ...prior.pointers, previewRev: null },
        config: null,
        revisions: [],
      };
      w.pressmakeDesktop.captureStageFrame = () => new Promise((resolve) => {
        pending.finishCapture = () => resolve({ dataUrl: document.createElement("canvas").toDataURL() });
      });
      w.pressmakeDesktop.saveProjectCover = async ({ pngDataUrl }) => {
        pending.savedCovers += 1;
        return { ok: true, coverDataUrl: pngDataUrl, width: 300, height: 150, bytes: pngDataUrl.length };
      };
      w.pressmakeDesktop.openProject = () => new Promise((resolve) => {
        pending.finishOpen = () => resolve(next);
      });
    }, copiedProject);

    await p.locator("#composer-input").fill("Draft for Coastal Kart only");
    await p.locator("#btn-stage-more").click();
    await p.locator("#btn-capture-cover").click();
    await expect.poll(() => p.evaluate(() => Boolean((window as UxFixtureWindow).waveOneRace.finishCapture))).toBe(true);
    await p.locator("#btn-open-project-top").click();
    const hubCopiedCard = p.locator('#hub-project-grid [data-hub-project-dir="/fixture/copied-game"]');
    await hubCopiedCard.waitFor({ state: "visible" });
    await hubCopiedCard.getByRole("button", { name: "\u6253\u5f00", exact: true }).click();
    await expect.poll(() => p.evaluate(() => Boolean((window as UxFixtureWindow).waveOneRace.finishOpen))).toBe(true);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCapture?.());
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.savedCovers)).toBe(0);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishOpen?.());
    await expect.poll(() => p.locator("#composer-input").inputValue()).toBe("");
    await expect.poll(() => p.locator("#top-project-name").textContent()).toBe("Copied Game");
    expect(pageErrors).toEqual([]);
  });

  it("applies Wave 1B Apple Craft tonal elevation, borderless stream/composer surfaces, frosted stage bars, light-theme parity, and 960px guard", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });

    // 1. Verify #0B0C0F / #101217 / #090A0D dark elevation ladder & de-nested stream/composer/stage surfaces
    const darkMetrics = await p.evaluate(() => {
      const win = getComputedStyle(document.getElementById("appWindow")!);
      const chatPane = getComputedStyle(document.querySelector(".chat-pane")!);
      const stageShell = getComputedStyle(document.querySelector(".stage-canvas-shell")!);
      const composer = getComputedStyle(document.getElementById("composer-box")!);
      const modelPill = getComputedStyle(document.getElementById("btn-composer-ai")!);
      const hud = getComputedStyle(document.getElementById("stage-floating-hud")!);
      const hudBtn = getComputedStyle(document.getElementById("btn-stage-more")!);
      const artDock = getComputedStyle(document.getElementById("stage-art-recipe-bar")!);
      const verifyPill = getComputedStyle(document.querySelector(".turn-verify-pill")!);
      return {
        winBg: win.backgroundColor,
        chatBg: chatPane.backgroundColor,
        stageShellBg: stageShell.backgroundColor,
        composerBorderColor: composer.borderTopColor,
        composerRadius: composer.borderTopLeftRadius,
        modelPillBorderColor: modelPill.borderTopColor,
        hudBg: hud.backgroundColor,
        hudBackdrop: hud.backdropFilter,
        hudBtnBorderWidth: hudBtn.borderTopWidth,
        artDockBackdrop: artDock.backdropFilter,
        verifyPillBorderWidth: verifyPill.borderTopWidth,
      };
    });
    expect(darkMetrics.winBg).toBe("rgb(11, 12, 15)");
    expect(darkMetrics.chatBg).toBe("rgb(16, 18, 23)");
    expect(darkMetrics.stageShellBg).toBe("rgb(9, 10, 13)");
    expect(darkMetrics.composerBorderColor).toBe("rgba(0, 0, 0, 0)");
    expect(darkMetrics.composerRadius).toBe("14px");
    expect(darkMetrics.modelPillBorderColor).toBe("rgba(0, 0, 0, 0)");
    expect(darkMetrics.hudBg).toContain("rgba(16, 18, 23");
    expect(darkMetrics.hudBackdrop).toContain("blur(18px)");
    expect(darkMetrics.hudBtnBorderWidth).toBe("0px");
    expect(darkMetrics.artDockBackdrop).toContain("blur(18px)");
    expect(darkMetrics.verifyPillBorderWidth).toBe("0px");

    // 2. Focus composer -> subtle focus ring appears cleanly; send a message -> borderless 14px user bubble
    await p.locator("#composer-input").focus();
    await expect.poll(
      () => p.locator("#composer-box").evaluate((el) => getComputedStyle(el).borderTopColor),
    ).not.toBe("rgba(0, 0, 0, 0)");

    await p.locator("#composer-input").fill("\u8ba9\u6d77\u6d6a\u5149\u6591\u66f4\u67d4\u548c\u4e00\u70b9");
    await p.locator("#btn-composer-send").click();
    const userBubble = p.locator(".msg-user").last();
    await userBubble.waitFor({ state: "visible" });
    const bubbleStyle = await userBubble.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        radius: cs.borderTopLeftRadius,
        borderWidth: cs.borderTopWidth,
        bg: cs.backgroundColor,
      };
    });
    expect(bubbleStyle.radius).toBe("14px");
    expect(bubbleStyle.borderWidth).toBe("0px");
    expect(bubbleStyle.bg).toContain("rgba(255, 255, 255");

    // 3. Light theme preserves readable contrast on chat pane & composer (toggled via real Settings)
    const toggleThemeViaSettings = async () => {
      await p.locator("#btn-stage-more").click();
      await p.locator("#btn-rail-ai-settings").click();
      await p.locator('[data-settings-tab="diagnostics"]').click();
      await p.locator("#btn-theme-toggle").click();
      await p.locator("#btn-close-ai-modal").click();
    };
    await toggleThemeViaSettings();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    const lightMetrics = await p.evaluate(() => ({
      chatBg: getComputedStyle(document.querySelector(".chat-pane")!).backgroundColor,
      hudBg: getComputedStyle(document.getElementById("stage-floating-hud")!).backgroundColor,
    }));
    expect(lightMetrics.chatBg).toBe("rgb(248, 248, 247)");
    await expect.poll(
      () => p.locator("#composer-box").evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
    expect(lightMetrics.hudBg).toContain("rgba(246, 246, 244");
    await toggleThemeViaSettings();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("dark");

    // 4. 960x720 narrow window: zero horizontal overflow & every stage HUD + More popover stays in bounds
    await p.setViewportSize({ width: 960, height: 720 });
    await p.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const narrowCheck = await p.evaluate(() => {
      const hud = document.getElementById("stage-floating-hud")!;
      const hudRect = hud.getBoundingClientRect();
      const buttons = Array.from(hud.querySelectorAll<HTMLButtonElement>(".stage-hud-actions > button")).filter(
        (btn) => getComputedStyle(btn).display !== "none",
      );
      const allInsideHud = buttons.every((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.left >= hudRect.left - 0.5 && r.right <= Math.min(hudRect.right, window.innerWidth) + 0.5
          && r.top >= hudRect.top - 0.5 && r.bottom <= hudRect.bottom + 0.5;
      });
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        hudDensity: hud.dataset.hudDensity,
        buttonCount: buttons.length,
        allInsideHud,
      };
    });
    expect(narrowCheck.docOverflow).toBeLessThanOrEqual(1);
    // Rail-free Plan A gives the Stage more room at 960px, keeping buttons comfortably inside the HUD.
    expect(["regular", "compact"]).toContain(narrowCheck.hudDensity);
    expect(narrowCheck.buttonCount).toBeGreaterThanOrEqual(4);
    expect(narrowCheck.allInsideHud).toBe(true);
    await p.setViewportSize({ width: 760, height: 720 });
    await p.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await p.locator("#stage-floating-hud").getAttribute("data-hud-density")).toBe("compact");

    // Stage More popover opens anchored cleanly inside 960x720 viewport
    await p.locator("#btn-stage-more").click();
    const morePop = p.locator("#stage-more-popover");
    await morePop.waitFor({ state: "visible" });
    const moreBox = await morePop.boundingBox();
    expect(moreBox).not.toBeNull();
    expect(moreBox!.x).toBeGreaterThanOrEqual(0);
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(960);
    expect(moreBox!.y).toBeGreaterThanOrEqual(0);
    expect(moreBox!.y + moreBox!.height).toBeLessThanOrEqual(720);
    await p.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Wave 2A-1: completes <=3-step stage slot adoption loop (pick hero-drone -> preview -> undo -> composer ref quick-apply -> save v2 -> bilingual i18n) with Apple Craft frosted popover", async () => {
    const { deflateSync } = await import("node:zlib");
    const makePngBuffer = (w: number, h: number, rgb: [number, number, number]): Buffer => {
      const crc32 = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c ^= buf[i]!;
          for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, "ascii");
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      const raw = Buffer.alloc((w * 4 + 1) * h);
      for (let y = 0; y < h; y++) {
        const row = y * (w * 4 + 1);
        raw[row] = 0;
        for (let x = 0; x < w; x++) {
          raw[row + 1 + x * 4] = rgb[0];
          raw[row + 1 + x * 4 + 1] = rgb[1];
          raw[row + 1 + x * 4 + 2] = rgb[2];
          raw[row + 1 + x * 4 + 3] = 255;
        }
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };

    const origDronePng = makePngBuffer(64, 64, [56, 242, 255]);
    const nextDronePng = makePngBuffer(64, 64, [245, 110, 80]);
    const refDronePng = makePngBuffer(64, 64, [52, 211, 153]);
    const origDroneDataUrl = `data:image/png;base64,${origDronePng.toString("base64")}`;
    const nextDroneDataUrl = `data:image/png;base64,${nextDronePng.toString("base64")}`;
    const refDroneDataUrl = `data:image/png;base64,${refDronePng.toString("base64")}`;

    page = await browser.newPage(createWorkbenchContextOptions({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" }));
    page.setDefaultTimeout(6000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === GAME_ORIGIN) {
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><body style="margin:0;background:#0b0e1e;display:flex;align-items:center;justify-content:center;height:100vh;color:#94a3b8;font-family:system-ui">Neon Survivor Stage Fixture<script>
            const heroObj = {
              sceneId: "neon-arena",
              objectId: "hero-drone",
              label: "\u4e3b\u89d2\u9713\u8679\u6218\u673a",
              kind: "player",
              assetSlotId: "hero-drone",
              screenBounds: { x: 0.42, y: 0.40, w: 0.16, h: 0.16 },
              props: { speed: 240 }
            };
            window.addEventListener("message", ({ data, origin, ports, source }) => {
              if (source !== parent || origin !== ${JSON.stringify(WORKBENCH_ORIGIN)}) return;
              if (data?.type !== "pm:bridge:connect" || ports.length !== 1) return;
              const port = ports[0];
              port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
              port.postMessage({
                type: "pm:bridge:projection",
                phase: "playing",
                protocolVersion: 1,
                sceneId: "neon-arena",
                seed: 42,
                tick: 60,
                ringsPassed: 0,
                totalRings: 12,
                score: 40,
                hull: 3,
                maxHull: 3,
                boostCharge: 1,
                objects: [heroObj],
                viewport: { cssWidth: 960, cssHeight: 540, dpr: 1 }
              });
              port.onmessage = ({ data: req }) => {
                const { type, reqId, normX, normY, objectId } = req;
                if (type === "pm:bridge:pick") {
                  port.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: heroObj });
                } else if (type === "pm:bridge:select") {
                  port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
                } else if (type === "pm:bridge:teardown") {
                  port.postMessage({ type: "pm:bridge:torn_down", reqId });
                }
              };
            });
          </script></body>`,
        });
      }
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(
      ({ gameOrigin, session, origDataUrl, nextDataUrl, refDataUrl }) => {
        window.localStorage.setItem("pressmake.uiMode", "creator");
        const ORIG_HASH = "bb16769a2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        const NEXT_HASH = "cc2277aa2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        const REF_HASH = "dd3388bb2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        let currentRev = 1;
        let casVersion = 1;
        let docRev = 1;
        let slotHash = ORIG_HASH;
        let slotPath = "assets/hero-drone.png";
        let stagedHash: string | null = null;
        let stagedPath: string | null = null;
        let pickCounter = 0;

        const slotQa = {
          importCalls: [] as Array<{ slotId: string; sourceFilePath?: string; referenceImageDataUrl?: string; promoteToRevision?: boolean }>,
          inlineCalls: 0,
          undoCalls: 0,
          promoteCalls: 0,
          rollbackCalls: 0,
        };

        const now = () => new Date().toISOString();
        const makeSessionSnap = () => ({
          projectId: "slot-proj-1",
          projectSessionId: session,
          projectSessionEpoch: 1,
          documentRevision: docRev,
          activeRuntimeRevision: docRev,
          lastStageAckRevision: docRev,
          dirty: stagedHash !== null,
          canUndo: stagedHash !== null,
          canRedo: false,
          undoCount: stagedHash !== null ? 1 : 0,
          redoCount: 0,
          lastCheckpointId: "chk-v1",
          documentView: {
            schemaVersion: 1,
            projectId: "slot-proj-1",
            engineId: "phaser-2d",
            skeletonId: "neon-survivor",
            documentRevision: docRev,
            specs: [],
            values: {},
            entities: [],
            assetSlots: [
              {
                slotId: "hero-drone",
                kind: "sprite",
                label: "\u4e3b\u89d2\u9713\u8679\u6218\u673a",
                adoptedPath: stagedPath ?? slotPath,
                adoptedHash: stagedHash ?? slotHash,
              },
            ],
          },
        });

        const makeProjSnap = () => ({
          projectSessionId: session,
          project: {
            projectId: "slot-proj-1",
            name: "Neon Survivor",
            engineId: "phaser-2d",
            skeletonId: "neon-survivor",
          },
          workspaceDir: "/fixture/neon-survivor",
          pointers: { previewRev: currentRev, casVersion, updatedAt: now() },
          syncState: { syncedCasVersion: casVersion, pendingSyncSourceRev: null },
          bootstrapState: "ready",
          config: { schemaVersion: 1, specs: [], values: {} },
          assetsManifest: {
            schemaVersion: 1,
            slots: [
              {
                slotId: "hero-drone",
                kind: "sprite",
                label: "\u4e3b\u89d2\u9713\u8679\u6218\u673a",
                adoptedHash: slotHash,
                adoptedPath: slotPath,
                expectedWidth: 64,
                expectedHeight: 64,
                maxAspectDelta: 0.15,
                provenance: { source: "procedural", license: "MIT" },
              },
            ],
          },
          constraints: null,
          preview: null,
          revisions: Array.from({ length: currentRev }, (_, i) => ({
            revision: i + 1,
            parentRevision: i === 0 ? null : i,
            summary: `v${i + 1}`,
            sourceRev: "a".repeat(64),
            artifactDigestHex: "b".repeat(64),
            artifactDigestLabel: "bbbbbbbbbbbb",
            evidenceId: `ev-${i + 1}`,
            piActiveLeafId: null,
            createdAt: now(),
          })),
          busyByOtherProcess: false,
          needsRepair: false,
          activeTurn: null,
          costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
        });

        Object.assign(window, {
          slotQa,
          pressmakeDesktop: {
            onStudioEvent: () => () => {},
            getDesktopInfo: async () => null,
            getAiSettings: async () => ({
              activeEngine: "codex-cli",
              byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
              codex: { enabled: false, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
            }),
            listConfiguredProviders: async () => [],
            getByokPresets: async () => [],
            listEngineCatalog: async () => [],
            listManagedProjects: async () => [],
            getProjectStorageStats: async () => null,
            getProjectState: async () => makeProjSnap(),
            getChatHistory: async () => ({ revision: currentRev, items: [] }),
            getRevisionSummary: async () => ({ configValues: {} }),
            startPreview: async (req?: { revision?: number }) => ({
              projectSessionId: session,
              baseUrl: `${gameOrigin}/?rev=${req?.revision ?? currentRev}`,
              origin: gameOrigin,
              bridgeNonce: "slot-nonce",
              revision: req?.revision ?? currentRev,
              seed: 42,
              sceneId: "neon-arena",
            }),
            getCreatorSessionState: async () => makeSessionSnap(),
            dispatchEditCommand: async () => ({
              result: { status: "rejected", operationId: "raw", impactScope: "asset_slot", documentRevision: docRev, requiresBuild: false, applyPolicy: "live", reason: "Use verified adoption" },
              snapshot: makeSessionSnap(),
            }),
            ackStageRevision: async (req: { appliedRevision: number }) => ({
              accepted: true,
              ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" },
              snapshot: makeSessionSnap(),
            }),
            readWorkspaceMediaAsset: async () => ({
              path: slotPath,
              kind: "image",
              bytes: 256,
              mimeType: "image/png",
              dataUrl: slotHash === REF_HASH ? refDataUrl : slotHash === NEXT_HASH ? nextDataUrl : origDataUrl,
              width: 64,
              height: 64,
            }),
            pickLocalImage: async () => {
              pickCounter += 1;
              if (pickCounter === 1) return { canceled: false, path: "/tmp/fake-svg.png" };
              return { canceled: false, path: "/tmp/hero-drone-crimson.png" };
            },
            importAndAdoptLocalAsset: async (req: (typeof slotQa.importCalls)[number]) => {
              slotQa.importCalls.push(req);
              if (req.sourceFilePath?.includes("fake-svg")) {
                throw new Error("Rejected unsafe markup/script payload (<svg) for raster slot \"hero-drone\"");
              }
              const fromReference = Boolean(req.referenceImageDataUrl);
              docRev += 1;
              stagedHash = fromReference ? REF_HASH : NEXT_HASH;
              stagedPath = `assets/hero-drone-${stagedHash.slice(0, 10)}.png`;
              return {
                attemptId: `att-${docRev}`,
                committed: false,
                keptRevision: currentRev,
                sessionAdoption: {
                  result: { status: "accepted", operationId: `op-${docRev}`, impactScope: "asset_slot", documentRevision: docRev, requiresBuild: false, applyPolicy: "live" },
                  snapshot: makeSessionSnap(),
                  assetId: "intake-local-1",
                  adoptedPath: stagedPath,
                  contentHash: stagedHash,
                  previewDataUrl: fromReference ? refDataUrl : nextDataUrl,
                  mediaType: "image/png",
                  width: 64,
                  height: 64,
                  bytes: 512,
                },
              };
            },
            adoptInlineGeneratedImage: async () => {
              slotQa.inlineCalls += 1;
              throw new Error("User reference passed to generated-image verification");
            },
            undoEditCommand: async (req: { expectedOperationId?: string }) => {
              if (req.expectedOperationId !== `op-${docRev}`) throw new Error("Expected the exact slot preview operation");
              slotQa.undoCalls += 1;
              stagedHash = null;
              stagedPath = null;
              docRev += 1;
              const opId = `undo-${docRev}`;
              return {
                result: {
                  status: "accepted",
                  operationId: opId,
                  normalizedPatch: { adoptedPath: slotPath, adoptedHash: slotHash },
                  impactScope: "asset_slot",
                  documentRevision: docRev,
                  requiresBuild: false,
                  applyPolicy: "live",
                },
                appliedCommand: {
                  operationId: opId,
                  projectSessionEpoch: 1,
                  expectedDocumentRevision: docRev - 1,
                  target: { kind: "asset_slot", slotId: "hero-drone" },
                  patch: { adoptedPath: slotPath, adoptedHash: slotHash },
                  applyPolicy: "live",
                  source: "undo_redo",
                },
                snapshot: makeSessionSnap(),
              };
            },
            createCreatorCheckpoint: async (req: { promoteToRevision?: boolean }) => {
              if (req.promoteToRevision) {
                slotQa.promoteCalls += 1;
                currentRev += 1;
                casVersion += 1;
                if (stagedHash && stagedPath) {
                  slotHash = stagedHash;
                  slotPath = stagedPath;
                  stagedHash = null;
                  stagedPath = null;
                }
              }
              return {
                ok: true,
                checkpointId: `chk-v${currentRev}`,
                documentRevision: docRev,
                committedRevision: req.promoteToRevision ? currentRev : null,
                persistedMs: 12,
                snapshot: makeSessionSnap(),
              };
            },
            submitRollback: async (req: { targetRevision: number }) => {
              slotQa.rollbackCalls += 1;
              currentRev += 1;
              casVersion += 1;
              slotHash = ORIG_HASH;
              slotPath = "assets/hero-drone.png";
              return {
                attemptId: `rb-${currentRev}`,
                committed: true,
                keptRevision: currentRev,
                revision: { revision: currentRev, parentRevision: req.targetRevision, summary: "rollback" },
              };
            },
            copyTextToClipboard: async () => ({ ok: true }),
            setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
            notifyTurnFinished: async () => ({ ok: true }),
            captureStageFrame: async () => ({ dataUrl: null }),
            listWorkspaceFiles: async () => [],
            listExportTargetProfiles: async () => [],
            listArtRecipes: async () => ({ defaultFamilyId: "sunlit-craft-ceramic", recipes: [] }),
          },
        });
      },
      {
        gameOrigin: GAME_ORIGIN,
        session: SESSION,
        origDataUrl: origDroneDataUrl,
        nextDataUrl: nextDroneDataUrl,
        refDataUrl: refDroneDataUrl,
      },
    );

    await page.goto(`${WORKBENCH_ORIGIN}/`);
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // Step 1: Select hero-drone (declares explicit assetSlotId: "hero-drone")
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
    const chipBtn = page.locator("#btn-sel-slot-adopt");
    await chipBtn.waitFor({ state: "visible" });
    expect(await chipBtn.textContent()).toContain("\u66ff\u6362\u8d34\u56fe");

    // Step 2: Open frosted Apple Craft slot-adoption popover & assert anchoring/craft
    await chipBtn.click();
    const pop = page.locator("#slot-adoption-popover");
    await pop.waitFor({ state: "visible" });
    const popBox = await pop.boundingBox();
    expect(popBox).not.toBeNull();
    expect(popBox!.x).toBeGreaterThanOrEqual(8);
    expect(popBox!.y).toBeGreaterThanOrEqual(8);
    expect(popBox!.x + popBox!.width).toBeLessThanOrEqual(1440 - 8);
    expect(popBox!.y + popBox!.height).toBeLessThanOrEqual(900 - 8);
    const craftCss = await pop.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { backdrop: cs.backdropFilter, radius: cs.borderTopLeftRadius };
    });
    expect(craftCss.backdrop).toContain("blur(24px)");
    expect(craftCss.radius).toBe("14px");

    // Step 2b: Invalid / disguised SVG file is rejected cleanly without advancing revision!
    await pop.locator('[data-slot-action="pick-local"]').click();
    const alertBox = pop.locator('[role="alert"]');
    await alertBox.waitFor({ state: "visible" });
    expect(await alertBox.textContent()).toContain("\u539f\u7d20\u6750\u4e0e\u7248\u672c\u53f7\u672a\u53d8");
    expect(await page.locator("#slot-adoption-preview-bar").isVisible()).toBe(false);

    // Step 3 checks the live unsaved preview after choosing a valid 64x64 PNG.
    await pop.locator('[data-slot-action="pick-local"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("previewing");
    expect(await pop.textContent()).toContain("\u9884\u89c8\u4e2d · \u672a\u4fdd\u5b58");
    const previewBar = page.locator("#slot-adoption-preview-bar");
    await previewBar.waitFor({ state: "visible" });
    const stageProxy = page.locator("#slot-adoption-stage-proxy");
    await stageProxy.waitFor({ state: "visible" });
    expect(await stageProxy.locator("img").getAttribute("src")).toBe(nextDroneDataUrl);

    // Compare Original toggles spatial proxy cleanly
    await pop.locator('[data-slot-action="toggle-compare"]').click();
    expect(await stageProxy.isVisible()).toBe(false);
    await pop.locator('[data-slot-action="toggle-compare"]').click();
    expect(await stageProxy.isVisible()).toBe(true);

    // One-click Undo restores original cleanly
    await pop.locator('[data-slot-action="undo"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("idle");
    expect(await previewBar.isVisible()).toBe(false);
    expect(await stageProxy.isVisible()).toBe(false);

    // Composer Reference Attachment Quick-Apply -> Preview -> Save as v2!
    await page.locator("#inp-composer-file").setInputFiles({
      name: "emerald-drone-ref.png",
      mimeType: "image/png",
      buffer: refDronePng,
    });
    const quickApplyBtn = page.locator("#btn-composer-apply-slot-ref");
    await quickApplyBtn.waitFor({ state: "visible" });
    expect(await quickApplyBtn.textContent()).toContain("\u76f4\u63a5\u5e94\u7528\u5230\u300c\u4e3b\u89d2\u9713\u8679\u6218\u673a\u300d");
    await quickApplyBtn.click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("previewing");
    expect(await stageProxy.locator("img").getAttribute("src")).toBe(refDroneDataUrl);

    // Save as New Version -> seals v2, clears unsaved preview proxy & bar
    await pop.locator('[data-slot-action="save"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("saved");
    expect(await pop.textContent()).toContain("\u5df2\u4fdd\u5b58\u4e3a v2");
    expect(await previewBar.isVisible()).toBe(false);
    expect(await stageProxy.isVisible()).toBe(false);

    // Live bilingual en-US <-> zh-CN verification
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    await expect.poll(() => chipBtn.textContent()).toContain("Replace Texture");
    expect(await pop.textContent()).toContain("Saved as v2");
    expect(await pop.textContent()).toContain("Choose Local Image…");
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("zh-CN"));
    await expect.poll(() => chipBtn.textContent()).toContain("\u66ff\u6362\u8d34\u56fe");

    const qaSummary = await page.evaluate(() => (window as unknown as { slotQa: { importCalls: unknown[]; inlineCalls: number; undoCalls: number; promoteCalls: number } }).slotQa);
    expect(qaSummary.importCalls).toHaveLength(3);
    expect(qaSummary.importCalls[2]).toMatchObject({ referenceImageDataUrl: refDroneDataUrl, promoteToRevision: false });
    expect(qaSummary.inlineCalls).toBe(0);
    expect(qaSummary.undoCalls).toBe(1);
    expect(qaSummary.promoteCalls).toBe(1);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Item 226: Assets subnav shows only 4 centered visual tabs (Images, 3D Models, Audio, VFX) with no Library tab in zh-CN and en-US", async () => {
    const { page, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      projectEngine: "three-3d",
      aiReady: true,
    });
    await page.goto(`${WORKBENCH_ORIGIN}/`);
    await page.evaluate(async () => {
      const ui = (window as UxFixtureWindow).__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      ui.setActiveTab("assets");
    });

    expect(await page.locator('[data-assets-cat="library"]').count()).toBe(0);
    expect(await page.locator("#assets-library-section").count()).toBe(0);

    const readVisibleTabLayout = () =>
      page.evaluate(() => {
        const subnav = document.querySelector<HTMLElement>("#view-assets .assets-subnav");
        const pillsWrap = document.getElementById("assets-cat-pills");
        if (!subnav || !pillsWrap) return null;
        const subnavRect = subnav.getBoundingClientRect();
        const wrapRect = pillsWrap.getBoundingClientRect();
        const buttons = Array.from(pillsWrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter((btn) => {
          const style = getComputedStyle(btn);
          return style.display !== "none" && style.visibility !== "hidden" && !btn.classList.contains("hidden");
        });
        const rects = buttons.map((b) => b.getBoundingClientRect());
        const singleRow = rects.every((r) => Math.abs(r.top - rects[0]!.top) <= 2);
        return {
          labels: buttons.map((b) => b.textContent?.trim() ?? ""),
          centerOffsetPx: Math.abs((wrapRect.left + wrapRect.width / 2) - (subnavRect.left + subnavRect.width / 2)),
          singleRow,
        };
      });

    // Verify zh-CN layout & tab switching
    const zhLayout = await readVisibleTabLayout();
    expect(zhLayout?.labels).toEqual(["\u56fe\u7247", "3D \u6a21\u578b", "\u97f3\u9891", "\u7279\u6548"]);
    expect(zhLayout?.singleRow).toBe(true);
    expect(zhLayout?.centerOffsetPx).toBeLessThanOrEqual(2);

    const tabSelectors = [
      '[data-assets-cat="visual"]',
      '[data-assets-cat="model3d"]',
      '[data-assets-cat="audio"]',
      "#btn-assets-cat-vfx",
      '[data-assets-cat="visual"]',
    ];
    for (const sel of tabSelectors) {
      const tab = page.locator(sel);
      await tab.click();
      expect(await tab.getAttribute("aria-selected")).toBe("true");
    }

    // Verify en-US layout & tab switching
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    const enLayout = await readVisibleTabLayout();
    expect(enLayout?.labels).toEqual(["Images", "3D Models", "Audio", "VFX"]);
    expect(enLayout?.singleRow).toBe(true);
    expect(enLayout?.centerOffsetPx).toBeLessThanOrEqual(2);

    for (const sel of tabSelectors) {
      const tab = page.locator(sel);
      await tab.click();
      expect(await tab.getAttribute("aria-selected")).toBe("true");
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("opens image provider settings when the Images gallery has no connected model", async () => {
    const { page } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });
    await page.evaluate(async () => {
      const ui = (window as UxFixtureWindow).__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      ui.setActiveTab("assets");
    });
    await page.locator('[data-assets-cat="visual"]').click();
    await page.locator("#btn-visual-gen-poster").click();
    await page.locator("#ai-settings-modal").waitFor({ state: "visible" });
    expect(await page.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
  });

  it.each(["zh-CN", "en-US"] as const)("Images gallery generates, retries and applies the selected poster in %s", async locale => {
    const { page, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true, projectEngine: "three-3d", aiReady: true, imageReady: true,
    });
    type PosterWindow = UxFixtureWindow & {
      calls: number;
      applied?: string;
      finish: (fail?: boolean) => void;
    };
    await page.evaluate(async locale => {
      const w = window as PosterWindow;
      const ui = w.__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      ui.setLocale(locale);
      ui.setActiveTab("assets");
      w.calls = 0;
      Object.assign(w.pressmakeDesktop, {
        generateTitlePoster: () => new Promise((resolve, reject) => {
          const n = ++w.calls;
          const canvas = document.createElement("canvas");
          canvas.width = 160 * n;
          canvas.height = 90 * n;
          w.finish = fail => fail ? reject(new Error("429 quota / private details")) : resolve({
            candidateId: "poster-" + n, relPath: "assets/title-backdrop.png",
            width: canvas.width, height: canvas.height, dataUrl: canvas.toDataURL(),
          });
        }),
        submitAgentTurn: (req: { titlePosterCandidateId?: string }) => new Promise(resolve => {
          w.applied = req.titlePosterCandidateId ?? "unexpected";
          w.finish = () => resolve({ committed: false, errorCode: "TURN_CANCELLED" });
        }),
      });
    }, locale);
    const zh = locale === "zh-CN";
    await page.locator('[data-assets-cat="visual"]').click();
    const start = page.locator("#btn-visual-gen-poster");
    const status = page.locator("#asset-slot-grid [role=status]");
    const error = page.locator("#asset-slot-grid [role=alert]");
    const apply = page.locator("#btn-visual-apply-poster");
    const again = page.locator("#btn-visual-regenerate-poster");
    const dim = page.locator(".vg-poster .vg-art-dim");
    const finish = (fail = false) => page.evaluate(fail => (window as PosterWindow).finish(fail), fail);
    await start.click();
    await start.locator(".vg-spinner").waitFor();
    expect(await start.innerText()).toContain(zh ? "\u6b63\u5728\u751f\u6210\u6d77\u62a5…" : "Generating poster…");
    expect(await start.isDisabled()).toBe(true);
    expect(await status.innerText()).toContain(zh ? "\u51e0\u79d2" : "few seconds");
    expect(await page.locator("#btn-visual-upload-local").isDisabled()).toBe(true);
    await finish(true);
    expect(await error.innerText()).toContain(zh ? "\u989d\u5ea6" : "limit");
    expect(await error.innerText()).not.toContain("private details");
    expect(await start.isEnabled()).toBe(true);
    await start.click();
    await finish();
    expect(await dim.innerText()).toBe("320 × 180");
    expect(await page.locator(".vg-poster img").evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(320);
    expect(await apply.innerText()).toBe(zh ? "\u63a5\u5165\u5f00\u59cb\u754c\u9762" : "Apply to Title Screen");
    expect(await again.innerText()).toBe(zh ? "\u91cd\u65b0\u751f\u6210" : "Regenerate");
    await again.click();
    await again.locator(".vg-spinner").waitFor();
    expect(await apply.isDisabled()).toBe(true);
    await finish();
    await page.locator(".vg-poster .vg-art-dim", { hasText: "480 × 270" }).waitFor();
    expect(await page.evaluate(() => (window as PosterWindow).applied)).toBeUndefined();
    await apply.click();
    await page.waitForFunction(() => Boolean((window as PosterWindow).applied));
    expect(await page.evaluate(() => (window as PosterWindow).applied)).toBe("poster-3");
    expect(await status.innerText()).toContain(zh ? "AI \u6b63\u5728\u66f4\u65b0\u9879\u76ee" : "AI is updating the project");
    expect(await again.isDisabled()).toBe(true);
    await finish();
    await status.waitFor({ state: "hidden" });
    expect(await again.isEnabled()).toBe(true);
    expect(await page.evaluate(() => (window as PosterWindow).calls)).toBe(3);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Item 229: Images tab enforces Apple Craft empty state, non-clipping engine trigger, 1-click Art Style, visual palette, collapsed UI Skin, and zero jargon", async () => {
    const { page, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      projectEngine: "three-3d",
      aiReady: true,
    });
    await page.evaluate(async () => {
      const ui = (window as UxFixtureWindow).__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      ui.setActiveTab("assets");
    });
    await page.locator('[data-assets-cat="visual"]').click();

    const forbiddenJargon = /2\s*\u8d44\u4ea7|2-asset|9-slice|\u4e5d\u5bab\u683c|ornament-only|\u88c5\u9970\u56de\u9000|\u79bb\u7ebf\u5e95\u6846|≥44px|\u70ed\u533a|\u7248\u672c\u5feb\u7167\u6301\u4e45\u5316|\u521b\u4f5c\u62a4\u680f|\u5341\u516d\u8fdb\u5236/i;

    // 1. Check non-clipping top-right trigger at 1440px and 1024px
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      expect(await page.locator("#assets-img-cap-badge").isVisible(), `width=${width}`).toBe(true);
      const layout = await page.evaluate(() => {
        const subnav = document.querySelector<HTMLElement>("#view-assets .assets-subnav");
        const badge = document.getElementById("assets-img-cap-badge");
        if (!subnav || !badge) return null;
        const sRect = subnav.getBoundingClientRect();
        const bRect = badge.getBoundingClientRect();
        return {
          width: bRect.width,
          fitsInsideRight: bRect.right <= sRect.right + 1,
          notClippedText: badge.scrollWidth <= badge.clientWidth + 2,
          text: badge.textContent?.trim() ?? "",
        };
      });
      expect(layout?.width, `width=${width}`).toBeGreaterThan(30);
      expect(layout?.fitsInsideRight, `width=${width}`).toBe(true);
      expect(layout?.notClippedText, `width=${width}`).toBe(true);
      expect(layout?.text).toContain("\u751f\u56fe");
    }

    // 2. Empty state has single primary button, collapsed drawers, zero jargon
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(await page.locator("#view-assets .vg-btn-primary:visible").count()).toBe(1);
    expect(await page.locator("#btn-visual-gen-poster").isVisible()).toBe(true);
    expect(await page.locator("#btn-visual-upload-local").isVisible()).toBe(true);
    expect(await page.locator("#art-bible-drawer").isVisible()).toBe(false);
    expect(await page.locator("[data-ui-skin-drawer]").count()).toBe(0);
    expect(await page.locator("#btn-jump-creator-rules").count()).toBe(0);
    expect(await page.locator("#art-bible-status-badge").count()).toBe(0);
    const zhText = (await page.locator("#view-assets").innerText()).trim();
    expect(zhText).not.toMatch(forbiddenJargon);

    // 3. Expand Art Style custom details + Game UI Skin drawer -> visual color pickers, flush right-edge toggles, chevron on more-details & zero duplicate select
    await page.locator("#btn-toggle-art-style").click();
    expect(await page.locator("#art-bible-drawer").isVisible()).toBe(true);
    expect(await page.locator('#art-bible-palette-swatches input[type="color"]').count()).toBeGreaterThanOrEqual(4);
    expect(await page.locator("#art-bible-more-details > summary svg.vg-more-chev").count()).toBe(1);
    await page.locator("#btn-toggle-ui-skin").click();
    expect(await page.locator("[data-ui-skin-drawer]").isVisible()).toBe(true);
    expect(await page.locator("[data-ui-skin-drawer] select").count()).toBe(0);
    await page.mouse.move(10, 10);
    const toggleAlignment = await page.evaluate(() => {
      const stack = document.getElementById("assets-visual-utility-stack");
      const artToggle = document.getElementById("btn-toggle-art-style");
      const skinToggle = document.getElementById("btn-toggle-ui-skin");
      if (!stack || !artToggle || !skinToggle) return null;
      const sr = stack.getBoundingClientRect();
      const ar = artToggle.getBoundingClientRect();
      const kr = skinToggle.getBoundingClientRect();
      return {
        artRightGapPx: Math.abs(sr.right - ar.right),
        skinRightGapPx: Math.abs(sr.right - kr.right),
        artBg: getComputedStyle(artToggle).backgroundColor,
        skinBg: getComputedStyle(skinToggle).backgroundColor,
      };
    });
    expect(toggleAlignment?.artRightGapPx).toBeLessThanOrEqual(1.5);
    expect(toggleAlignment?.skinRightGapPx).toBeLessThanOrEqual(1.5);
    expect(toggleAlignment?.artBg).toBe("rgba(0, 0, 0, 0)");
    expect(toggleAlignment?.skinBg).toBe("rgba(0, 0, 0, 0)");

    // 4. Switch to en-US -> 0 Chinese leak and 0 engineering jargon
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    const enText = (await page.locator("#view-assets").innerText()).trim();
    expect(/[\u4e00-\u9fff]/.test(enText), `Unexpected Chinese in en-US Assets view: ${enText}`).toBe(false);
    expect(enText).not.toMatch(forbiddenJargon);
    expect(enText).toContain("No images yet");
    expect(enText).toContain("Generate Title Poster");
    expect(enText).toContain("Art Style");
    expect(enText).toContain("Game UI Skin");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
