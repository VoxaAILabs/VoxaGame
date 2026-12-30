import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { sha256Hex } from "@pressmake/protocol/node";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  BLENDER_GLB_OPTIMIZER_VERSION,
  BLENDER_SUPPORTED_RECIPES,
  collectGltfSceneNodes,
  createRestrictedWorkspaceOps,
  createTempWorkspace,
  inspectGlbBufferAsync,
  inspectGlbDracoCoverage,
  loadOfflineArtKitManifest,
  materializeArtKitFiles,
  optimizeGlbZeroBlender,
  readGlbDocument,
  workspaceFileIdentity,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  AUDIO_PRESETS,
  BlenderAssetJobOrderSchema,
  canRunBlenderJobMode,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  PLAYABLE_AD_MODES,
  PROP_3D_PRESETS,
  SimulationScenarioSchema,
  SimulationStrategySchema,
  assertSafeRelativePosixPath,
  type AudioPresetId,
  type PlayableAdMode,
  type Prop3DPresetId,
} from "@pressmake/protocol";
import type { StudioHost, StudioHostOptions, StudioProjectSnapshot } from "@pressmake/studio-host";

type McpInputSchema =
  | { type: "object"; properties: Record<string, McpInputSchema>; required?: string[]; additionalProperties: false }
  | { type: "array"; items: McpInputSchema; minItems: number; maxItems: number; uniqueItems?: true }
  | { type: "string"; description?: string; enum?: string[]; minLength?: number; maxLength?: number; pattern?: string }
  | { type: "integer" | "number"; minimum?: number; maximum?: number }
  | { type: "boolean" };

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: McpInputSchema;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

export type McpSimulateRunner = NonNullable<StudioHostOptions["simulateGame"]>;

export const PLAYTEST_RUNNER_UNAVAILABLE_CODE = "PLAYTEST_RUNNER_UNAVAILABLE" as const;
export const SIMULATE_RUNNER_UNAVAILABLE_CODE = "SIMULATE_RUNNER_UNAVAILABLE" as const;

const PLAYTEST_UNAVAILABLE_MESSAGE =
  "Playtest runner is not available in this standalone Playwright-free Press Make MCP session. " +
  "Read, inspect, diff, rollback, skills, check-pixel-art, and export tools remain available offline; " +
  "inject a playtestRunner or run `pressmake mcp` from the full CLI to execute headless playtests.";

const SIMULATE_UNAVAILABLE_MESSAGE =
  "Multi-seed game simulation runner is not available in this standalone Playwright-free Press Make MCP session. " +
  "Inject a simulateRunner or run `pressmake mcp` from the full CLI to run multi-seed simulations.";

export function createUnavailablePlaytestRunner(): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run() {
      throw new Error(PLAYTEST_UNAVAILABLE_MESSAGE);
    },
  };
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const PRESSMAKE_MCP_INSTRUCTIONS = [
  "Press Make local studio MCP server: inspect, edit, playtest, roll back, list $skills, process pixel/sprite assets, synthesize procedural WAV audio & 3D .glb props, and export verified games (including MRAID playable ad HTML).",
  "Every mutating tool executes inside an isolated candidate workspace and must pass Press Make's build + dual-viewport playtest gate before committing an immutable CAS revision.",
  "Only use tools listed by this CLI. Probe blender_capabilities before local jobs. Voxa3D and ElevenLabs require Desktop.",
  "Call pressmake_project_info first to see engineId, current revision, tuning config, design constraints, and asset slots.",
].join("\n");

const MCP_EXPORT_DIR = ".pressmake/exports";
const NON_BLANK = { type: "string", pattern: "\\S" } as const;

const glbPath = { ...NON_BLANK, maxLength: 256, description: "Project-relative GLB under assets/. Use a new path for output." };
export const PRESSMAKE_MCP_TOOLS: McpToolSpec[] = [
  {
    name: "pressmake_project_info",
    description:
      "Read current Press Make project metadata, revision pointers, tuning config, design constraints, and asset slots.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pressmake_list_files",
    description: "List all tracked files in the Press Make project workspace with sizes and kinds.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pressmake_read_file",
    description: "Read a UTF-8 source or config file from the Press Make project workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { ...NON_BLANK, maxLength: 512, description: "Workspace-relative POSIX path (e.g. src/main.ts)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_write_and_verify",
    description:
      "Write 1-16 UTF-8 source files in an isolated candidate workspace, run Press Make's authoritative build + dual-viewport playtest gate, and commit a new verified CAS revision if passing.",
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: {
            type: "object",
            properties: {
              path: { ...NON_BLANK, maxLength: 512 },
              content: { type: "string", maxLength: 1024 * 1024 },
            },
            required: ["path", "content"],
            additionalProperties: false,
          },
        },
        summary: { ...NON_BLANK, maxLength: 200, description: "Short summary of the change" },
      },
      required: ["edits"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_playtest",
    description: "Run Press Make's dual-viewport automated playtest gate on the current workspace (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        seed: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        sceneId: { ...NON_BLANK, maxLength: 128 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_simulate_game",
    description: "Build the current game in isolation and compare idle and active gameplay across seeds.",
    inputSchema: {
      type: "object",
      properties: {
        seeds: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          uniqueItems: true,
          items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        },
        sceneId: { ...NON_BLANK, maxLength: 128 },
        durationMsPerSeed: { type: "integer", minimum: 200, maximum: 15_000 },
        strategies: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true,
          items: { type: "string", enum: [...SimulationStrategySchema.options] } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_revision_history",
    description: "List verified CAS revisions in the project ledger with summaries and digests.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "pressmake_revision_diff",
    description: "Compute a file-level unified code diff between two verified CAS revisions.",
    inputSchema: {
      type: "object",
      properties: {
        revision: { type: "integer", minimum: 1 },
        compareToRevision: { type: "integer", minimum: 1 },
      },
      required: ["revision"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_rollback",
    description: "Atomically roll back the project preview and workspace to an earlier verified CAS revision.",
    inputSchema: {
      type: "object",
      properties: {
        targetRevision: { type: "integer", minimum: 1 },
      },
      required: ["targetRevision"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_check_pixel_art",
    description:
      "Inspect a workspace PNG sprite for pixel-art grid scale, semi-transparent artifacts, palette count, isolated noise pixels, outline coverage, and feet baseline alignment.",
    inputSchema: {
      type: "object",
      properties: {
        path: { ...NON_BLANK, maxLength: 256 },
        expectedWidth: { type: "integer", minimum: 1, maximum: 4096 },
        expectedHeight: { type: "integer", minimum: 1, maximum: 4096 },
        maxColors: { type: "integer", minimum: 1, maximum: 256 },
        outlineHex: { type: "string", pattern: "^#?[0-9a-fA-F]{6}$" },
        baselineRow: { type: "integer", minimum: 0, maximum: 4095 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_image_process",
    description:
      "Run pure-Node sprite processing (bg_remove, trim, crop, resize, grid_split, fix_pixel_art) and commit as a verified CAS revision.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art"] },
        inputPath: { ...NON_BLANK, maxLength: 256 },
        outputPath: { ...NON_BLANK, maxLength: 256 },
        outputDir: { ...NON_BLANK, maxLength: 256 },
        prefix: { ...NON_BLANK, maxLength: 64 },
        tolerance: { type: "number", minimum: 0, maximum: 255 },
        keyColorHex: { type: "string", pattern: "^#?[0-9a-fA-F]{6}$" },
        feather: { type: "number", minimum: 0, maximum: 64 },
        padding: { type: "integer", minimum: 0, maximum: 64 },
        x: { type: "integer", minimum: 0, maximum: 8192 },
        y: { type: "integer", minimum: 0, maximum: 8192 },
        width: { type: "integer", minimum: 1, maximum: 4096 },
        height: { type: "integer", minimum: 1, maximum: 4096 },
        interpolation: { type: "string", enum: ["nearest", "bilinear"] },
        cols: { type: "integer", minimum: 1, maximum: 32 },
        rows: { type: "integer", minimum: 1, maximum: 32 },
        skipEmpty: { type: "boolean" },
        targetWidth: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        targetHeight: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        mergeDistance: { type: "number", minimum: 0, maximum: 64 },
        preserveScale: { type: "boolean" },
      },
      required: ["op", "inputPath"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_generate_sfx",
    description:
      "Synthesize a 0-cost deterministic 16-bit PCM WAV SFX or looping BGM into the workspace and commit as a verified CAS revision.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: [...AUDIO_PRESETS] },
        outputPath: { ...NON_BLANK, maxLength: 256 },
        durationSec: { type: "number", minimum: 0.05, maximum: 8 },
        frequencyHz: { type: "number", minimum: 60, maximum: 4000 },
        volume: { type: "number", minimum: 0.05, maximum: 1 },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
      },
      required: ["preset", "outputPath"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_export_zip",
    description:
      `Export a verified itch.io-ready HTML5 ZIP archive for a committed revision under ${MCP_EXPORT_DIR}/ (e.g. ${MCP_EXPORT_DIR}/game.zip).`,
    inputSchema: {
      type: "object",
      properties: {
        outPath: { ...NON_BLANK, maxLength: 1024 },
        revision: { type: "integer", minimum: 1 },
      },
      required: ["outPath"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_export_html",
    description:
      `Export a single-file offline-playable HTML file (standard or MRAID playable ad mode with 2/5 MiB gzip budget readout) for a committed revision under ${MCP_EXPORT_DIR}/ (e.g. ${MCP_EXPORT_DIR}/game.html).`,
    inputSchema: {
      type: "object",
      properties: {
        outPath: { ...NON_BLANK, maxLength: 1024 },
        revision: { type: "integer", minimum: 1 },
        playableAdMode: { type: "string", enum: [...PLAYABLE_AD_MODES] },
        ctaUrl: { type: "string", maxLength: 512, description: "Optional http:// or https:// store CTA URL for MRAID playable ad mode" },
      },
      required: ["outPath"],
      additionalProperties: false,
    },
  },
  {
    name: "pressmake_list_skills",
    description:
      "List available Press Make $skills (studio built-in, engine-specific, and project-local custom skills) for this project.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "blender_capabilities",
    description: "Probe local headless Blender, glTF exporter and OS sandbox. Scripts require os-sandbox-verified.",
    inputSchema: { type: "object", properties: { verifySandbox: { type: "boolean" } }, additionalProperties: false },
  },
  {
    name: "run_blender_asset_job",
    description: "Build a PBR GLB with local Blender and verify a new revision. Supply scriptSource or recipeId. Draco defaults to true.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["outputPath"],
      properties: {
        outputPath: glbPath,
        mode: { type: "string", enum: ["sandboxed-script", "parametric-library"] },
        scriptSource: { ...NON_BLANK, maxLength: 131072, description: "Geometry only. Use bpy, bmesh and math. The host exports the model." },
        recipeId: { type: "string", enum: [...BLENDER_SUPPORTED_RECIPES] },
        preserveNodes: { type: "array", minItems: 1, maxItems: 64, items: { ...NON_BLANK, maxLength: 128 } },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
        draco: { type: "boolean" },
      },
    },
  },
  {
    name: "materialize_art_kit",
    description: "Copy verified offline kit IDs into assets/art-kit/ and verify a revision. Omit assetIds for all CC0 HDRIs and PBR maps.",
    inputSchema: {
      type: "object", additionalProperties: false, properties: {
        assetIds: { type: "array", minItems: 1, maxItems: 32, items: { ...NON_BLANK, maxLength: 128 } },
      },
    },
  },
  {
    name: "optimize_glb_asset",
    description: "Optimize a self-contained GLB to a new asset, verify geometry, bounds, Draco coverage and commit a verified revision.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["inputPath", "outputPath"],
      properties: { inputPath: glbPath, outputPath: glbPath, draco: { type: "boolean" } },
    },
  },
  {
    name: "pressmake_generate_3d_prop",
    description:
      "Generate a self-contained procedural low-poly glTF 2.0 binary (.glb) 3D prop and commit a verified revision.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: [...PROP_3D_PRESETS] },
        outputPath: { ...NON_BLANK, maxLength: 256 },
        primaryHex: { type: "string", pattern: "^#?[0-9a-fA-F]{6}$" },
        accentHex: { type: "string", pattern: "^#?[0-9a-fA-F]{6}$" },
        scale: { type: "number", minimum: 0.2, maximum: 10 },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
        slotId: { ...NON_BLANK, maxLength: 128 },
      },
      required: ["preset", "outputPath"],
      additionalProperties: false,
    },
  },
];

export async function resolveContainedMcpExportPath(
  workspaceDir: string,
  requestedOutPath: string,
  requiredExt: ".zip" | ".html",
): Promise<string> {
  const trimmed = requestedOutPath.trim();
  if (!trimmed) throw new Error("outPath is required");
  if (!trimmed.toLowerCase().endsWith(requiredExt)) {
    throw new Error(`Export path must end with ${requiredExt}`);
  }
  if (trimmed.includes("\0")) {
    throw new Error("Export path contains null byte");
  }
  const absOut = path.resolve(workspaceDir, trimmed);
  const exportRoot = path.resolve(workspaceDir, MCP_EXPORT_DIR);
  const rel = path.relative(exportRoot, absOut);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`MCP export path must stay inside ${MCP_EXPORT_DIR}/`);
  }
  assertSafeRelativePosixPath(rel.split(path.sep).join("/"));
  await assertNoSymlinkPath(absOut, { leaf: "file", allowMissing: true });
  return absOut;
}

export interface CreateMcpStudioSessionOptions {
  studioSkillsDir?: StudioHostOptions["studioSkillsDir"];
  enginesOptions?: StudioHostOptions["enginesOptions"];
  host?: StudioHost;
  playtestRunner?: PlaytestExecutor;
  simulateRunner?: McpSimulateRunner;
}

export interface McpStudioSession {
  workspaceDir: string;
  host: StudioHost;
  hasPlaytestRunner?: boolean;
  hasSimulateRunner?: boolean;
  blenderWorkspace?: () => Promise<string>;
  getSnapshot: () => Promise<StudioProjectSnapshot>;
  close: () => Promise<void>;
}

export async function createMcpStudioSession(
  workspaceDir: string,
  opts?: CreateMcpStudioSessionOptions,
): Promise<McpStudioSession> {
  const checked = await assertLocalNonNetworkRootAsync(workspaceDir);
  await assertNoSymlinkPath(checked, { leaf: "directory" });
  const hasCustomHost = Boolean(opts?.host);
  const hasPlaytestRunner = hasCustomHost || Boolean(opts?.playtestRunner);
  const hasSimulateRunner = hasCustomHost || Boolean(opts?.simulateRunner);
  const host =
    opts?.host ??
    new (await import("@pressmake/studio-host")).StudioHost({
      playtest: opts?.playtestRunner ?? createUnavailablePlaytestRunner(),
      ...(opts?.studioSkillsDir ? { studioSkillsDir: opts.studioSkillsDir } : {}),
      ...(opts?.enginesOptions ? { enginesOptions: opts.enginesOptions } : {}),
      ...(opts?.simulateRunner ? { simulateGame: opts.simulateRunner } : {}),
    });
  let scratch: Promise<string> | undefined;
  const opened = await host.openProject({ projectDir: checked, autoBootstrapV1: false });
  return {
    workspaceDir: opened.workspaceDir,
    host,
    hasPlaytestRunner,
    hasSimulateRunner,
    getSnapshot: () => host.getProjectState(),
    blenderWorkspace: () => scratch ??= createTempWorkspace("pressmake-cli-blender-"),
    async close() {
      try {
        if (hasCustomHost) await host.closeProject();
        else await host.close();
      } finally {
        if (scratch) await rm(await scratch, { recursive: true, force: true });
      }
    },
  };
}

export interface DispatchMcpStudioToolOptions {
  signal?: AbortSignal;
  playtestRunner?: PlaytestExecutor;
  simulateRunner?: McpSimulateRunner;
}

const LOCAL_WRITES = new Set(["materialize_art_kit", "run_blender_asset_job", "optimize_glb_asset"]);
const desktopServices = new Map([
  ["generate_3d_model", "Voxa3D"], ["generate_voxa3d", "Voxa3D"],
  ["elevenlabs", "ElevenLabs"], ["generate_sfx", "ElevenLabs"], ["generate_audio", "ElevenLabs"],
  ["generate_tts", "ElevenLabs"], ["generate_music", "ElevenLabs"], ["generate_sound_effect", "ElevenLabs"],
]);

function resolveCall(name: string, args: Record<string, unknown>) {
  // Recognize Desktop actions from shared skills without advertising Desktop wrappers.
  const { action, ...fields } = args;
  if (name === "pressmake_context" && action === "blender_capabilities" ||
      name === "pressmake_asset" && typeof action === "string" && LOCAL_WRITES.has(action)) {
    return { name: action, args: fields };
  }
  const service = name === "pressmake_audio" && (action === "sfx" || action === "music" || action === "tts")
    ? "ElevenLabs"
    : name === "pressmake_generate_sfx" ? undefined
      : desktopServices.get(name === "pressmake_asset" && typeof action === "string" ? action : name.replace(/^pressmake_/, ""));
  if (service) {
    const notice = { available: false, requiresDesktopHost: true, service, errorCode: "DESKTOP_HOST_REQUIRED",
      error: `${service} requires the configured Desktop host. CLI cannot access Desktop credentials.` };
    return { name, args, notice: { isError: true, content: [{ type: "text" as const, text: JSON.stringify(notice) }] } };
  }
  const local = name.replace(/^pressmake_/, "");
  return { name: LOCAL_WRITES.has(local) || local === "blender_capabilities" ? local : name, args };
}

async function availableTools(session: McpStudioSession, overrides?: DispatchMcpStudioToolOptions) {
  const writable = session.hasPlaytestRunner !== false;
  const executor = writable ? session.host.getBlenderExecutor?.() : undefined;
  const [blender, kit] = await Promise.all([
    executor?.probeCapabilities({ verifySandbox: false }).catch(() => null),
    writable && loadOfflineArtKitManifest().catch(() => null),
  ]);
  return PRESSMAKE_MCP_TOOLS.filter(({ name }) => {
    if (name === "pressmake_playtest") return writable || Boolean(overrides?.playtestRunner);
    if (name === "pressmake_simulate_game") return session.hasSimulateRunner !== false || Boolean(overrides?.simulateRunner);
    if (name === "run_blender_asset_job") return blender?.available && blender.gltfExporterAvailable;
    if (name === "materialize_art_kit") return Boolean(kit);
    return writable || (!LOCAL_WRITES.has(name) && !["pressmake_write_and_verify", "pressmake_image_process",
      "pressmake_generate_sfx", "pressmake_generate_3d_prop"].includes(name));
  });
}

const assetLimit = 32 * 1024 * 1024;

function assetPath(value: unknown) {
  const relative = assertSafeRelativePosixPath(String(value));
  if (!relative.startsWith("assets/") || !/\.glb$/i.test(relative)) {
    throw new Error("Expected a relative .glb path under assets/");
  }
  return relative;
}

async function inspectAsset(bytes: Buffer, signal: AbortSignal) {
  const report = await inspectGlbBufferAsync(bytes, {
    signal, maxFileBytes: assetLimit, strictGeometry: { maxTriangles: 1_000_000, maxVertices: 3_000_000 },
  });
  if (!report.valid || !report.selfContained || !report.geometryVerified || !report.triangleCount ||
      !report.bounds || ![...report.bounds.min, ...report.bounds.max, ...report.bounds.size].every(Number.isFinite)) {
    throw new Error("Expected self-contained GLB with verified geometry and finite bounds");
  }
  const { doc } = readGlbDocument(bytes, assetLimit);
  const sockets = [...collectGltfSceneNodes(doc).values()].flatMap(({ node, matrix }) =>
    typeof node.name === "string" && /^socket[_.:-]/i.test(node.name)
      ? [{ name: node.name, position: matrix.slice(12, 15) }] : []);
  return { bytes: bytes.length, sha256: sha256Hex(bytes), triangleCount: report.triangleCount,
    materialCount: report.materialCount, textureCount: report.textureCount, bounds: report.bounds,
    sockets, draco: inspectGlbDracoCoverage(bytes), warnings: report.warnings };
}

async function stageLocalAsset(
  session: McpStudioSession, name: string, args: Record<string, unknown>, dir: string, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const workspace = createRestrictedWorkspaceOps(dir);
  const limits = { maxFileBytes: assetLimit, signal };
  if (name === "materialize_art_kit") {
    const { manifest } = await loadOfflineArtKitManifest({ signal });
    const assetIds = Array.isArray(args.assetIds) ? args.assetIds.map(String)
      : manifest.entries.filter(entry => entry.kind !== "model3d" && entry.license === "CC0-1.0").map(entry => entry.id);
    for (const entry of manifest.entries) {
      if (!assetIds.includes(entry.id) && !assetIds.includes(entry.relativePath)) continue;
      const target = "assets/art-kit/" + entry.relativePath;
      if (await workspaceFileIdentity(workspace.statFile, target) &&
          sha256Hex(await workspace.readBytes(target, limits)) !== entry.sha256) {
        throw new Error(`Art kit destination already contains a different asset: ${target}`);
      }
    }
    const { copied, targetSubdir } = await materializeArtKitFiles({ projectDir: dir, assetIds, signal });
    return { targetSubdir, copied, bytes: copied.reduce((sum, entry) => sum + entry.bytes, 0) };
  }
  const outputPath = assetPath(args.outputPath);
  const draco = args.draco !== false;
  let bytes: Buffer;
  let evidence;
  if (name === "optimize_glb_asset") {
    const inputPath = assetPath(args.inputPath);
    if (inputPath === outputPath) throw new Error("Use a new outputPath to preserve the original GLB");
    const source = await workspace.readBytes(inputPath, limits);
    const before = await inspectAsset(source, signal);
    const optimized = await optimizeGlbZeroBlender(source, {
      draco, requireDraco: draco, skipSimplify: true, textureEncoding: "preserve", signal,
    });
    bytes = Buffer.from(optimized.bytes);
    evidence = { inputPath, originalBytes: before.bytes, originalTriangles: before.triangleCount,
      optimizerVersion: BLENDER_GLB_OPTIMIZER_VERSION, optimizerWarnings: optimized.warnings };
  } else {
    const executor = session.host.getBlenderExecutor();
    if (!executor || !session.blenderWorkspace) throw new Error("Local Blender executor unavailable");
    const scriptSource = typeof args.scriptSource === "string" ? args.scriptSource : undefined;
    if (Boolean(scriptSource) === Boolean(args.recipeId)) throw new Error("Supply exactly one of scriptSource or recipeId");
    const mode = scriptSource ? "sandboxed-script" : "parametric-library";
    if (args.mode && args.mode !== mode) throw new Error("Blender mode does not match the supplied source");
    const order = BlenderAssetJobOrderSchema.parse({
      jobId: randomUUID(), slotId: "model", mode, seed: args.seed ?? 0, originMode: "strict-original",
      ...(scriptSource ? { scriptSourceSha256: sha256Hex(Buffer.from(scriptSource)) } : { recipeId: args.recipeId }),
      preserveNodes: args.preserveNodes, offlineOnly: true, wallClockLimitSec: 120, maxOutputBytes: assetLimit,
    });
    const workspaceDir = await session.blenderWorkspace();
    const receipt = await executor.runAssetJob(order, {
      workspaceDir, outputRelDir: "assets/" + order.jobId, signal, ...(scriptSource ? { scriptSource } : {}),
    });
    if (receipt.status !== "completed") {
      throw new Error([receipt.status, receipt.errorCode, receipt.errorMessage].filter(Boolean).join(" / "));
    }
    const lod = receipt.lodEntries.find(entry => entry.glbRelPath.endsWith("_lod0.glb"));
    const selected = draco ? lod?.glbRelPath : receipt.rawGlbRelPath;
    if (!selected) throw new Error("Blender did not produce the requested GLB");
    bytes = await createRestrictedWorkspaceOps(workspaceDir).readBytes(selected, limits);
    if (draco && sha256Hex(bytes) !== lod?.glbSha256Hex) throw new Error("Blender GLB hash mismatch");
    evidence = { jobKey: receipt.jobKey, blenderVersion: receipt.blenderVersion, sandboxMode: receipt.sandboxMode,
      optimizerVersion: receipt.optimizerVersion, scriptSourceSha256: order.scriptSourceSha256,
      preservedNodes: receipt.validation.preservedNodeNames, jobWarnings: receipt.warnings };
  }
  const result = await inspectAsset(bytes, signal);
  if (draco && !result.draco.fullCoverage) throw new Error("Incomplete Draco compression");
  await workspace.writeBytes(outputPath, bytes, { ...limits, expectedBaseHash: null });
  return { outputPath, ...result, ...evidence };
}

async function writeLocalAsset(
  session: McpStudioSession, snap: StudioProjectSnapshot, name: string,
  args: Record<string, unknown>, signal?: AbortSignal,
) {
  // Share the Studio asset transaction. Only the staged runtime bytes may enter
  // a verified revision. The generic binary writer is internal to StudioHost.
  const { runVerifiedAssetWriteOp } = await import("../../packages/studio-host/dist/host/asset-ops.js");
  const summary = name === "materialize_art_kit" ? "Import offline art kit assets"
    : name === "optimize_glb_asset" ? "Optimize local GLB" : "Build local Blender model";
  const host: Parameters<typeof runVerifiedAssetWriteOp>[0] = session.host["opsCtx"];
  // CLI asset commits require dual-viewport evidence even for a single visual file.
  return runVerifiedAssetWriteOp({
    ...host,
    runOrchestratedTurn: params => host.runOrchestratedTurn({ ...params, verificationTrack: "full_gate" }),
  }, {
    turnToken: randomUUID(), projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
    expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion,
  }, summary, (dir, abort) =>
    stageLocalAsset(session, name, args, dir, signal ? AbortSignal.any([signal, abort]) : abort));
}

export async function dispatchMcpStudioTool(
  session: McpStudioSession,
  name: string,
  args: Record<string, unknown>,
  signalOrOpts?: AbortSignal | DispatchMcpStudioToolOptions,
): Promise<McpToolCallResult> {
  if (isRecord(args)) {
    const call = resolveCall(name, args);
    if (call.notice) return call.notice;
    ({ name, args } = call);
  }
  const tool = PRESSMAKE_MCP_TOOLS.find(candidate => candidate.name === name);
  if (!tool || !isRecord(args) || !matchesToolSchema(args, tool.inputSchema)) {
    const error = tool ? "Invalid tool arguments" : `Unknown Press Make MCP tool: ${name}`;
    return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true };
  }
  // Direct callers may reuse edit objects and seed arrays for the next
  // request while this one waits for a snapshot. Stdio already owns its JSON.
  return dispatchValidatedTool(session, name, structuredClone(args), signalOrOpts);
}

async function dispatchValidatedTool(
  session: McpStudioSession,
  name: string,
  args: Record<string, unknown>,
  signalOrOpts?: AbortSignal | DispatchMcpStudioToolOptions,
): Promise<McpToolCallResult> {
  const dispatchOpts: DispatchMcpStudioToolOptions =
    signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
  const signal = dispatchOpts.signal;
  signal?.throwIfAborted();
  const snap = await session.getSnapshot();
  signal?.throwIfAborted();
  const scope = {
    projectId: snap.project.projectId,
    projectSessionId: snap.projectSessionId,
  };
  const reply = (ok: boolean, payload: unknown): McpToolCallResult => ({
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: !ok,
  });

  switch (name) {
    case "blender_capabilities": {
      const executor = session.host.getBlenderExecutor?.();
      if (!executor) return reply(true, { available: false, headless: false, reason: "Local Blender disabled by host" });
      const report = await executor.probeCapabilities({ verifySandbox: args.verifySandbox !== false, ...(signal ? { signal } : {}) });
      return reply(true, { ...report, headless: report.available && report.gltfExporterAvailable,
        canRunScripts: canRunBlenderJobMode(report, "sandboxed-script"), canCommit: session.hasPlaytestRunner !== false });
    }
    case "materialize_art_kit":
    case "run_blender_asset_job":
    case "optimize_glb_asset": {
      if (session.hasPlaytestRunner === false) {
        return reply(false, { errorCode: PLAYTEST_RUNNER_UNAVAILABLE_CODE, error: PLAYTEST_UNAVAILABLE_MESSAGE });
      }
      try {
        const result = await writeLocalAsset(session, snap, name, args, signal);
        if (!result.committed) return reply(false, result);
        return reply(true, { committed: true, revision: result.revision?.revision, artifactDigestHex: result.artifact?.artifactDigestHex,
          verification: result.evidence?.verificationLevel, verificationTrack: result.verificationTrack,
          needsFullShipCheck: result.needsFullShipCheck, assetResult: result.assetResult });
      } catch (error) {
        return reply(false, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    case "pressmake_project_info":
      return reply(true, {
        project: snap.project,
        workspaceDir: snap.workspaceDir,
        pointers: snap.pointers,
        revisionCount: snap.revisions.length,
        config: snap.config,
        constraints: snap.constraints,
        assetsManifest: snap.assetsManifest,
      });

    case "pressmake_list_files":
      return reply(true, await session.host.listWorkspaceFiles(scope));

    case "pressmake_read_file":
      return reply(
        true,
        await session.host.readWorkspaceFile({
          ...scope,
          relPath: String(args.path ?? ""),
        }),
      );

    case "pressmake_write_and_verify": {
      const edits = Array.isArray(args.edits) ? args.edits : [];
      const parsedEdits = edits.map((e) => {
        if (!e || typeof e !== "object" || Array.isArray(e)) {
          throw new Error("Each edit entry must be an object with path and content strings");
        }
        const rec = e as Record<string, unknown>;
        if (typeof rec.path !== "string" || typeof rec.content !== "string") {
          throw new Error("Each edit entry requires string path and content fields");
        }
        return { path: rec.path, content: rec.content };
      });
      const res = await session.host.submitManualFileEdit({
        ...scope,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        edits: parsedEdits,
        ...(typeof args.summary === "string" && args.summary.trim() ? { summary: args.summary.trim() } : {}),
      });
      return reply(Boolean(res.committed), res);
    }

    case "pressmake_playtest": {
      if (session.hasPlaytestRunner === false && !dispatchOpts.playtestRunner) {
        return reply(false, {
          ok: false,
          errorCode: PLAYTEST_RUNNER_UNAVAILABLE_CODE,
          error: PLAYTEST_UNAVAILABLE_MESSAGE,
        });
      }
      const res = await session.host.playtestCandidateWorkspace({
        candidateWorkspaceDir: snap.workspaceDir,
        ...(signal ? { signal } : {}),
        ...(dispatchOpts.playtestRunner ? { playtestOverride: dispatchOpts.playtestRunner } : {}),
        ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
        ...(typeof args.sceneId === "string" && args.sceneId.trim() ? { sceneId: args.sceneId.trim() } : {}),
      });
      return reply(res.ok && res.promotable, {
        ...res,
        screenshotDataUrls: `[${res.screenshotDataUrls.length} screenshots omitted]`,
      });
    }

    case "pressmake_simulate_game": {
      const scenario = SimulationScenarioSchema.parse(args);
      if (session.hasSimulateRunner === false && !dispatchOpts.simulateRunner) {
        return reply(false, {
          ok: false,
          errorCode: SIMULATE_RUNNER_UNAVAILABLE_CODE,
          error: SIMULATE_UNAVAILABLE_MESSAGE,
        });
      }
      const report = await session.host.simulateCandidateWorkspace({
        ...scenario,
        candidateWorkspaceDir: snap.workspaceDir,
        ...(signal ? { signal } : {}),
        ...(dispatchOpts.simulateRunner ? { simulateGameOverride: dispatchOpts.simulateRunner } : {}),
      });
      return reply(report.ok, report);
    }

    case "pressmake_revision_history":
      return reply(true, {
        previewRev: snap.pointers.previewRev,
        revisions: snap.revisions,
      });

    case "pressmake_revision_diff":
      return reply(
        true,
        await session.host.getRevisionSummary({
          ...scope,
          revision: Number(args.revision),
          ...(args.compareToRevision !== undefined ? { compareToRevision: Number(args.compareToRevision) } : {}),
        }),
      );

    case "pressmake_rollback": {
      const res = await session.host.submitRollback({
        ...scope,
        targetRevision: Number(args.targetRevision),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
      });
      return reply(Boolean(res.committed), res);
    }

    case "pressmake_check_pixel_art":
      return reply(
        true,
        await session.host.checkWorkspacePixelArt({
          ...scope,
          relPath: String(args.path ?? ""),
          ...(typeof args.expectedWidth === "number" ? { expectedWidth: args.expectedWidth } : {}),
          ...(typeof args.expectedHeight === "number" ? { expectedHeight: args.expectedHeight } : {}),
          ...(typeof args.maxColors === "number" ? { maxColors: args.maxColors } : {}),
          ...(typeof args.outlineHex === "string" ? { outlineHex: args.outlineHex } : {}),
          ...(typeof args.baselineRow === "number" ? { baselineRow: args.baselineRow } : {}),
        }),
      );

    case "pressmake_image_process": {
      const res = await session.host.processWorkspaceImage({
        ...scope,
        op: String(args.op ?? "") as "bg_remove" | "trim" | "crop" | "resize" | "grid_split" | "fix_pixel_art",
        inputPath: String(args.inputPath ?? ""),
        ...(typeof args.outputPath === "string" ? { outputPath: args.outputPath } : {}),
        ...(typeof args.outputDir === "string" ? { outputDir: args.outputDir } : {}),
        ...(typeof args.prefix === "string" ? { prefix: args.prefix } : {}),
        ...(typeof args.tolerance === "number" ? { tolerance: args.tolerance } : {}),
        ...(typeof args.keyColorHex === "string" ? { keyColorHex: args.keyColorHex } : {}),
        ...(typeof args.feather === "number" ? { feather: args.feather } : {}),
        ...(typeof args.padding === "number" ? { padding: args.padding } : {}),
        ...(typeof args.x === "number" ? { x: args.x } : {}),
        ...(typeof args.y === "number" ? { y: args.y } : {}),
        ...(typeof args.width === "number" ? { width: args.width } : {}),
        ...(typeof args.height === "number" ? { height: args.height } : {}),
        ...(args.interpolation === "nearest" || args.interpolation === "bilinear"
          ? { interpolation: args.interpolation }
          : {}),
        ...(typeof args.cols === "number" ? { cols: args.cols } : {}),
        ...(typeof args.rows === "number" ? { rows: args.rows } : {}),
        ...(typeof args.skipEmpty === "boolean" ? { skipEmpty: args.skipEmpty } : {}),
        ...(typeof args.targetWidth === "number" ? { targetWidth: args.targetWidth } : {}),
        ...(typeof args.targetHeight === "number" ? { targetHeight: args.targetHeight } : {}),
        ...(typeof args.mergeDistance === "number" ? { mergeDistance: args.mergeDistance } : {}),
        ...(typeof args.preserveScale === "boolean" ? { preserveScale: args.preserveScale } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
      });
      return reply(Boolean(res.committed), res);
    }

    case "pressmake_generate_sfx": {
      const res = await session.host.synthesizeProceduralAudio({
        ...scope,
        preset: String(args.preset ?? "") as AudioPresetId,
        outputPath: String(args.outputPath ?? ""),
        adoptIntoProject: true,
        ...(typeof args.durationSec === "number" ? { durationSec: args.durationSec } : {}),
        ...(typeof args.frequencyHz === "number" ? { frequencyHz: args.frequencyHz } : {}),
        ...(typeof args.volume === "number" ? { volume: args.volume } : {}),
        ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
      });
      const { wavDataUrl: _omit, ...summary } = res;
      return reply(Boolean(res.committed), summary);
    }

    case "pressmake_export_zip": {
      const rev = args.revision !== undefined ? Number(args.revision) : snap.pointers.previewRev;
      if (!rev) throw new Error("No committed revision available to export");
      const outZipPath = await resolveContainedMcpExportPath(
        session.workspaceDir,
        String(args.outPath ?? ""),
        ".zip",
      );
      return reply(true, await session.host.exportRevisionZip(
        { ...scope, revision: rev, outZipPath },
        path.join(session.workspaceDir, MCP_EXPORT_DIR),
      ));
    }

    case "pressmake_export_html": {
      const rev = args.revision !== undefined ? Number(args.revision) : snap.pointers.previewRev;
      if (!rev) throw new Error("No committed revision available to export");
      const outHtmlPath = await resolveContainedMcpExportPath(
        session.workspaceDir,
        String(args.outPath ?? ""),
        ".html",
      );
      return reply(true, await session.host.exportSingleFileHtml(
        {
          ...scope,
          revision: rev,
          outHtmlPath,
          ...(args.playableAdMode === "standard" || args.playableAdMode === "mraid"
            ? { playableAdMode: args.playableAdMode as PlayableAdMode }
            : {}),
          ...(typeof args.ctaUrl === "string" ? { ctaUrl: args.ctaUrl } : {}),
        },
        path.join(session.workspaceDir, MCP_EXPORT_DIR),
      ));
    }

    case "pressmake_list_skills": {
      const res = await session.host.listProjectSkills(scope);
      const tools = (await availableTools(session, dispatchOpts)).map(tool => tool.name);
      return reply(true, {
        count: res.skills.length,
        host: "cli", availableTools: tools,
        desktopOnly: ["Voxa3D", "ElevenLabs"].map(service => ({ service, requiresDesktopHost: true })),
        skills: res.skills.map(({ content: _omitContent, body: _omitBody, bodyPreview, ...meta }) => {
          const mentioned = bodyPreview?.match(/\bpressmake_[a-z0-9_]+\b/g) ?? [];
          return mentioned.some(tool => !tools.includes(tool)) ? meta : { ...meta, bodyPreview };
        }),
      });
    }

    case "pressmake_generate_3d_prop": {
      const res = await session.host.generateProcedural3DProp({
        ...scope,
        preset: String(args.preset ?? "") as Prop3DPresetId,
        outputPath: String(args.outputPath ?? ""),
        adoptIntoProject: true,
        ...(typeof args.primaryHex === "string" ? { primaryHex: args.primaryHex } : {}),
        ...(typeof args.accentHex === "string" ? { accentHex: args.accentHex } : {}),
        ...(typeof args.scale === "number" ? { scale: args.scale } : {}),
        ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
        ...(typeof args.slotId === "string" ? { slotId: args.slotId } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
      });
      const { glbDataUrl: _omit, ...summary } = res;
      return reply(Boolean(res.committed), summary);
    }

    default:
      return reply(false, { error: `Unknown Press Make MCP tool: ${name}` });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesToolSchema(value: unknown, schema: McpInputSchema): boolean {
  switch (schema.type) {
    case "object":
      return isRecord(value) &&
        (schema.required ?? []).every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, field]) =>
          Object.hasOwn(schema.properties, key) && matchesToolSchema(field, schema.properties[key]!));
    case "array":
      return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems &&
        value.every((entry) => matchesToolSchema(entry, schema.items));
    case "string":
      return typeof value === "string" &&
        (schema.minLength === undefined || value.length >= schema.minLength) &&
        (schema.maxLength === undefined || value.length <= schema.maxLength) &&
        (schema.pattern === undefined || new RegExp(schema.pattern).test(value)) &&
        (schema.enum === undefined || schema.enum.includes(value));
    case "integer":
    case "number":
      return typeof value === "number" && Number.isFinite(value) &&
        (schema.type !== "integer" || Number.isSafeInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum);
    case "boolean":
      return typeof value === "boolean";
  }
}

type RpcId = string | number | null;

function isRpcId(value: unknown): value is RpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

const MAX_LINE_BYTES = 32 * 1024 * 1024;
// The application retains a single input chunk and an unfinished line. It never
// builds a queue of parsed requests or responses while a tool is in flight.
const MAX_CHUNK_BYTES = MAX_LINE_BYTES + 64 * 1024;

export function servePressMakeMcpStdio(params: {
  session: McpStudioSession;
  input?: Readable;
  output?: Writable;
  serverVersion?: string;
  playtestRunner?: PlaytestExecutor;
  simulateRunner?: McpSimulateRunner;
}): { done: Promise<void>; close: () => Promise<void> } {
  const input = params.input ?? process.stdin;
  const output = params.output ?? process.stdout;
  const version = params.serverVersion ?? "0.1.0";
  const decoder = new StringDecoder("utf8");
  const stop = new AbortController();
  let line = "";
  let lineBytes = 0;
  let discardingLine = false;
  let processing: Promise<void> = Promise.resolve();
  let finishing: Promise<void> | undefined;
  let closingSession: Promise<void> | undefined;
  const closeSession = () => closingSession ??= Promise.resolve()
    .then(() => params.session.close())
    .catch(() => {});
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const send = async (response: Record<string, unknown>): Promise<void> => {
    if (stop.signal.aborted) return;
    const encoded = `${JSON.stringify({ jsonrpc: "2.0", ...response })}\n`;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => resolve();
      stop.signal.addEventListener("abort", onAbort, { once: true });
      output.write(encoded, (err) => {
        stop.signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      });
    });
  };
  const error = (id: RpcId, code: number, message: string) => send({ id, error: { code, message } });

  async function handleLine(text: string): Promise<void> {
    if (!text.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return error(null, -32700, "Parse error");
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
        !message.method || (Object.hasOwn(message, "id") && !isRpcId(message.id))) {
      return error(null, -32600, "Invalid Request");
    }
    const { id, method } = message;
    if (!isRpcId(id)) return; // A valid notification has no response.
    const rawParams = Object.hasOwn(message, "params") ? message.params : {};
    if (!isRecord(rawParams)) return error(id, -32602, "Invalid params");

    switch (method) {
      case "initialize": {
        const reqVer = rawParams.protocolVersion;
        const protocolVersion = typeof reqVer === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(reqVer)
          ? reqVer : DEFAULT_PROTOCOL_VERSION;
        return send({ id, result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "pressmake-studio", version },
          instructions: PRESSMAKE_MCP_INSTRUCTIONS,
        } });
      }
      case "ping":
        return send({ id, result: {} });
      case "tools/list":
        return send({ id, result: { tools: await availableTools(params.session, params) } });
      case "tools/call": {
        const input = Object.hasOwn(rawParams, "arguments") ? rawParams.arguments : {};
        if (typeof rawParams.name !== "string" || !isRecord(input)) return error(id, -32602, "Invalid params");
        const { name, args, notice } = resolveCall(rawParams.name, input);
        if (notice) return send({ id, result: notice });
        const tool = PRESSMAKE_MCP_TOOLS.find(tool => tool.name === name);
        if (!tool || !matchesToolSchema(args, tool.inputSchema)) {
          return error(id, -32602, "Invalid params: unknown tool or invalid tool arguments");
        }
        let result: McpToolCallResult;
        try {
          result = await dispatchValidatedTool(params.session, tool.name, args, {
            signal: stop.signal,
            ...(params.playtestRunner ? { playtestRunner: params.playtestRunner } : {}),
            ...(params.simulateRunner ? { simulateRunner: params.simulateRunner } : {}),
          });
        } catch (err) {
          if (err instanceof Error && err.name === "ZodError") {
            return error(id, -32602, "Invalid tool arguments");
          }
          result = {
            content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          };
        }
        return send({ id, result });
      }
      default:
        return error(id, -32601, `Method not found: ${method}`);
    }
  }

  async function processChunk(chunk: Buffer): Promise<void> {
    if (chunk.byteLength > MAX_CHUNK_BYTES) {
      await error(null, -32600, "Request exceeds 32 MiB stdio buffer limit");
      void finish(false);
      return;
    }
    let offset = 0;
    while (offset < chunk.length && !stop.signal.aborted) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (!discardingLine) {
        lineBytes += end - offset;
        if (lineBytes > MAX_LINE_BYTES) {
          line = "";
          decoder.end();
          discardingLine = true;
          await error(null, -32600, "Request exceeds 32 MiB stdio buffer limit");
        } else {
          line += decoder.write(chunk.subarray(offset, end));
        }
      }
      if (newline < 0) break;
      const complete = line + decoder.end();
      line = "";
      lineBytes = 0;
      discardingLine = false;
      await handleLine(complete);
      offset = end + 1;
    }
  }

  function onData(chunk: Buffer | string): void {
    input.pause();
    processing = Promise.resolve().then(() => processChunk(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    void processing.then(
      () => { if (!finishing) input.resume(); },
      () => { void finish(false); },
    );
  }

  const onEnd = () => { void finish(true); };
  const onStop = () => { void finish(false); };
  const usingProcessOutput = params.output === undefined;
  const usingProcessInput = params.input === undefined;

  function finish(drain: boolean): Promise<void> {
    if (!drain && !stop.signal.aborted) {
      stop.abort();
      void closeSession();
      if (usingProcessOutput && output.writableNeedDrain) output.destroy();
    }
    if (finishing) return finishing;
    input.pause();
    input.removeListener("data", onData);
    input.removeListener("end", onEnd);
    input.removeListener("close", onEnd);
    (input as Readable & { unref?: () => void }).unref?.();
    finishing = (async () => {
      try {
        await processing;
        if (!stop.signal.aborted && !discardingLine) await handleLine(line + decoder.end());
      } catch {
        // A disconnected client cannot receive a response.
      } finally {
        line = "";
        await closeSession();
        input.removeListener("error", onStop);
        output.removeListener("error", onStop);
        if (usingProcessInput) {
          process.removeListener("SIGINT", onStop);
          process.removeListener("SIGTERM", onStop);
        }
        resolveDone();
      }
    })();
    return finishing;
  }

  if (usingProcessInput) {
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);
  }
  output.on("error", onStop);
  input.on("end", onEnd);
  input.on("close", onEnd);
  input.on("error", onStop);
  input.on("data", onData);
  if (input.readableEnded || input.destroyed) onEnd();

  return { done, close: () => finish(false) };
}
