import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { mkdtemp, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { z } from "zod";
import {
  AssetsManifestSchema,
  BROWSER_PROJECT_PATH as descriptorPath,
  BrowserProjectSchema,
  ReviewedDependencyCatalog,
  digestReviewedModule,
  type ReviewedModule,
  LOCAL_PLAYABLE_PILOTS,
  LOCAL_PLAYABLE_PILOT_SKELETON_IDS,
  MOBILE_ANTI_ZOOM_GUARD_JS,
  PersistedEditableDocumentSchema,
  STUDIO_ENGINE_CATALOG,
  DesignConstraintsSchema,
  GameConfigSchema,
  formatCreatorJsonFileSchemaHint,
  hardenGameHtmlForMobilePlay,
  isLocalPlayablePilotSkeleton,
  isOfflineArtSourcePath,
  assertSafeRelativePosixPath,
  canonicalJson,
  type BuiltArtifact,
  type EngineAdapter,
  type EngineCompileResult,
  type EngineEnvironmentStatus,
  type PlaytestProfile,
  type ProjectMeta,
  type RunLimits,
  type ValidationIssue,
  type ValidationReport,
} from "@pressmake/protocol";
import {
  PlayDeclarationsSchema,
  PlayDigestSchema,
  PlayIdSchema,
  PlayReleaseIdSchema,
  VOXA_PLAY_VERSION,
  type PlayDeclarations,
} from "@pressmake/protocol/play";
import {
  isOfflineBlendMaster,
  normalizeAndHashManifest,
  computeTrackedSourceDigest,
  listTrackedSourceFiles,
  sha256FileStreaming,
  sha256Hex,
  captureBuildSourceSinglePass,
  captureBuildSource,
  upgradeTemplateAssetConsumers,
  verifyTemplateRasterSlotConsumer,
  renderedTemplateConsumerEditions,
  installedSlotConsumerContracts,
  assertNoPortablePathCollisions,
  listCapturedBuildOutputs,
  runBoundedParallel,
  writeFileExclusiveTracked,
  readVerifiedBuildSource,
  type BuildSourceEntry,
} from "@pressmake/protocol/node";
import {
  CANDIDATE_TYPECHECK_RULE_VERSION,
  CANDIDATE_TYPESCRIPT_VERSION,
  candidateModulePaths,
  CandidateTypecheckError,
  getTypecheckToolchainFingerprint,
  typecheckThreeCandidate,
  resolveTypecheckToolchain,
} from "./candidate-typecheck.js";

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_ROOT =
  RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
    ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
    : RAW_PKG_ROOT;
const DEFAULT_TEMPLATES_DIR = path.join(PKG_ROOT, "templates");
const DEFAULT_SKILLS_DIR = path.join(PKG_ROOT, "skills");
const DEFAULT_ENGINE_NODE_MODULES = path.join(PKG_ROOT, "node_modules");

export interface Three3DEngineOptions {
  templatesDir?: string;
  skillsDir?: string;
  nodeModulesDir?: string;
  /** Trusted offline grants for this adapter instance. Never read from project files. */
  approvedDependencies?: readonly ReviewedModule[];
  dependencyRevocation?: AbortSignal;
}

export type PlayManifestStage = "first_paint" | "first_interactive" | "next_segment" | "high_detail";
export type PlayTransferTier = "fast" | "enhanced" | "heavy";

export const PLAY_TRANSFER_BUDGET_BYTES = Object.freeze({
  entryTargetBytes: 400 * 1024,
  fastTierMaxBytes: 768 * 1024,
  enhancedTierMaxBytes: 1536 * 1024,
  maxSingleFileBytes: 15 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxFilesPerRelease: 512,
} as const);

export interface PlayManifestFileEntry {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly mime: string;
  readonly estimatedTransferBytes: number;
  readonly stage: PlayManifestStage;
  readonly alternatives?: readonly string[];
}

export interface PlaySharedRuntimeConfig {
  readonly version: string;
  readonly digest: string;
  readonly dependencyLock: string;
  readonly singleton: boolean;
  readonly fallback: string;
}

export interface PlayManifestSplashConfig {
  readonly poster: {
    readonly digest: string;
    readonly extension: "jpg" | "webp" | "png";
  };
  readonly recordingDigest?: string;
  readonly aspectRatio: number;
  readonly focalPoint: {
    readonly x: number;
    readonly y: number;
  };
  readonly scene: string;
  readonly startCondition: "title" | "verified_instant";
  readonly firstInteractiveBytes: number;
}

export interface PlayManifestRemixConfig {
  readonly allowed: boolean;
  readonly editableSnapshot: boolean;
  readonly sourceReleaseId?: string;
  readonly attribution?: string;
}

export interface PlayManifestOutput extends PlayDeclarations {
  readonly schemaVersion: 1;
  readonly releaseId: string;
  readonly projectId: string | null;
  readonly artifactDigest: string;
  readonly entry: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly runtimeVersion: string;
  readonly contractVersion: typeof VOXA_PLAY_VERSION;
  readonly splash: PlayManifestSplashConfig;
  readonly files: readonly PlayManifestFileEntry[];
  readonly sharedRuntime?: PlaySharedRuntimeConfig;
  readonly remix: PlayManifestRemixConfig;
}

export interface PlayFileCompressionMetric {
  readonly path: string;
  readonly rawBytes: number;
  readonly brotliBytes: number;
  readonly gzipBytes: number;
  readonly estimatedTransferBytes: number;
  readonly compressible: boolean;
}

export interface PlayTransferBudgetReport {
  readonly tier: PlayTransferTier;
  readonly entryTransferBytes: number;
  readonly firstPaintTransferBytes: number;
  readonly firstInteractiveTransferBytes: number;
  readonly nextSegmentTransferBytes: number;
  readonly highDetailTransferBytes: number;
  readonly totalRawBytes: number;
  readonly totalEstimatedTransferBytes: number;
  readonly exceedsInstantPlayBudget: boolean;
  readonly exceedsEntryTarget: boolean;
  readonly warnings: readonly string[];
  readonly thresholds: {
    readonly entryTargetBytes: number;
    readonly fastTierMaxBytes: number;
    readonly enhancedTierMaxBytes: number;
  };
}

export interface PlayManifestBuildOptions {
  readonly releaseId?: string;
  readonly buildId?: string;
  readonly projectId?: string | null;
  readonly scene?: string;
  readonly startCondition?: "title" | "verified_instant";
  readonly poster?: { readonly digest: string; readonly extension: "jpg" | "webp" | "png" };
  readonly recordingDigest?: string;
  readonly aspectRatio?: number;
  readonly focalPoint?: { readonly x: number; readonly y: number };
  readonly declarations?: Partial<PlayDeclarations>;
  readonly stageOverrides?: Readonly<Record<string, PlayManifestStage>>;
  readonly fileAlternatives?: Readonly<Record<string, readonly string[]>>;
  readonly sharedRuntime?: PlaySharedRuntimeConfig;
  readonly remix?: Partial<PlayManifestRemixConfig>;
  readonly brotliQuality?: number;
  readonly designConstraintsPath?: string;
}

export interface PlayManifestPackage {
  readonly manifest: PlayManifestOutput;
  readonly manifestDigest: string;
  readonly buildId?: string;
  readonly budget: PlayTransferBudgetReport;
  readonly fileMetrics: readonly PlayFileCompressionMetric[];
}

export interface Three3DPreviewBuildOptions {
  readonly minify?: boolean;
}

export interface Three3DPreviewBuildArtifact {
  readonly kind: "preview";
  readonly official: false;
  readonly semanticCheck: "pending";
  readonly minified: boolean;
  readonly artifact: BuiltArtifact;
  readonly compilerVersion: string;
  readonly runtimePackVersion: string;
}

export interface Three3DCompileWithPlayManifestResult extends EngineCompileResult {
  readonly playManifestPackage?: PlayManifestPackage;
}

export interface TypeScriptStringLiteralLocation {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly quote: "\"" | "'" | "`";
  readonly isImportMetaUrlArg: boolean;
  readonly isModuleSpecifier: boolean;
}

export type TypeScriptDynamicStringPart =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "dynamic" };

export interface TypeScriptDynamicStringLocation {
  readonly start: number;
  readonly end: number;
  readonly snippet: string;
  readonly parts: readonly TypeScriptDynamicStringPart[];
}

export interface TypeScriptAssetLiteralScanResult {
  readonly literals: readonly TypeScriptStringLiteralLocation[];
  readonly dynamicExpressions: readonly TypeScriptDynamicStringLocation[];
}

function resolveScriptKindForPath(
  ts: typeof import("typescript"),
  filePath: string,
): import("typescript").ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isImportMetaUrlExpression(
  ts: typeof import("typescript"),
  expr: import("typescript").Expression | undefined,
): boolean {
  if (!expr || !ts.isPropertyAccessExpression(expr) || expr.name.text !== "url") return false;
  return ts.isMetaProperty(expr.expression) && expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    expr.expression.name.text === "meta";
}

function isModuleSpecifierNode(
  ts: typeof import("typescript"),
  node: import("typescript").StringLiteralLike,
): boolean {
  const parent = node.parent;
  if (!parent) return false;
  return (
    ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) ||
    (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node) ||
    (ts.isLiteralTypeNode(parent) && Boolean(parent.parent) && ts.isImportTypeNode(parent.parent)) ||
    ts.isExternalModuleReference(parent)
  );
}

function flattenTsPlusExpression(
  ts: typeof import("typescript"),
  node: import("typescript").Expression,
  out: TypeScriptDynamicStringPart[],
): void {
  if (ts.isParenthesizedExpression(node)) {
    flattenTsPlusExpression(ts, node.expression, out);
    return;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    flattenTsPlusExpression(ts, node.left, out);
    flattenTsPlusExpression(ts, node.right, out);
    return;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push({ kind: "literal", value: node.text });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text) out.push({ kind: "literal", value: node.head.text });
    for (const span of node.templateSpans) {
      out.push({ kind: "dynamic" });
      if (span.literal.text) out.push({ kind: "literal", value: span.literal.text });
    }
    return;
  }
  out.push({ kind: "dynamic" });
}

function pushMergedDynamicParts(parts: readonly TypeScriptDynamicStringPart[]): TypeScriptDynamicStringPart[] {
  const merged: TypeScriptDynamicStringPart[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    if (part.kind === "literal" && prev?.kind === "literal") {
      merged[merged.length - 1] = { kind: "literal", value: prev.value + part.value };
    } else if (part.kind === "dynamic" && prev?.kind === "dynamic") {
      continue;
    } else if (part.kind === "literal" && part.value === "") {
      continue;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

/**
 * Pure AST literal & dynamic-concatenation locator for TS/TSX source files.
 * Loads the validated TypeScript compiler lazily via `resolveTypecheckToolchain`
 * (never statically importing `"typescript"`, never reading project `node_modules`,
 * and never executing user code).
 */
export async function locateTypeScriptAssetLiterals(
  source: string,
  filePath: string,
  options?: Three3DEngineOptions,
): Promise<TypeScriptAssetLiteralScanResult> {
  const engineNodeModules = path.resolve(options?.nodeModulesDir ?? DEFAULT_ENGINE_NODE_MODULES);
  const threeRoot = path.join(engineNodeModules, "three");
  const canonicalThree = await realpath(threeRoot);
  const canonicalSdkRoot = await realpath(path.join(engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
  const canonicalRuntimeRoot = await realpath(path.join(engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);
  const { tsModule: ts } = await resolveTypecheckToolchain({
    engineNodeModules,
    defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
    canonicalThreeRoot: canonicalThree,
    canonicalRuntimeRoot,
    canonicalSdkRoot,
    allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
    allowedSdkImports: GAME_SDK_IMPORTS,
  });

  const scriptKind = resolveScriptKindForPath(ts, filePath);
  const tree = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const diagnostics = (tree as unknown as {
    parseDiagnostics?: readonly { messageText: string | { messageText: string } }[];
  }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    const first = diagnostics[0]!.messageText;
    const msg = typeof first === "string" ? first : first.messageText;
    throw new Error(`Failed to parse TypeScript file "${filePath}" for asset reference rewriting: ${msg}`);
  }

  const literals: TypeScriptStringLiteralLocation[] = [];
  const dynamicExpressions: TypeScriptDynamicStringLocation[] = [];

  function recordDynamic(node: import("typescript").Node, rawParts: readonly TypeScriptDynamicStringPart[]): void {
    const parts = pushMergedDynamicParts(rawParts);
    if (!parts.some((p) => p.kind === "literal")) return;
    const start = node.getStart(tree);
    const end = node.end;
    dynamicExpressions.push({
      start,
      end,
      snippet: source.slice(start, Math.min(end, start + 160)),
      parts,
    });
  }

  function visit(node: import("typescript").Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const start = node.getStart(tree);
      const end = node.end;
      const firstChar = source[start];
      const quote: "\"" | "'" | "`" = firstChar === "'" ? "'" : firstChar === "`" ? "`" : "\"";
      const parent = node.parent;
      // Property keys and type annotations are identifiers, not runtime URLs.
      if (ts.isLiteralTypeNode(parent) || ts.isElementAccessExpression(parent) || ts.isComputedPropertyName(parent) ||
          (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) ||
            ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node) return;
      const isImportMetaUrlArg = Boolean(
        parent &&
        ts.isNewExpression(parent) &&
        ts.isIdentifier(parent.expression) &&
        parent.expression.text === "URL" &&
        parent.arguments?.[0] === node &&
        isImportMetaUrlExpression(ts, parent.arguments[1]),
      );
      literals.push({
        start,
        end,
        value: node.text,
        quote,
        isImportMetaUrlArg,
        isModuleSpecifier: isModuleSpecifierNode(ts, node),
      });
      return;
    }

    if (ts.isTemplateExpression(node)) {
      const parts: TypeScriptDynamicStringPart[] = [];
      if (node.head.text) parts.push({ kind: "literal", value: node.head.text });
      for (const span of node.templateSpans) {
        parts.push({ kind: "dynamic" });
        if (span.literal.text) parts.push({ kind: "literal", value: span.literal.text });
      }
      recordDynamic(node, parts);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const parent = node.parent;
      const insideParentPlus = Boolean(
        parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken,
      );
      if (!insideParentPlus) {
        const parts: TypeScriptDynamicStringPart[] = [];
        flattenTsPlusExpression(ts, node, parts);
        recordDynamic(node, parts);
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      if (method === "concat" && (ts.isStringLiteral(receiver) || ts.isNoSubstitutionTemplateLiteral(receiver))) {
        const parts: TypeScriptDynamicStringPart[] = [{ kind: "literal", value: receiver.text }];
        for (const arg of node.arguments) {
          if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
            parts.push({ kind: "literal", value: arg.text });
          } else {
            parts.push({ kind: "dynamic" });
          }
        }
        recordDynamic(node, parts);
      } else if (method === "join" && ts.isArrayLiteralExpression(receiver)) {
        const sepArg = node.arguments[0];
        const sep =
          sepArg === undefined
            ? ","
            : ts.isStringLiteral(sepArg) || ts.isNoSubstitutionTemplateLiteral(sepArg)
              ? sepArg.text
              : null;
        if (sep !== null) {
          const parts: TypeScriptDynamicStringPart[] = [];
          receiver.elements.forEach((el, idx) => {
            if (idx > 0 && sep) parts.push({ kind: "literal", value: sep });
            if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
              parts.push({ kind: "literal", value: el.text });
            } else {
              parts.push({ kind: "dynamic" });
            }
          });
          recordDynamic(node, parts);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(tree);
  return { literals, dynamicExpressions };
}

const ALLOWED_SKELETONS = new Set<string>([
  "blank",
  "reedlight-post",
  "alpine-drift",
  "toy-warehouse-night-race",
  "unbound-nightline",
  "runespire-vale",
  "brasswind-skyport",
  "atelier-chronometer",
  "breakwater-ops",
  ...LOCAL_PLAYABLE_PILOT_SKELETON_IDS,
]);

const fingerprintFileCache = new Map<string, { sig: string; sha256Hex: string }>();
const fingerprintImmutableTreeCache = new Map<string, { sig: string; promise: Promise<string> }>();

async function statSignature(targetPath: string): Promise<string> {
  const st = await stat(targetPath);
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

async function cachedFileSha256(filePath: string): Promise<string> {
  const sig = await statSignature(filePath);
  const hit = fingerprintFileCache.get(filePath);
  if (hit && hit.sig === sig) return hit.sha256Hex;
  const { sha256Hex: digest } = await sha256FileStreaming(filePath);
  fingerprintFileCache.set(filePath, { sig, sha256Hex: digest });
  return digest;
}

async function cachedImmutableTreeSha256(rootDir: string, markerPaths: readonly string[]): Promise<string> {
  const sig = (await Promise.all(markerPaths.map((p) => statSignature(p)))).join("|");
  const hit = fingerprintImmutableTreeCache.get(rootDir);
  if (hit && hit.sig === sig) return hit.promise;
  const promise = computeTrackedSourceDigest(rootDir).catch((err) => {
    if (fingerprintImmutableTreeCache.get(rootDir)?.promise === promise) {
      fingerprintImmutableTreeCache.delete(rootDir);
    }
    throw err;
  });
  fingerprintImmutableTreeCache.set(rootDir, { sig, promise });
  return promise;
}

async function cachedWorkspaceTreeSha256(rootDir: string): Promise<string> {
  const files = await listTrackedSourceFiles(rootDir);
  const entries = new Array<string>(files.length);
  await runBoundedParallel(
    files.map((rel, idx) => ({ rel, idx })),
    16,
    async ({ rel, idx }) => {
      entries[idx] = `${rel}:${await cachedFileSha256(path.join(rootDir, rel))}`;
    },
  );
  return sha256Hex(JSON.stringify(entries));
}
const DEFAULT_SCENE_BY_SKELETON: Record<string, string> = {
  blank: "main",
  "reedlight-post": "main",
  "alpine-drift": "alpine-ridge",
  "toy-warehouse-night-race": "main",
  "unbound-nightline": "nightline",
  "runespire-vale": "runespire-vale",
  "brasswind-skyport": "main",
  "atelier-chronometer": "main",
  "breakwater-ops": "main",
  ...Object.fromEntries(
    LOCAL_PLAYABLE_PILOT_SKELETON_IDS.map((skeletonId) => [
      skeletonId,
      LOCAL_PLAYABLE_PILOTS[skeletonId].defaultSceneId,
    ]),
  ),
};
const GAME_SDK_PACKAGE = "@pressmake/game-sdk";
const GAME_SDK_IMPORTS = new Set([
  GAME_SDK_PACKAGE,
  `${GAME_SDK_PACKAGE}/multiplayer`,
  `${GAME_SDK_PACKAGE}/testing`,
  `${GAME_SDK_PACKAGE}/ui-surface`,
  `${GAME_SDK_PACKAGE}/voxa-play`,
]);
const THREE_RUNTIME_PACKAGE = "@pressmake/three-runtime";
const THREE_RUNTIME_IMPORTS = new Set([
  THREE_RUNTIME_PACKAGE,
  `${THREE_RUNTIME_PACKAGE}/contact-bus`,
  `${THREE_RUNTIME_PACKAGE}/physics`,
  `${THREE_RUNTIME_PACKAGE}/atmosphere`,
  `${THREE_RUNTIME_PACKAGE}/rig`,
  `${THREE_RUNTIME_PACKAGE}/camera`,
  `${THREE_RUNTIME_PACKAGE}/vfx-audio`,
  `${THREE_RUNTIME_PACKAGE}/telemetry`,
  `${THREE_RUNTIME_PACKAGE}/ocean-physics`,
  `${THREE_RUNTIME_PACKAGE}/ocean-surface`,
  `${THREE_RUNTIME_PACKAGE}/actor-loader`,
  `${THREE_RUNTIME_PACKAGE}/scene-dressing`,
  `${THREE_RUNTIME_PACKAGE}/arcade-car-physics`,
  `${THREE_RUNTIME_PACKAGE}/street-track`,
  `${THREE_RUNTIME_PACKAGE}/render-pipeline`,
  `${THREE_RUNTIME_PACKAGE}/combat-juice`,
  `${THREE_RUNTIME_PACKAGE}/audio-bridge`,
  `${THREE_RUNTIME_PACKAGE}/skill-indicators`,
  `${THREE_RUNTIME_PACKAGE}/world-hud-overlay`,
  `${THREE_RUNTIME_PACKAGE}/studio-ibl`,
  `${THREE_RUNTIME_PACKAGE}/cel-material`,
  `${THREE_RUNTIME_PACKAGE}/planar-wet-road`,
  `${THREE_RUNTIME_PACKAGE}/stylized-vfx`,
  `${THREE_RUNTIME_PACKAGE}/vfx-presets`,
  `${THREE_RUNTIME_PACKAGE}/scene-probe`,
  `${THREE_RUNTIME_PACKAGE}/environment-lighting`,
  `${THREE_RUNTIME_PACKAGE}/world-presentation`,
  `${THREE_RUNTIME_PACKAGE}/terrain-surface`,
  `${THREE_RUNTIME_PACKAGE}/path-surface`,
  `${THREE_RUNTIME_PACKAGE}/facade-material`,
  `${THREE_RUNTIME_PACKAGE}/hero-presentation`,
  `${THREE_RUNTIME_PACKAGE}/kart-fleet-art`,
  `${THREE_RUNTIME_PACKAGE}/kart-drift-physics`,
  `${THREE_RUNTIME_PACKAGE}/pixel-diorama`,
  `${THREE_RUNTIME_PACKAGE}/mirror-water`,
  `${THREE_RUNTIME_PACKAGE}/reactive-water`,
  `${THREE_RUNTIME_PACKAGE}/look-spec-adapter`,
  `${THREE_RUNTIME_PACKAGE}/live-art-recipe`,
  `${THREE_RUNTIME_PACKAGE}/original-game`,
  `${THREE_RUNTIME_PACKAGE}/runtime-session`,
  `${THREE_RUNTIME_PACKAGE}/editable-props`,
  `${THREE_RUNTIME_PACKAGE}/craft`,
  `${THREE_RUNTIME_PACKAGE}/capabilities`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/action-driving`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/tactile-object-studio`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/rule-puzzle-mechanics`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/world-dressing`,
  `${THREE_RUNTIME_PACKAGE}/procedural-sculpt`,
  `${THREE_RUNTIME_PACKAGE}/procedural-foliage`,
]);
const RESERVED_STATIC_ASSET_NAMES_LOWER = new Set(["main.js", "style.css"]);
const NON_RUNTIME_STATIC_ASSET_DOC_EXTENSIONS = new Set([".md", ".markdown"]);

function isNonRuntimeStaticAssetDoc(relativePath: string): boolean {
  const ext = path.posix.extname(relativePath).toLowerCase();
  return NON_RUNTIME_STATIC_ASSET_DOC_EXTENSIONS.has(ext);
}
const DRACO_ASSET_RE = /[\\/]draco[\\/]gltf[\\/](?:draco_wasm_wrapper\.js|draco_decoder\.wasm)$/;
const BUILD_IO_CONCURRENCY = 8;
export type { ReviewedModule } from "@pressmake/protocol";

export function reviewedModuleDigest(input: ReviewedModule): string {
  return digestReviewedModule(input, sha256Hex);
}

const shader = /\.(?:glsl|wgsl|vert|frag)$/i;

async function readProject(root: string, files?: ReadonlyMap<string, BuildSourceEntry>) {
  const captured = files?.get(descriptorPath);
  const legacy = { entry: "src/main.ts", style: "src/style.css", workers: {}, dependencies: {}, dependencyRequests: {}, native: false };
  if (files && !captured) return legacy;
  let bytes: Buffer;
  if (captured) {
    if (captured.bytes > 65536) throw new Error("Oversized project description");
    bytes = await readVerifiedBuildSource(captured);
  } else {
    const file = path.join(root, descriptorPath);
    const st = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!st) return legacy;
    if (!st.isFile() || st.size > 65536) throw new Error("Invalid project description");
    bytes = await readFile(file, { flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW });
  }
  const parsed = BrowserProjectSchema.parse(JSON.parse(bytes.toString("utf8")));
  return { ...parsed, native: true };
}

type WebProject = Awaited<ReturnType<typeof readProject>>;
function projectEntries(project: WebProject, root: string) {
  return Object.fromEntries([["main", path.join(root, project.entry)],
    ...Object.entries(project.workers).map(([name, file]) => ["worker-" + name, path.join(root, file)])]);
}

function lockedResolver(modules: ReadonlyMap<string, ReviewedModule>, catalog: ReviewedDependencyCatalog): esbuild.Plugin {
  return {
    name: "reviewed-browser-modules",
    setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        if (args.namespace === "reviewed" && !Object.hasOwn(modules.get(args.importer)!.imports, args.path)) {
          throw new Error("Undeclared reviewed module import " + args.path);
        }
        if ((args.namespace === "pressmake-immutable-src" || args.namespace === "reviewed") && modules.has(args.path)) {
          return { path: args.path, namespace: "reviewed" };
        }
        if (args.namespace === "pressmake-immutable-src") {
          const hint = catalog.importHint(args.path);
          if (hint) throw new Error(`Disallowed package import "${args.path}".${hint}`);
        }
      });
      build.onLoad({ filter: /.*/, namespace: "reviewed" }, args => ({
        contents: modules.get(args.path)!.source, loader: "ts",
      }));
    },
  };
}

// The sealed semantic checker has a legacy root. Give it a private entry importing
// every real entry, and the exact locked modules used by the browser linker.
async function checkProject(project: WebProject, modules: ReadonlyMap<string, ReviewedModule>,
  options: Parameters<typeof typecheckThreeCandidate>[0]) {
  if (!project.native && ![...options.immutableSourceFiles!.keys()].some(file => shader.test(file))) {
    return typecheckThreeCandidate(options);
  }
  for (const entry of [project.entry, ...Object.values(project.workers)]) {
    if (entry.endsWith(".js") && options.immutableSourceFiles!.has(entry.slice(0, -3) + ".ts")) {
      throw new Error("Ambiguous typed entry " + entry);
    }
  }
  const { tsModule: ts } = await resolveTypecheckToolchain(options);
  const temp = await mkdtemp(path.join(tmpdir(), "voxa-types-"));
  const files = new Map<string, BuildSourceEntry>();
  const put = async (key: string, source: string) => {
    const filePath = path.join(temp, String(files.size));
    await writeFile(filePath, source, { flag: "wx", mode: 0o600 });
    files.set(key, { filePath, bytes: Buffer.byteLength(source), sha256Hex: sha256Hex(source) });
  };
  try {
    const targets = new Map([...modules].map(([name], i) => [name, "locked/" + i + ".ts"]));
    const rewrite = (key: string, source: string) => {
      const tree = ts.createSourceFile(key, source, ts.ScriptTarget.Latest, true);
      const edits: Array<[number, number, string]> = [];
      function visit(node: import("typescript").Node) {
        if (ts.isStringLiteralLike(node)) {
          const parent = node.parent;
          if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node ||
              ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
              ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent) ||
              ts.isExternalModuleReference(parent)) {
            const target = targets.get(node.text);
            const replacement = target ? "./" + path.posix.relative(path.posix.dirname(key), target)
              : shader.test(node.text) ? node.text + ".ts" : undefined;
            if (replacement) edits.push([node.getStart(tree), node.end, JSON.stringify(replacement)]);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
      for (const [start, end, replacement] of edits.reverse()) {
        source = source.slice(0, start) + replacement + source.slice(end);
      }
      return source;
    };
    for (const [name, module] of modules) {
      const key = targets.get(name)!;
      await put(key, rewrite(key, module.source));
    }
    const needsRewrite = modules.size || [...options.immutableSourceFiles!.keys()].some(p => shader.test(p));
    for (const [rel, file] of options.immutableSourceFiles!) {
      options.limits.signal?.throwIfAborted();
      if (isOfflineArtSourcePath(rel) || rel.startsWith(".pressmake/")) continue;
      const key = "project/" + rel;
      if (shader.test(rel)) {
        if (options.immutableSourceFiles!.has(rel + ".ts")) throw new Error("Ambiguous shader module " + rel);
        await put(key + ".ts", 'export default "" as string;');
      } else if (/\.(?:[cm]?js|tsx?)$/.test(rel) && needsRewrite) {
        const source = (await readVerifiedBuildSource(file)).toString("utf8");
        const updated = rewrite(key, source);
        if (source !== updated) await put(key, updated);
        else files.set(key, file);
      } else files.set(key, file);
    }
    await put("src/main.ts", [project.entry, ...Object.values(project.workers)]
      .map(file => "import " + JSON.stringify("../project/" + file) + ";").join("\n"));
    const result = await typecheckThreeCandidate({ ...options, immutableSourceFiles: files });
    return { ...result, issues: result.issues.map(i => i.file ? { ...i, file: i.file.replace(/^project\//, "") } : i) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const REQUIRED_FILES = [
  "index.html",
  "src/main.ts",
  "src/style.css",
  "src/config.json",
  "design-constraints.json",
  "src/assets.manifest.json",
] as const;

function createConstrainedResolverPlugin(
  canonicalSourceRoot: string,
  canonicalThreeRoot: string,
  canonicalSdkRoot: string | null,
  canonicalRuntimeRoot: string | null,
  resolveBaseDir: string,
  immutableSourceFiles?: ReadonlyMap<string, BuildSourceEntry>,
): esbuild.Plugin {
  return {
    name: "pressmake-three-constrained-resolver",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if ((args.pluginData as { __pmInternalResolve?: boolean } | undefined)?.__pmInternalResolve) {
          return null;
        }
        if (args.kind === "entry-point") {
          const resolved = await verifyInsideRootNoSymlink(args.path, canonicalSourceRoot);
          if (immutableSourceFiles) {
            const rel = path.relative(canonicalSourceRoot, resolved).split(path.sep).join("/");
            if (!immutableSourceFiles.has(rel)) {
              return { errors: [{ text: `Entry point not present in immutable source snapshot: ${rel}` }] };
            }
            return { path: resolved, namespace: "pressmake-immutable-src" };
          }
          return { path: resolved };
        }

        if (canonicalSdkRoot && args.resolveDir && isInsideDir(args.resolveDir, canonicalSdkRoot)) {
          if (!args.path.startsWith("./") && !args.path.startsWith("../")) {
            return { errors: [{ text: `Disallowed Game SDK dependency: ${args.path}` }] };
          }
          const candidate = path.resolve(args.resolveDir, args.path);
          return { path: await resolveExistingModulePath(candidate, canonicalSdkRoot, false) };
        }

        if (canonicalRuntimeRoot && args.resolveDir && isInsideDir(args.resolveDir, canonicalRuntimeRoot)) {
          if (args.path.startsWith("./") || args.path.startsWith("../")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            return { path: await resolveExistingModulePath(candidate, canonicalRuntimeRoot, false) };
          }
          if (args.path === "three" || args.path.startsWith("three/")) {
            const result = await build.resolve(args.path, {
              resolveDir: resolveBaseDir,
              kind: args.kind,
              pluginData: { __pmInternalResolve: true },
            });
            if (result.errors.length > 0) return { errors: result.errors };
            const realTarget = await realpath(result.path);
            if (!isInsideDir(realTarget, canonicalThreeRoot)) {
              return { errors: [{ text: `Runtime three import escaped three package root: ${args.path}` }] };
            }
            return { path: realTarget };
          }
          return { errors: [{ text: `Disallowed @pressmake/three-runtime dependency: ${args.path}` }] };
        }

        // Allow Three.js internal imports strictly within canonicalThreeRoot (works identically in pnpm dev & packaged layouts!)
        if (args.resolveDir && isInsideDir(args.resolveDir, canonicalThreeRoot)) {
          if (args.path.startsWith(".") || args.path.startsWith("/")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            const resolved = await resolveExistingModulePath(candidate, canonicalThreeRoot, false);
            return { path: resolved };
          }
          const result = await build.resolve(args.path, {
            resolveDir: resolveBaseDir,
            kind: args.kind,
            pluginData: { __pmInternalResolve: true },
          });
          if (result.errors.length > 0) return { errors: result.errors };
          const realTarget = await realpath(result.path);
          if (!isInsideDir(realTarget, canonicalThreeRoot)) {
            return {
              errors: [{ text: `Three.js internal import escaped three package root: ${args.path}` }],
            };
          }
          return { path: realTarget };
        }

        if (args.path.startsWith("node:") || path.isAbsolute(args.path)) {
          return {
            errors: [{ text: `Forbidden absolute or node:* import in 3D game source: ${args.path}` }],
          };
        }

        if (args.path.startsWith("./") || args.path.startsWith("../")) {
          const baseDir = args.resolveDir || canonicalSourceRoot;
          const candidate = path.resolve(baseDir, args.path);
          const relative = path.relative(canonicalSourceRoot, candidate).split(path.sep).join("/");
          if (isOfflineArtSourcePath(relative) || isOfflineBlendMaster(relative)) {
            return { errors: [{ text: "Runtime imports must use a derived asset outside art-source/" }] };
          }
          try {
            if (immutableSourceFiles) {
              const rel = resolveImmutableRelativePath(candidate, canonicalSourceRoot, immutableSourceFiles);
              return {
                path: path.join(canonicalSourceRoot, rel),
                namespace: "pressmake-immutable-src",
              };
            }
            const resolved = await resolveExistingModulePath(candidate, canonicalSourceRoot, true);
            return { path: resolved };
          } catch (err) {
            return {
              errors: [
                {
                  text: err instanceof Error ? err.message : `Import boundary violation: ${args.path}`,
                },
              ],
            };
          }
        }

        if (/^(three|phaser)\//.test(args.path) && !/^(three|phaser)(?:\/[\w-][\w.-]*)+$/.test(args.path)) {
          throw new Error("Disallowed package import " + args.path);
        }
        const allowedRoot = GAME_SDK_IMPORTS.has(args.path)
          ? canonicalSdkRoot
          : THREE_RUNTIME_IMPORTS.has(args.path)
            ? canonicalRuntimeRoot
            : args.path.split("/")[0] === "three"
              ? canonicalThreeRoot
              : null;
        if (!allowedRoot) {
          return {
            errors: [
              {
                text: `Disallowed package import "${args.path}" (allowed engine packages: three, ${THREE_RUNTIME_PACKAGE}, ${[...GAME_SDK_IMPORTS].join(", ")})`,
              },
            ],
          };
        }

        const result = await build.resolve(args.path, {
          resolveDir: resolveBaseDir,
          kind: args.kind,
          pluginData: { __pmInternalResolve: true },
        });
        if (result.errors.length > 0) return { errors: result.errors };
        const realTarget = await realpath(result.path);
        if (!isInsideDir(realTarget, allowedRoot)) {
          return {
            errors: [{ text: `Whitelisted package resolved outside engine runtime: ${args.path}` }],
          };
        }
        return { path: realTarget };
      });

      build.onLoad({ filter: DRACO_ASSET_RE }, async (args) => {
        const file = path.basename(args.path);
        const expected = path.join(canonicalThreeRoot, "examples", "jsm", "libs", "draco", "gltf", file);
        if (path.relative(expected, args.path) !== "") return;
        const realTarget = await verifyInsideRootNoSymlink(expected, canonicalThreeRoot);
        if (file === "draco_decoder.wasm") {
          return { contents: await readFile(realTarget), loader: "binary" };
        }
        const rawSource = await readFile(realTarget, "utf8");
        const browserSource = rawSource
          .replace(/\brequire\s*\(\s*["']fs["']\s*\)/g, "void 0")
          .replace(/\brequire\s*\(\s*["']path["']\s*\)/g, "void 0");
        const contents = [
          "const __pmDracoFactory = ((module, exports, define, require, process, __filename, __dirname) => {",
          browserSource,
          "return typeof DracoDecoderModule === 'function' ? DracoDecoderModule : (module.exports && (module.exports.default || module.exports));",
          "})({ exports: {} }, {}, undefined, undefined, undefined, undefined, undefined);",
          "export default __pmDracoFactory;",
          "export { __pmDracoFactory as DracoDecoderModule };",
        ].join("\n");
        return {
          contents,
          loader: "js",
          resolveDir: path.dirname(realTarget),
        };
      });

      if (immutableSourceFiles) {
        build.onLoad({ filter: /.*/, namespace: "pressmake-immutable-src" }, async (args) => {
          const rel = path.relative(canonicalSourceRoot, args.path).split(path.sep).join("/");
          const entry = immutableSourceFiles.get(rel);
          if (!entry) {
            return { errors: [{ text: `Immutable snapshot missing file: ${rel}` }] };
          }
          const ext = path.extname(rel).toLowerCase();
          const loader: esbuild.Loader = shader.test(rel) ? "text" :
            ext === ".ts"
              ? "ts"
              : ext === ".tsx"
                ? "tsx"
                : ext === ".json"
                  ? "json"
                  : ext === ".css"
                    ? "css"
                    : "js";
          return {
            contents: await readVerifiedBuildSource(entry),
            loader,
            resolveDir: path.dirname(args.path),
          };
        });
      }
    },
  };
}

export class Three3DEngineAdapter implements EngineAdapter {
  readonly id = "three-3d" as const;
  readonly displayName = "Three.js 3D";
  readonly compilerVersion = `esbuild@${esbuild.version}+ts@${CANDIDATE_TYPESCRIPT_VERSION}+${CANDIDATE_TYPECHECK_RULE_VERSION}+runtime-assets-v2`;
  readonly runtimePackVersion = "three-3d@0.1.0+three-runtime@0.1.0+game-sdk@0.1.0";
  private readonly templatesRoot: string;
  private readonly skillsRoot: string;
  private readonly engineNodeModules: string;
  private readonly resolveBaseDir: string;
  private readonly dependencies: ReviewedDependencyCatalog;

  constructor(options?: Three3DEngineOptions) {
    this.templatesRoot = options?.templatesDir ?? DEFAULT_TEMPLATES_DIR;
    this.skillsRoot = options?.skillsDir ?? DEFAULT_SKILLS_DIR;
    this.engineNodeModules = path.resolve(options?.nodeModulesDir ?? DEFAULT_ENGINE_NODE_MODULES);
    this.dependencies = new ReviewedDependencyCatalog(options?.approvedDependencies ?? [], sha256Hex, options?.dependencyRevocation);
    this.resolveBaseDir = path.dirname(this.engineNodeModules);
  }

  async inspectProjectDependencies(workspaceDir: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await assertNoSymlinkAncestors(workspaceDir);
    const project = await readProject(workspaceDir);
    signal?.throwIfAborted();
    return this.dependencies.inspect(project, ["three", "three/webgpu", "three/tsl", "three/addons/*", ...GAME_SDK_IMPORTS, ...THREE_RUNTIME_IMPORTS]);
  }

  async getCompilationFingerprint(): Promise<string> {
    const threeRoot = path.join(this.engineNodeModules, "three");
    const threePkg = path.join(threeRoot, "package.json");
    const threeBuild = path.join(threeRoot, "build");
    const threeJsm = path.join(threeRoot, "examples", "jsm");
    const gameSdkRoot = path.join(this.engineNodeModules, "@pressmake/game-sdk");
    const threeRuntimeRoot = path.join(this.engineNodeModules, "@pressmake/three-runtime");
    const hasJsm = await stat(threeJsm).then((st) => st.isDirectory(), () => false);
    const canonicalThree = await realpath(threeRoot);
    const canonicalSdkRoot = await realpath(gameSdkRoot).catch(() => null);
    const canonicalRuntimeRoot = await realpath(threeRuntimeRoot).catch(() => null);
    const entries = await Promise.all([
      cachedFileSha256(fileURLToPath(import.meta.url)),
      installedSlotConsumerContracts(this.templatesRoot),
      cachedFileSha256(threePkg),
      cachedImmutableTreeSha256(threeBuild, [threePkg, threeBuild]),
      hasJsm ? cachedImmutableTreeSha256(threeJsm, [threePkg, threeJsm]) : Promise.resolve("no-jsm"),
      cachedFileSha256(path.join(gameSdkRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(gameSdkRoot, "dist")),
      cachedFileSha256(path.join(threeRuntimeRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(threeRuntimeRoot, "dist")),
      getTypecheckToolchainFingerprint({
        engineNodeModules: this.engineNodeModules,
        defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
        canonicalThreeRoot: canonicalThree,
        canonicalRuntimeRoot,
        canonicalSdkRoot,
        allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
        allowedSdkImports: GAME_SDK_IMPORTS,
      }).then((tc) => `${tc.tsVersion}:${tc.fingerprint}`),
    ]);
    // Recheck the live grant after asynchronous runtime hashing.
    return sha256Hex(JSON.stringify([this.dependencies.fingerprint(), ...entries]));
  }

  async detectEnvironment(): Promise<EngineEnvironmentStatus> {
    return {
      available: true,
      version: `esbuild-${esbuild.version}`,
      details: "Built-in Three.js WebGL + esbuild 3D pipeline ready",
    };
  }

  skillsDir(): string {
    return this.skillsRoot;
  }

  /** Returns the trusted engine toolchain options without exposing internal project node_modules. */
  getTrustedToolchainOptions(): Three3DEngineOptions {
    return { nodeModulesDir: this.engineNodeModules };
  }

  async prepareCandidateWorkspace(workspace: string): Promise<void> {
    await upgradeTemplateAssetConsumers(workspace, this.templatesRoot, assertNoSymlinkAncestors);
  }

  verifyRasterSlotConsumer(slotId: string, read: (file: string) => Promise<string | Uint8Array | null>, prepared: boolean) {
    return verifyTemplateRasterSlotConsumer(this.templatesRoot, slotId, read, prepared);
  }

  async scaffold(
    targetDir: string,
    skeletonId: string,
    projectName: string,
    opts?: { allowExistingPressMakeDir?: boolean },
  ): Promise<void> {
    const resolvedSkeleton = skeletonId || STUDIO_ENGINE_CATALOG.find(engine => engine.engineId === this.id)!.defaultSkeletonId;
    if (!ALLOWED_SKELETONS.has(resolvedSkeleton)) {
      throw new Error(
        `Unknown or disallowed three-3d skeleton "${resolvedSkeleton}" (allowed: ${[...ALLOWED_SKELETONS].join(", ")})`,
      );
    }

    const templateRoot = path.join(this.templatesRoot, resolvedSkeleton);
    const resolvedTarget = path.resolve(targetDir);

    await assertNoSymlinkAncestors(resolvedTarget);
    try {
      const existing = await lstat(resolvedTarget);
      if (existing.isSymbolicLink()) {
        throw new Error(`Refusing to scaffold into symlink target: ${targetDir}`);
      }
      if (!existing.isDirectory()) {
        throw new Error(`Scaffold target exists and is not a directory: ${targetDir}`);
      }
      const entries = await readdir(resolvedTarget);
      const nonMeta = entries.filter(
        (e) => e !== ".DS_Store" && !(opts?.allowExistingPressMakeDir && e === ".pressmake"),
      );
      if (nonMeta.length > 0) {
        throw new Error(
          `Refusing to scaffold into non-empty directory "${targetDir}" (found ${nonMeta.length} existing entry/entries)`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    await copyRecursiveNoSymlinks(templateRoot, resolvedTarget);

    if (projectName.trim()) {
      const dcPath = path.join(resolvedTarget, "design-constraints.json");
      const dc = DesignConstraintsSchema.parse(JSON.parse(await readFile(dcPath, "utf8")));
      dc.gameTitle = projectName.trim();
      await writeFile(dcPath, `${JSON.stringify(dc, null, 2)}\n`, "utf8");
    }
  }

  private async validateStructure(workspaceDir: string): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    let project: WebProject;
    try {
      await assertNoSymlinkAncestors(workspaceDir);
      project = await readProject(workspaceDir);
      this.dependencies.resolve(project);
      await assertNoSymlinkAncestors(path.join(workspaceDir, "src"));
    } catch (error) {
      return [{ severity: "error", code: "SCHEMA_INVALID", file: descriptorPath, message: String(error) }];
    }
    const required = project.native
      ? ["index.html", project.entry, ...Object.values(project.workers), ...(project.style ? [project.style] : [])]
      : REQUIRED_FILES;
    for (const rel of required) {
      try {
        await assertNoSymlinkAncestors(path.join(workspaceDir, rel));
        const st = await lstat(path.join(workspaceDir, rel));
        if (st.isSymbolicLink() || !st.isFile()) {
          issues.push({
            severity: "error",
            code: "MISSING_FILE",
            message: `Required file is not a regular file (or is a symlink): ${rel}`,
            file: rel,
          });
        }
      } catch {
        issues.push({
          severity: "error",
          code: "MISSING_FILE",
          message: `Missing required project file: ${rel}`,
          file: rel,
        });
      }
    }

    for (const [rel, schema] of [
      ["src/config.json", GameConfigSchema],
      ["design-constraints.json", DesignConstraintsSchema],
      ["src/assets.manifest.json", AssetsManifestSchema],
    ] as const) {
      const file = path.join(workspaceDir, rel);
      try {
        const st = await lstat(file);
        if (!st.isFile()) throw new Error("Expected regular file");
        await validateJsonSchema(file, rel, schema, issues);
      } catch (error) {
        if (!project.native || (error as NodeJS.ErrnoException).code !== "ENOENT") {
          issues.push({ severity: "error", code: "JSON_INVALID", message: String(error), file: rel });
        }
      }
    }
    const editableDocAbs = path.join(workspaceDir, "src/editable-document.json");
    try {
      const st = await lstat(editableDocAbs);
      if (st.isSymbolicLink() || !st.isFile()) {
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: "src/editable-document.json must be a regular file",
          file: "src/editable-document.json",
        });
      } else {
        await validateJsonSchema(
          editableDocAbs,
          "src/editable-document.json",
          PersistedEditableDocumentSchema.passthrough(),
          issues,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        issues.push({
          severity: "error",
          code: "JSON_INVALID",
          message: err instanceof Error ? err.message : String(err),
          file: "src/editable-document.json",
        });
      }
    }

    return issues;
  }

  async validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    const start = Date.now();
    limits.signal?.throwIfAborted();
    const issues = await this.validateStructure(workspaceDir);
    limits.signal?.throwIfAborted();

    if (issues.some((i) => i.severity === "error")) {
      return { ok: false, issues, durationMs: Date.now() - start };
    }

    try {
      const canonicalRoot = await realpath(workspaceDir);
      const canonicalThree = await realpath(path.join(this.engineNodeModules, "three"));
      const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
      const canonicalRuntimeRoot = await realpath(path.join(this.engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);
      const { entries: immutableSourceFiles } = await captureBuildSource(canonicalRoot, () => undefined, limits.signal);
      const project = await readProject(canonicalRoot, immutableSourceFiles);
      const modules = this.dependencies.resolve(project);
      await runEsbuildCancellable(
        {
          absWorkingDir: canonicalRoot,
          entryPoints: projectEntries(project, canonicalRoot),
          outdir: "assets",
          bundle: true,
          write: false,
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          tsconfigRaw: {},
          nodePaths: [this.engineNodeModules],
          plugins: [
            lockedResolver(modules, this.dependencies),
            createConstrainedResolverPlugin(
              canonicalRoot,
              canonicalThree,
              canonicalSdkRoot,
              canonicalRuntimeRoot,
              this.resolveBaseDir,
              immutableSourceFiles,
            ),
          ],
          logLevel: "silent",
        },
        limits,
      );
      const tc = await checkProject(project, modules, {
        immutableSourceFiles,
        canonicalSourceRoot: canonicalRoot,
        engineNodeModules: this.engineNodeModules,
        defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
        canonicalThreeRoot: canonicalThree,
        canonicalRuntimeRoot,
        canonicalSdkRoot,
        allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
        allowedSdkImports: GAME_SDK_IMPORTS,
        limits: { ...limits, timeoutMs: Math.max(0, limits.timeoutMs - (Date.now() - start)) },
      });
      this.dependencies.assertActive(modules);
      issues.push(...tc.issues);
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      if (err instanceof CandidateTypecheckError) {
        issues.push(...err.issues);
      } else {
        const esbErr = err as {
          errors?: Array<{ text: string; location?: { file?: string; line?: number; column?: number } }>;
        };
        if (Array.isArray(esbErr.errors) && esbErr.errors.length > 0) {
          for (const e of esbErr.errors) {
            issues.push({
              severity: "error",
              code: "BUNDLE_ERROR",
              message: e.text,
              ...(e.location?.file ? { file: e.location.file } : {}),
              ...(e.location?.line ? { line: e.location.line } : {}),
              ...(e.location?.column !== undefined ? { column: e.location.column + 1 } : {}),
            });
          }
        } else {
          issues.push({
            severity: "error",
            code: "BUNDLE_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      ok: !issues.some((i) => i.severity === "error"),
      issues,
      durationMs: Date.now() - start,
    };
  }

  async build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact> {
    const start = Date.now();
    const ctx = await this.prepareBuildContext(stagingDir, outDir, limits);

    // Both consumers read the same captured source. TypeScript can prepare its
    // declarations while esbuild is working in its native subprocess.
    const [bundleOutcome, typecheckOutcome] = await Promise.allSettled([
      this.runNativeBundleStep(ctx, limits, { minify: true }),
      this.runSemanticCheckStep(ctx, limits, start),
    ]);
    if (bundleOutcome.status === "rejected") throw bundleOutcome.reason;
    const { result, bundleDurationMs } = bundleOutcome.value;

    if (typecheckOutcome.status === "rejected") throw typecheckOutcome.reason;
    const typecheckResult = typecheckOutcome.value;
    if (!typecheckResult.ok) {
      throw new CandidateTypecheckError(typecheckResult.issues);
    }

    return this.sealBuildOutputsStep(ctx, result, bundleDurationMs, start, limits);
  }

  /**
   * Fast native esbuild preview path sharing the exact constrained resolver and
   * output-sealing steps without blocking on the TypeScript semantic check.
   * Always emits an explicit preview receipt marked `semanticCheck: "pending"`
   * that never impersonates an official build.
   */
  async buildPreviewFast(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
    options?: Three3DPreviewBuildOptions,
  ): Promise<Three3DPreviewBuildArtifact> {
    const start = Date.now();
    const minify = options?.minify ?? true;
    const ctx = await this.prepareBuildContext(stagingDir, outDir, limits);
    const { result, bundleDurationMs } = await this.runNativeBundleStep(ctx, limits, { minify });
    const artifact = await this.sealBuildOutputsStep(ctx, result, bundleDurationMs, start, limits);
    return {
      kind: "preview",
      official: false,
      semanticCheck: "pending",
      minified: minify,
      artifact,
      compilerVersion: `esbuild@${esbuild.version}`,
      runtimePackVersion: this.runtimePackVersion,
    };
  }

  /**
   * Runs structure, dependency-lock, and TypeScript semantic verification
   * against an immutable source snapshot without emitting build outputs.
   */
  async runSemanticVerification(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    const start = Date.now();
    limits.signal?.throwIfAborted();
    const issues = await this.validateStructure(workspaceDir);
    limits.signal?.throwIfAborted();

    if (issues.some((i) => i.severity === "error")) {
      return { ok: false, issues, durationMs: Date.now() - start };
    }

    try {
      const canonicalRoot = await realpath(workspaceDir);
      const canonicalThree = await realpath(path.join(this.engineNodeModules, "three"));
      const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
      const canonicalRuntimeRoot = await realpath(path.join(this.engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);
      const { entries: immutableSourceFiles } = await captureBuildSource(canonicalRoot, () => undefined, limits.signal);
      const project = await readProject(canonicalRoot, immutableSourceFiles);
      const modules = this.dependencies.resolve(project);
      const tc = await checkProject(project, modules, {
        immutableSourceFiles,
        canonicalSourceRoot: canonicalRoot,
        engineNodeModules: this.engineNodeModules,
        defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
        canonicalThreeRoot: canonicalThree,
        canonicalRuntimeRoot,
        canonicalSdkRoot,
        allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
        allowedSdkImports: GAME_SDK_IMPORTS,
        limits: { ...limits, timeoutMs: Math.max(0, limits.timeoutMs - (Date.now() - start)) },
      });
      this.dependencies.assertActive(modules);
      issues.push(...tc.issues);
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      if (err instanceof CandidateTypecheckError) {
        issues.push(...err.issues);
      } else {
        issues.push({
          severity: "error",
          code: "TYPECHECK_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ok: !issues.some((i) => i.severity === "error"),
      issues,
      durationMs: Date.now() - start,
    };
  }

  /**
   * Emits a validated versioned PlayManifest from a real sealed build output,
   * verifying exact disk bytes & SHA-256 digests and computing a detached
   * manifest digest outside any self-referential loop.
   */
  async buildPlayManifest(
    artifact: BuiltArtifact,
    options?: PlayManifestBuildOptions,
  ): Promise<PlayManifestPackage> {
    return buildStagedPlayManifest(artifact, {
      engine: this.id,
      runtimeVersion: this.runtimePackVersion,
      ...options,
    });
  }

  /** Runs official validateAndBuild and packages the staged PlayManifest on success. */
  async buildWithPlayManifest(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
    playManifestOptions?: PlayManifestBuildOptions,
  ): Promise<Three3DCompileWithPlayManifestResult> {
    const compiled = await this.validateAndBuild(stagingDir, outDir, limits);
    if (!compiled.validation.ok || !compiled.artifact) {
      return compiled;
    }
    const designConstraintsPath = playManifestOptions?.designConstraintsPath ?? path.join(stagingDir, "design-constraints.json");
    const playManifestPackage = await this.buildPlayManifest(compiled.artifact, {
      ...playManifestOptions,
      designConstraintsPath,
    });
    return { ...compiled, playManifestPackage };
  }

  private async prepareBuildContext(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
  ): Promise<Three3DBuildContext> {
    limits.signal?.throwIfAborted();
    await assertNoSymlinkAncestors(stagingDir);
    await assertNoSymlinkAncestors(path.join(outDir, "assets"));
    await mkdir(outDir, { recursive: true });

    const canonicalStaging = await realpath(stagingDir);
    const canonicalOutDir = await realpath(outDir);
    const assetsOut = path.join(canonicalOutDir, "assets");
    const canonicalThree = await realpath(path.join(this.engineNodeModules, "three"));
    const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
    const canonicalRuntimeRoot = await realpath(path.join(this.engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);

    const {
      entries: immutableSourceFiles,
      sourceRev: builtFromSourceRev,
      writtenOutputs,
    } = await captureBuildSourceSinglePass(
      canonicalStaging,
      canonicalOutDir,
      (relative) => {
        if (
          !relative.startsWith("assets/") ||
          isOfflineArtSourcePath(relative) ||
          isNonRuntimeStaticAssetDoc(relative)
        ) {
          return undefined;
        }
        const assetRel = relative.slice("assets/".length);
        if (RESERVED_STATIC_ASSET_NAMES_LOWER.has(assetRel.toLowerCase())) {
          throw new Error(`Static asset "assets/${assetRel}" conflicts with reserved generated bundle filename`);
        }
        return `assets/${assetRel}`;
      },
      limits.signal,
      this.templatesRoot,
    );

    const project = await readProject(canonicalStaging, immutableSourceFiles);
    const modules = this.dependencies.resolve(project);
    const indexHtml = immutableSourceFiles.get("index.html");
    const styleCss = project.style ? immutableSourceFiles.get(project.style) : undefined;
    if (!indexHtml || (project.style && !styleCss)) throw new Error("Missing HTML or declared style");

    return {
      outDir,
      canonicalStaging,
      canonicalOutDir,
      assetsOut,
      canonicalThree,
      canonicalSdkRoot,
      canonicalRuntimeRoot,
      immutableSourceFiles,
      builtFromSourceRev,
      writtenOutputs,
      project,
      modules,
      indexHtml,
      styleCss,
    };
  }

  private async runNativeBundleStep(
    ctx: Three3DBuildContext,
    limits: RunLimits,
    options?: { readonly minify?: boolean },
  ): Promise<{ result: esbuild.BuildResult; bundleDurationMs: number }> {
    const bundleStartedAt = performance.now();
    const result = await runEsbuildCancellable(
      {
        absWorkingDir: ctx.canonicalStaging,
        entryPoints: projectEntries(ctx.project, ctx.canonicalStaging),
        outdir: ctx.assetsOut,
        bundle: true,
        write: false,
        // EOF notices are grouped by physical node_modules paths. A workspace
        // symlink and a deployed package must seal the same bytes and licenses.
        legalComments: "inline",
        minify: options?.minify ?? true,
        metafile: true,
        format: "esm",
        platform: "browser",
        target: ["es2022"],
        banner: { js: MOBILE_ANTI_ZOOM_GUARD_JS },
        tsconfigRaw: {},
        nodePaths: [this.engineNodeModules],
        plugins: [
          lockedResolver(ctx.modules, this.dependencies),
          createConstrainedResolverPlugin(
            ctx.canonicalStaging,
            ctx.canonicalThree,
            ctx.canonicalSdkRoot,
            ctx.canonicalRuntimeRoot,
            this.resolveBaseDir,
            ctx.immutableSourceFiles,
          ),
        ],
        logLevel: "silent",
      },
      limits,
    );
    const bundleDurationMs = Math.round(performance.now() - bundleStartedAt);

    this.dependencies.assertActive(ctx.modules);
    if (result.metafile) {
      const externalInputs = Object.keys(result.metafile.inputs).filter(
        (inputKey) => !inputKey.startsWith("reviewed:") && !inputKey.startsWith("pressmake-immutable-src:"),
      );
      const bundledThreeCorePaths = new Set<string>();
      const bundledThreeSrcEntries = new Set<string>();
      await runBoundedParallel(
        externalInputs,
        BUILD_IO_CONCURRENCY,
        async (inputKey) => {
          limits.signal?.throwIfAborted();
          const realInput = await realpath(path.resolve(ctx.canonicalStaging, inputKey));
          if (
            !isInsideDir(realInput, ctx.canonicalStaging) &&
            !isInsideDir(realInput, ctx.canonicalThree) &&
            (!ctx.canonicalSdkRoot || !isInsideDir(realInput, ctx.canonicalSdkRoot)) &&
            (!ctx.canonicalRuntimeRoot || !isInsideDir(realInput, ctx.canonicalRuntimeRoot))
          ) {
            throw new Error(`esbuild read unauthorized input outside sealed root: ${inputKey}`);
          }
          if (isInsideDir(realInput, ctx.canonicalThree)) {
            const relInThree = path.relative(ctx.canonicalThree, realInput).split(path.sep).join("/");
            if (relInThree === "build/three.core.js" || relInThree.endsWith("/build/three.core.js")) {
              bundledThreeCorePaths.add(realInput);
            } else if (
              relInThree === "src/Three.Core.js" ||
              relInThree === "src/Three.js" ||
              relInThree === "src/Three.WebGPU.js"
            ) {
              bundledThreeSrcEntries.add(relInThree);
            }
          }
        },
        limits.signal,
      );
      if (bundledThreeCorePaths.size > 1) {
        throw new Error(
          `Duplicate Three.js core bundled into artifact (${[...bundledThreeCorePaths].join(", ")})`,
        );
      }
      if (bundledThreeCorePaths.size > 0 && bundledThreeSrcEntries.size > 0) {
        throw new Error(
          `Duplicate Three.js core: mixed build/three.core.js with source entry (${[...bundledThreeSrcEntries].join(", ")})`,
        );
      }
    }

    return { result, bundleDurationMs };
  }

  private runSemanticCheckStep(
    ctx: Three3DBuildContext,
    limits: RunLimits,
    start: number,
  ) {
    return checkProject(ctx.project, ctx.modules, {
      canonicalSourceRoot: ctx.canonicalStaging,
      engineNodeModules: this.engineNodeModules,
      defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
      canonicalThreeRoot: ctx.canonicalThree,
      canonicalRuntimeRoot: ctx.canonicalRuntimeRoot,
      canonicalSdkRoot: ctx.canonicalSdkRoot,
      allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
      allowedSdkImports: GAME_SDK_IMPORTS,
      immutableSourceFiles: ctx.immutableSourceFiles,
      limits: { ...limits, timeoutMs: Math.max(0, limits.timeoutMs - (Date.now() - start)) },
    });
  }

  private async sealBuildOutputsStep(
    ctx: Three3DBuildContext,
    result: esbuild.BuildResult,
    bundleDurationMs: number,
    start: number,
    limits: RunLimits,
  ): Promise<BuiltArtifact> {
    const warnings: string[] = [];
    for (const w of result.warnings) {
      warnings.push(w.text);
    }

    const [rawIndexBytes, styleBytes] = await Promise.all([
      readVerifiedBuildSource(ctx.indexHtml),
      ctx.styleCss ? readVerifiedBuildSource(ctx.styleCss) : Buffer.alloc(0),
    ]);
    let html = rawIndexBytes.toString("utf8");
    const manifestEntry = ctx.immutableSourceFiles.get("src/assets.manifest.json");
    if (manifestEntry) {
      const manifest = AssetsManifestSchema.parse(JSON.parse((await readVerifiedBuildSource(manifestEntry)).toString("utf8")));
      const textures = manifest.slots.filter(slot => slot.runtimeUsage === "manifest-texture");
      if (textures.length) {
        html = embedJsonInHtml(html, "pm-asset-paths", Object.fromEntries(textures.map(slot => [slot.slotId, slot.adoptedPath])));
        const slotIds = new Set(textures.map(slot => slot.slotId));
        const editions = await renderedTemplateConsumerEditions(this.templatesRoot, slotIds, async file => {
          const entry = ctx.immutableSourceFiles.get(file);
          return entry && entry.bytes <= 16 * 1024 * 1024 ? readVerifiedBuildSource(entry) : null;
        });
        // Only the derived artifact changes. The captured CAS source and the
        // inactive original keep their bytes and their original source digest.
        for (const [file, source] of editions) {
          limits.signal?.throwIfAborted();
          const captured = ctx.writtenOutputs.get(file);
          if (!captured) throw new Error("Missing captured consumer output: " + file);
          const output = path.join(ctx.canonicalOutDir, file);
          const temporary = path.join(path.dirname(output), ".edition-" + randomUUID());
          const bytes = Buffer.from(source);
          const receipt = await writeFileExclusiveTracked(temporary, bytes, sha256Hex(bytes));
          try {
            const st = await lstat(output, { bigint: true });
            if (!st.isFile() || st.dev !== captured.dev || st.ino !== captured.ino) {
              throw new Error("Captured consumer output changed: " + file);
            }
            await readVerifiedBuildSource({ filePath: output, ...captured });
            await rename(temporary, output);
            ctx.writtenOutputs.set(file, receipt);
          } finally { await rm(temporary, { force: true }); }
        }
      }
    }
    const editableDocEntry = ctx.immutableSourceFiles.get("src/editable-document.json");
    if (editableDocEntry) {
      const parsedEditableDoc = JSON.parse((await readVerifiedBuildSource(editableDocEntry)).toString("utf8")) as unknown;
      html = embedJsonInHtml(html, "pm-editable-document", parsedEditableDoc);
    }
    html = hardenGameHtmlForMobilePlay(html, { includeInlineScript: false });
    const indexBytes = Buffer.from(html, "utf8");
    const indexDigest = sha256Hex(indexBytes);
    if (!result.outputFiles?.some(file => file.path === path.join(ctx.assetsOut, "main.js"))) throw new Error("Missing browser bundle");
    const generated = [
      ...(result.outputFiles ?? []).map(output => {
        const name = path.relative(ctx.assetsOut, output.path);
        if (!/^(?:main|worker-[a-z0-9-]+)\.(?:js|css)$/.test(name)) throw new Error("Unexpected compiler output");
        return { relative: "assets/" + name, data: Buffer.from(output.contents), digest: sha256Hex(output.contents) };
      }),
      { relative: "index.html", data: indexBytes, digest: indexDigest },
      { relative: "assets/style.css", data: styleBytes, digest: sha256Hex(styleBytes) },
    ];
    await runBoundedParallel(generated, 3, async ({ relative, data, digest }) => {
      ctx.writtenOutputs.set(relative, await writeFileExclusiveTracked(path.join(ctx.canonicalOutDir, relative), data, digest));
    }, limits.signal);

    const files = await listCapturedBuildOutputs(ctx.canonicalOutDir, ctx.writtenOutputs, limits.signal);
    let totalBytes = 0;
    for (const file of files) {
      totalBytes += file.bytes;
    }

    this.dependencies.assertActive(ctx.modules);
    const hashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: this.id,
      entry: "index.html",
      servingProfile: "standard-static",
      files,
      totalBytes,
    });

    return {
      manifest: hashed.canonicalManifest,
      artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel,
      outDir: ctx.outDir,
      durationMs: Date.now() - start,
      bundleDurationMs,
      warnings,
      builtFromSourceRev: ctx.builtFromSourceRev,
    };
  }

  async validateAndBuild(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
  ): Promise<EngineCompileResult> {
    const start = Date.now();
    limits.signal?.throwIfAborted();
    const issues = await this.validateStructure(stagingDir);
    limits.signal?.throwIfAborted();
    if (issues.some((i) => i.severity === "error")) {
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }

    try {
      const artifact = await this.build(stagingDir, outDir, limits);
      return {
        validation: { ok: true, issues, durationMs: Date.now() - start },
        artifact,
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
      if (err instanceof CandidateTypecheckError) {
        issues.push(...err.issues);
      } else {
        const esbErr = err as {
          errors?: Array<{ text: string; location?: { file?: string; line?: number; column?: number } }>;
        };
        if (Array.isArray(esbErr.errors) && esbErr.errors.length > 0) {
          for (const e of esbErr.errors) {
            issues.push({
              severity: "error",
              code: "BUNDLE_ERROR",
              message: e.text,
              ...(e.location?.file ? { file: e.location.file } : {}),
              ...(e.location?.line ? { line: e.location.line } : {}),
              ...(e.location?.column !== undefined ? { column: e.location.column + 1 } : {}),
            });
          }
        } else {
          issues.push({
            severity: "error",
            code: "BUNDLE_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }
  }

  playtestProfile(project: ProjectMeta): PlaytestProfile {
    const isDrivingDemo = project.skeletonId === "unbound-nightline";
    const isRunespire = project.skeletonId === "runespire-vale";
    const isFlagshipInteractive3D =
      project.skeletonId === "brasswind-skyport" ||
      project.skeletonId === "atelier-chronometer" ||
      project.skeletonId === "breakwater-ops";
    return {
      engineId: this.id,
      skeletonId: project.skeletonId,
      ...(project.archetypeId ? { archetypeId: project.archetypeId } : {}),
      ...(project.lookPreset ? { lookPreset: project.lookPreset } : {}),
      ...(project.worldTheme ? { worldTheme: project.worldTheme } : {}),
      ...(project.sceneAuditPolicy ? { sceneAuditPolicy: project.sceneAuditPolicy } : {}),
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 30_000,
      requiresWebGL:
        project.skeletonId === "blank" ||
        project.skeletonId === "toy-warehouse-night-race" ||
        isDrivingDemo ||
        isRunespire ||
        isFlagshipInteractive3D ||
        isLocalPlayablePilotSkeleton(project.skeletonId),
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: [
        "boot_no_errors",
        "seed_and_scene_bound",
        "start_transitions_to_playing",
        "real_input_moves_player",
        "restart_resets_state_cleanly",
        "no_horizontal_overflow",
      ],
      ...((project.skeletonId === "blank" && project.archetypeId) ||
      project.skeletonId === "toy-warehouse-night-race" ||
      isDrivingDemo ||
      isRunespire ||
      isFlagshipInteractive3D ||
      isLocalPlayablePilotSkeleton(project.skeletonId)
        ? { gameplayMode: "generic-interactive" as const }
        : {}),
      ...(project.skeletonId === "toy-warehouse-night-race" ? { experienceProbe: {
        action: "3-2-1-GO \u53d1\u8f66\u540e\u8e29\u6cb9\u95e8\u51b2\u51fa\u8d77\u8dd1\u683c",
        expected: "\u53d1\u8f66\u7eff\u706f\u4eae\u8d77\u540e\u73a9\u5bb6\u5361\u4e01\u8f66\u79bb\u5f00\u53d1\u8f66\u683c，3 \u5708\u6bd4\u8d5b\u5f00\u59cb\u8ba1\u65f6",
        desktop: [
          { type: "wait" as const, until: { condition: { metric: "countdownDone", operator: "eq" as const, value: true }, timeoutMs: 3600 } },
          { type: "key" as const, code: "ArrowUp", holdMs: 850 },
        ],
        mobile: [
          { type: "wait" as const, until: { condition: { metric: "countdownDone", operator: "eq" as const, value: true }, timeoutMs: 3600 } },
          { type: "multiTap" as const, points: [{ target: "move-forward" }], holdMs: 850 },
        ],
        metric: { name: "raceStarted", equals: true },
        settleMs: 100,
      } } : {}),
      defaultSeed: 42,
      defaultSceneId: DEFAULT_SCENE_BY_SKELETON[project.skeletonId] ?? "main",
    };
  }
}

function resolveImmutableRelativePath(
  candidate: string,
  canonicalRoot: string,
  immutableSourceFiles: ReadonlyMap<string, BuildSourceEntry>,
): string {
  const resolved = path.resolve(candidate);
  if (!isInsideDir(resolved, canonicalRoot)) {
    throw new Error(`Import path escapes immutable source snapshot root: ${candidate}`);
  }
  const baseRel = path.relative(canonicalRoot, resolved).split(path.sep).join("/");
  for (const rel of candidateModulePaths(baseRel)) {
    if (immutableSourceFiles.has(rel)) {
      return rel;
    }
  }
  throw new Error(`Cannot resolve module "${baseRel}" inside immutable source snapshot`);
}

function isInsideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function verifyInsideRootNoSymlink(filePath: string, canonicalRoot: string): Promise<string> {
  const resolved = path.resolve(filePath);
  if (!isInsideDir(resolved, canonicalRoot)) {
    throw new Error(`Import path escapes project root: ${filePath}`);
  }
  const rel = path.relative(canonicalRoot, resolved);
  let cur = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    if (!part || part === ".") continue;
    cur = path.join(cur, part);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink forbidden in import path: ${cur}`);
    }
  }
  const real = await realpath(resolved);
  if (!isInsideDir(real, canonicalRoot)) {
    throw new Error(`Resolved realpath escapes project root: ${filePath}`);
  }
  return real;
}

async function resolveExistingModulePath(
  baseCandidate: string,
  canonicalRoot: string,
  forbidSymlinks: boolean,
): Promise<string> {
  if (!isInsideDir(baseCandidate, canonicalRoot)) throw new Error("Module escaped sealed root");
  for (const c of candidateModulePaths(baseCandidate)) {
    try {
      const st = await stat(c);
      if (!st.isFile()) continue;
      if (forbidSymlinks) {
        return await verifyInsideRootNoSymlink(c, canonicalRoot);
      }
      const real = await realpath(c);
      if (!isInsideDir(real, canonicalRoot)) {
        throw new Error(`Module resolved outside allowed root: ${c}`);
      }
      return real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  throw new Error(`Cannot resolve module "${baseCandidate}" inside sealed project`);
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden for scaffold target: ${cur}`);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

function embedJsonInHtml(htmlText: string, id: "pm-editable-document" | "pm-asset-paths", value: unknown): string {
  const safeJson = JSON.stringify(value).replace(/</g, "\\u003c");
  const scriptTag = `<script id="${id}" type="application/json">${safeJson}</script>`;
  if (/<\/head>/i.test(htmlText)) {
    return htmlText.replace(/<\/head>/i, () => `  ${scriptTag}\n</head>`);
  }
  if (/<body[^>]*>/i.test(htmlText)) {
    return htmlText.replace(/<body[^>]*>/i, (match) => `${match}\n  ${scriptTag}`);
  }
  return `${scriptTag}\n${htmlText}`;
}

async function validateJsonSchema(
  absPath: string,
  relPath: string,
  schema: z.ZodTypeAny,
  issues: ValidationIssue[],
): Promise<void> {
  try {
    const raw = await readFile(absPath, "utf8");
    const parsed = JSON.parse(raw);
    const res = schema.safeParse(parsed);
    if (!res.success) {
      const seenHints = new Set<string>();
      for (const issue of res.error.issues) {
        const hint = formatCreatorJsonFileSchemaHint(relPath, issue.path);
        const includeHint = hint !== null && !seenHints.has(hint);
        if (includeHint) seenHints.add(hint);
        // Zod's literal/enum/custom diagnostics can include the original values, and
        // record paths can include caller-defined keys. The example formatter handles paths safely.
        const explanation = issue.code === "invalid_enum_value" ? `Expected one of ${issue.options.join(", ")}`
          : issue.code === "invalid_literal" ? `Expected ${JSON.stringify(issue.expected)}`
          : issue.code === "unrecognized_keys" ? "Object contains unrecognized fields"
          : issue.code === "custom" ? "Value does not satisfy a file schema constraint"
          : issue.message;
        const [first] = issue.path;
        const field = typeof first === "string" ? `${first}: ` : "";
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: `${field}${explanation}${includeHint ? ` — ${hint}` : ""}`,
          file: relPath,
        });
      }
    }
  } catch (err) {
    issues.push({
      severity: "error",
      code: "JSON_INVALID",
      message: err instanceof SyntaxError ? "Invalid JSON syntax" : "Unable to read the JSON file",
      file: relPath,
    });
  }
}

async function copyRecursiveNoSymlinks(src: string, dest: string, signal?: AbortSignal): Promise<void> {
  const relDirs: string[] = [];
  const relFiles: string[] = [];
  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden while copying: ${full}`);
      }
      const rel = path.relative(src, full).split(path.sep).join("/");
      if (st.isDirectory()) {
        relDirs.push(rel);
        await walk(full);
      } else if (st.isFile()) {
        relFiles.push(rel);
      }
    }
  }
  await walk(src);
  assertNoPortablePathCollisions(relFiles);
  await mkdir(dest, { recursive: true });
  for (const relDir of relDirs.sort()) {
    signal?.throwIfAborted();
    await mkdir(path.join(dest, relDir), { recursive: true });
  }
  await runBoundedParallel(
    relFiles,
    BUILD_IO_CONCURRENCY,
    async (rel) => {
      signal?.throwIfAborted();
      await copyFile(path.join(src, rel), path.join(dest, rel), fsConstants.COPYFILE_EXCL);
    },
    signal,
  );
}

async function runEsbuildCancellable(
  options: esbuild.BuildOptions,
  limits: RunLimits,
): Promise<esbuild.BuildResult> {
  if (limits.signal?.aborted) {
    const err = new Error("Build cancelled before start");
    err.name = "AbortError";
    throw err;
  }

  const dispose = async (context: esbuild.BuildContext): Promise<void> => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        context.dispose().catch(() => {}),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };

  let ctx: esbuild.BuildContext | null = null;
  let cancelled = false;
  let timedOut = false;
  let rejectInterrupt!: (err: Error) => void;
  const interruptPromise = new Promise<never>((_resolve, reject) => {
    rejectInterrupt = reject;
  });
  interruptPromise.catch(() => {});

  const makeAbort = () => {
    const err = new Error("Build cancelled by AbortSignal");
    err.name = "AbortError";
    return err;
  };
  const makeTimeout = () => new Error(`Operation timed out after ${limits.timeoutMs}ms`);

  const onAbort = () => {
    cancelled = true;
    void ctx?.cancel().catch(() => {});
    rejectInterrupt(makeAbort());
  };

  limits.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    void ctx?.cancel().catch(() => {});
    rejectInterrupt(makeTimeout());
  }, limits.timeoutMs);

  let contextPromise: Promise<esbuild.BuildContext> | null = null;
  try {
    contextPromise = esbuild.context(options);
    contextPromise.catch(() => {});
    ctx = await Promise.race([contextPromise, interruptPromise]);
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();

    const rebuildPromise = ctx.rebuild();
    rebuildPromise.catch(() => {});
    const result = await Promise.race([rebuildPromise, interruptPromise]);
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();
    return result;
  } catch (err) {
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();
    throw err;
  } finally {
    clearTimeout(timer);
    limits.signal?.removeEventListener("abort", onAbort);
    if (ctx) {
      await dispose(ctx);
    } else if (contextPromise) {
      const cleanup = contextPromise.then(dispose).catch(() => {});
      let disposeTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          cleanup,
          new Promise<void>((resolve) => {
            disposeTimer = setTimeout(resolve, 500);
            disposeTimer.unref?.();
          }),
        ]);
      } finally {
        if (disposeTimer) clearTimeout(disposeTimer);
      }
    }
  }
}

interface Three3DBuildContext {
  readonly outDir: string;
  readonly canonicalStaging: string;
  readonly canonicalOutDir: string;
  readonly assetsOut: string;
  readonly canonicalThree: string;
  readonly canonicalSdkRoot: string | null;
  readonly canonicalRuntimeRoot: string | null;
  readonly immutableSourceFiles: ReadonlyMap<string, BuildSourceEntry>;
  readonly builtFromSourceRev: string;
  readonly writtenOutputs: Awaited<ReturnType<typeof captureBuildSourceSinglePass>>["writtenOutputs"];
  readonly project: WebProject;
  readonly modules: ReadonlyMap<string, ReviewedModule>;
  readonly indexHtml: BuildSourceEntry;
  readonly styleCss: BuildSourceEntry | undefined;
}

const PLAY_ALLOWED_EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ktx2": "image/ktx2",
  ".svg": "image/svg+xml",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".u8z": "application/octet-stream",
  ".hdr": "application/octet-stream",
  ".exr": "application/octet-stream",
};

const PLAY_COMPRESSIBLE_TEXT_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".txt",
  ".svg",
  ".gltf",
]);

const PLAY_AUDIO_EXTENSIONS = new Set([".ogg", ".mp3", ".flac", ".m4a", ".webm", ".wav"]);
const PLAY_LONG_AUDIO_THRESHOLD_BYTES = 256 * 1024;
const PLAY_PRIVATE_ROOT_RE = /(?:^|[\s/])(?:tenant\/[^/]+\/(?:cas|manifest)|staging)\//i;
const PLAY_EXTERNAL_URL_RE = /(?:^|[\s/])(?:https?:|ftp:|file:|data:|javascript:|blob:|\/\/)/i;
const PLAY_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/;

const PlaySafePathSchema = z.string().refine((relPath) => {
  if (PLAY_PRIVATE_ROOT_RE.test(relPath) || PLAY_EXTERNAL_URL_RE.test(relPath)) return false;
  if (relPath.length > 240 || relPath.split("/").length > 8) return false;
  try {
    return assertSafeRelativePosixPath(relPath) === relPath;
  } catch {
    return false;
  }
}, "Unsafe relative play artifact path");

const PlayVersionSchema = z.string().regex(PLAY_VERSION_RE).refine(
  (value) => !PLAY_EXTERNAL_URL_RE.test(value),
  "External URLs are forbidden in version strings",
);

const PlayStageValueSchema = z.enum(["first_paint", "first_interactive", "next_segment", "high_detail"]);
const PlayCountSchema = z.number().int().nonnegative().safe();
const PlayFractionSchema = z.number().min(0).max(1);

const PlaySharedRuntimeSchema = z.object({
  version: PlayVersionSchema,
  digest: PlayDigestSchema,
  dependencyLock: PlayDigestSchema,
  singleton: z.boolean(),
  fallback: PlaySafePathSchema,
}).strict();

const PlayManifestFileSchema = z.object({
  path: PlaySafePathSchema,
  digest: PlayDigestSchema,
  bytes: PlayCountSchema,
  mime: z.string().min(1).max(96).regex(/^[ -~]+$/),
  estimatedTransferBytes: PlayCountSchema,
  stage: PlayStageValueSchema,
  alternatives: z.array(PlaySafePathSchema).max(8).optional(),
}).strict();

const PlayManifestOutputSchema = z.object({
  releaseId: PlayReleaseIdSchema,
  artifactDigest: PlayDigestSchema,
  contractVersion: z.literal(VOXA_PLAY_VERSION),
  ...PlayDeclarationsSchema.shape,
  schemaVersion: z.literal(1),
  projectId: PlayIdSchema.nullable(),
  entry: PlaySafePathSchema,
  engine: z.enum(["phaser-2d", "three-3d"]),
  runtimeVersion: PlayVersionSchema,
  splash: z.object({
    poster: z.object({
      digest: PlayDigestSchema,
      extension: z.enum(["jpg", "webp", "png"]),
    }).strict(),
    recordingDigest: PlayDigestSchema.optional(),
    aspectRatio: z.number().positive().finite(),
    focalPoint: z.object({
      x: PlayFractionSchema,
      y: PlayFractionSchema,
    }).strict(),
    scene: z.string().min(1).max(128),
    startCondition: z.enum(["title", "verified_instant"]),
    firstInteractiveBytes: PlayCountSchema,
  }).strict(),
  files: z.array(PlayManifestFileSchema).min(1).max(PLAY_TRANSFER_BUDGET_BYTES.maxFilesPerRelease),
  sharedRuntime: PlaySharedRuntimeSchema.optional(),
  remix: z.object({
    allowed: z.boolean(),
    editableSnapshot: z.boolean(),
    sourceReleaseId: PlayReleaseIdSchema.optional(),
    attribution: z.string().max(180).refine((value) => !PLAY_PRIVATE_ROOT_RE.test(value)).optional(),
  }).strict(),
}).strict().refine((manifest) => {
  const pathSet = new Set(manifest.files.map((item) => item.path));
  const lowerSet = new Set(manifest.files.map((item) => item.path.toLowerCase()));
  const totalBytes = manifest.files.reduce((sum, item) => sum + item.bytes, 0);
  return (
    pathSet.size === manifest.files.length &&
    lowerSet.size === manifest.files.length &&
    totalBytes > 0 &&
    totalBytes <= PLAY_TRANSFER_BUDGET_BYTES.maxTotalBytes &&
    manifest.files.every((item) => item.bytes <= PLAY_TRANSFER_BUDGET_BYTES.maxSingleFileBytes) &&
    manifest.files.some((item) => item.path === manifest.entry && item.stage === "first_paint" && item.bytes > 0) &&
    (!manifest.sharedRuntime || pathSet.has(manifest.sharedRuntime.fallback)) &&
    manifest.files.every(
      (item) => !item.alternatives || item.alternatives.every((alt) => alt !== item.path && pathSet.has(alt)),
    )
  );
}, "Invalid PlayManifest file graph or limits");

/**
 * Classifies a sealed build output file into a staged loading group without
 * hardcoding game IDs. Entry HTML is always forced into `first_paint`.
 */
export function classifyPlayFileStage(
  relPath: string,
  entryPath: string,
  rawBytes: number,
  options?: {
    readonly entryLinkedPaths?: ReadonlySet<string>;
    readonly stageOverrides?: Readonly<Record<string, PlayManifestStage>>;
  },
): PlayManifestStage {
  if (relPath === entryPath) return "first_paint";
  const override = options?.stageOverrides?.[relPath];
  if (override) return override;

  const lower = relPath.toLowerCase();
  const ext = path.posix.extname(lower);
  if (
    relPath === "assets/main.js" ||
    relPath === "assets/style.css" ||
    options?.entryLinkedPaths?.has(relPath)
  ) {
    return "first_paint";
  }

  if (
    ext === ".hdr" ||
    ext === ".exr" ||
    /(?:^|\/)(?:hdri|envmap|envmaps|lightmap|lightmaps|high[-_]?detail|lod0)(?:\/|$)/.test(lower) ||
    /(?:^|[/_-])(?:4k|2k|uhd|high[-_]?res|high[-_]?detail|lod0)\.[a-z0-9]+$/.test(lower)
  ) {
    return "high_detail";
  }

  if (
    /(?:^|\/)(?:kart-fleet|opponents?|rivals?|fleet|next[-_]?segment|bgm|music|soundtrack|ambient)(?:\/|$)/.test(lower) ||
    /(?:^|[/_-])(?:boss|titan-boss|upgrade|relic|card-frame|stage[-_]?(?:[2-9]|\d{2,})|level[-_]?(?:[2-9]|\d{2,})|bgm|music)/.test(lower) ||
    (PLAY_AUDIO_EXTENSIONS.has(ext) && rawBytes > PLAY_LONG_AUDIO_THRESHOLD_BYTES)
  ) {
    return "next_segment";
  }

  return "first_interactive";
}

/**
 * Evaluates instant-play transfer budgets across all stages. Exceeding fast or
 * enhanced instant-play budgets flags the build as `heavy` without ever blocking
 * ordinary author publishing.
 */
export function evaluatePlayTransferBudget(
  files: readonly PlayManifestFileEntry[],
): PlayTransferBudgetReport {
  let entryTransferBytes = 0;
  let firstPaintTransferBytes = 0;
  let firstInteractiveOnlyBytes = 0;
  let nextSegmentTransferBytes = 0;
  let highDetailTransferBytes = 0;
  let totalRawBytes = 0;
  let totalEstimatedTransferBytes = 0;

  for (const file of files) {
    totalRawBytes += file.bytes;
    totalEstimatedTransferBytes += file.estimatedTransferBytes;
    const ext = path.posix.extname(file.path).toLowerCase();
    if (file.stage === "first_paint") {
      firstPaintTransferBytes += file.estimatedTransferBytes;
      if (ext === ".html" || ext === ".js" || ext === ".mjs" || ext === ".css") {
        entryTransferBytes += file.estimatedTransferBytes;
      }
    } else if (file.stage === "first_interactive") {
      firstInteractiveOnlyBytes += file.estimatedTransferBytes;
    } else if (file.stage === "next_segment") {
      nextSegmentTransferBytes += file.estimatedTransferBytes;
    } else {
      highDetailTransferBytes += file.estimatedTransferBytes;
    }
  }

  const firstInteractiveTransferBytes = firstPaintTransferBytes + firstInteractiveOnlyBytes;
  const tier: PlayTransferTier =
    firstInteractiveTransferBytes <= PLAY_TRANSFER_BUDGET_BYTES.fastTierMaxBytes
      ? "fast"
      : firstInteractiveTransferBytes <= PLAY_TRANSFER_BUDGET_BYTES.enhancedTierMaxBytes
        ? "enhanced"
        : "heavy";
  const exceedsInstantPlayBudget = tier === "heavy";
  const exceedsEntryTarget = entryTransferBytes > PLAY_TRANSFER_BUDGET_BYTES.entryTargetBytes;
  const warnings: string[] = [];

  if (exceedsEntryTarget) {
    warnings.push(
      `Entry transfer estimate (${entryTransferBytes} B) exceeds 400 KiB advisory instant-play target (${PLAY_TRANSFER_BUDGET_BYTES.entryTargetBytes} B); ordinary publishing remains allowed.`,
    );
  }
  if (exceedsInstantPlayBudget) {
    warnings.push(
      `First-interactive transfer estimate (${firstInteractiveTransferBytes} B) exceeds 1.5 MiB enhanced instant-play budget (${PLAY_TRANSFER_BUDGET_BYTES.enhancedTierMaxBytes} B); flagged as heavy without blocking ordinary publish.`,
    );
  }

  return {
    tier,
    entryTransferBytes,
    firstPaintTransferBytes,
    firstInteractiveTransferBytes,
    nextSegmentTransferBytes,
    highDetailTransferBytes,
    totalRawBytes,
    totalEstimatedTransferBytes,
    exceedsInstantPlayBudget,
    exceedsEntryTarget,
    warnings,
    thresholds: {
      entryTargetBytes: PLAY_TRANSFER_BUDGET_BYTES.entryTargetBytes,
      fastTierMaxBytes: PLAY_TRANSFER_BUDGET_BYTES.fastTierMaxBytes,
      enhancedTierMaxBytes: PLAY_TRANSFER_BUDGET_BYTES.enhancedTierMaxBytes,
    },
  };
}

/**
 * Computes the detached SHA-256 digest of a validated PlayManifest using canonical JSON,
 * strictly outside any self-referential hash field inside the manifest itself.
 */
export function computePlayManifestDigest(manifest: PlayManifestOutput): string {
  const validated = PlayManifestOutputSchema.parse(manifest);
  return sha256Hex(canonicalJson(validated));
}

function extractEntryLinkedAssetPaths(htmlText: string): Set<string> {
  const linked = new Set<string>();
  const attrRe = /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(htmlText)) !== null) {
    const raw = match[1]?.trim() ?? "";
    if (!raw || raw.startsWith("data:") || PLAY_EXTERNAL_URL_RE.test(raw)) continue;
    const normalized = raw.replace(/^\.\//, "");
    if (/^assets\/[A-Za-z0-9._/@-]+$/.test(normalized)) {
      linked.add(normalized);
    }
  }
  return linked;
}

function detectOrientationFromHtml(htmlText: string): "portrait" | "responsive" | "landscape" {
  const metaRe = /<meta\b[^>]*\bname\s*=\s*["']pressmake-orientation["'][^>]*\bcontent\s*=\s*["'](landscape|portrait)["'][^>]*>/i;
  const reverseMetaRe = /<meta\b[^>]*\bcontent\s*=\s*["'](landscape|portrait)["'][^>]*\bname\s*=\s*["']pressmake-orientation["'][^>]*>/i;
  const attrRe = /\bdata-pressmake-orientation\s*=\s*["'](landscape|portrait)["']/i;
  const match = metaRe.exec(htmlText) ?? reverseMetaRe.exec(htmlText) ?? attrRe.exec(htmlText);
  const value = match?.[1]?.toLowerCase();
  if (value === "landscape" || value === "portrait") return value;
  return "responsive";
}

function selectPosterFromSealedFiles(
  files: readonly PlayManifestFileEntry[],
  artifactDigest: string,
): { readonly digest: string; readonly extension: "jpg" | "webp" | "png" } {
  const imageExt = (p: string): "jpg" | "webp" | "png" | null => {
    const ext = path.posix.extname(p).toLowerCase();
    if (ext === ".webp") return "webp";
    if (ext === ".png") return "png";
    if (ext === ".jpg" || ext === ".jpeg") return "jpg";
    return null;
  };
  const candidates = files
    .map((file) => ({ file, extension: imageExt(file.path) }))
    .filter((item): item is { file: PlayManifestFileEntry; extension: "jpg" | "webp" | "png" } => item.extension !== null);

  const preferred =
    candidates.find((item) => /(?:^|\/)(?:poster|cover|title-backdrop|splash)\.[a-z0-9]+$/i.test(item.file.path)) ??
    candidates.find((item) => /(?:bg|backdrop|title)/i.test(item.file.path)) ??
    candidates[0];
  if (preferred) {
    return { digest: preferred.file.digest, extension: preferred.extension };
  }
  return {
    digest: sha256Hex(`play-poster:${artifactDigest}`),
    extension: "webp",
  };
}

function trimExperienceLabel(input: string | undefined, fallback: string): string {
  const cleaned = (input ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length <= 240 ? cleaned : `${cleaned.slice(0, 237)}...`;
}

function deriveReleaseId(options: { readonly releaseId?: string; readonly buildId?: string; readonly artifactDigest: string }): string {
  if (options.releaseId !== undefined) {
    return PlayReleaseIdSchema.parse(options.releaseId);
  }
  if (options.buildId) {
    const normalized = options.buildId.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (normalized.length >= 12 && normalized.length <= 32) {
      return PlayReleaseIdSchema.parse(normalized);
    }
  }
  return PlayReleaseIdSchema.parse(`b${options.artifactDigest.slice(0, 15)}`);
}

/**
 * Builds a validated staged PlayManifest package directly from a real sealed
 * BuiltArtifact on disk, verifying every file digest and byte length.
 */
export async function buildStagedPlayManifest(
  artifact: BuiltArtifact,
  options: PlayManifestBuildOptions & {
    readonly engine: "phaser-2d" | "three-3d";
    readonly runtimeVersion: string;
  },
): Promise<PlayManifestPackage> {
  const canonicalOutDir = await realpath(artifact.outDir);
  const brotliQuality = Math.min(11, Math.max(0, Math.round(options.brotliQuality ?? 6)));
  const sealedFiles = artifact.manifest.files;
  if (sealedFiles.length === 0) {
    throw new Error("Cannot build PlayManifest from an empty artifact");
  }
  if (sealedFiles.length > PLAY_TRANSFER_BUDGET_BYTES.maxFilesPerRelease) {
    throw new Error(
      `Artifact has ${sealedFiles.length} files, exceeding max ${PLAY_TRANSFER_BUDGET_BYTES.maxFilesPerRelease}`,
    );
  }

  const entryRecord = sealedFiles.find((file) => file.path === artifact.manifest.entry);
  if (!entryRecord) {
    throw new Error(`Sealed artifact missing entry file: ${artifact.manifest.entry}`);
  }
  const entryAbsPath = await verifyInsideRootNoSymlink(
    path.join(canonicalOutDir, entryRecord.path),
    canonicalOutDir,
  );
  const entryBytes = await readFile(entryAbsPath);
  if (entryBytes.byteLength !== entryRecord.bytes || sha256Hex(entryBytes) !== entryRecord.sha256Hex) {
    throw new Error(`Sealed entry file failed integrity verification: ${entryRecord.path}`);
  }
  const entryHtmlText = entryBytes.toString("utf8");
  const entryLinkedPaths = extractEntryLinkedAssetPaths(entryHtmlText);

  const manifestFiles: PlayManifestFileEntry[] = [];
  const fileMetrics: PlayFileCompressionMetric[] = [];
  const validPathSet = new Set(sealedFiles.map((file) => file.path));

  for (const sealed of sealedFiles) {
    const safePath = assertSafeRelativePosixPath(sealed.path);
    if (PLAY_PRIVATE_ROOT_RE.test(safePath)) {
      throw new Error(`Private storage root forbidden in PlayManifest file path: ${safePath}`);
    }
    const ext = path.posix.extname(safePath).toLowerCase();
    const allowedMime = PLAY_ALLOWED_EXTENSION_MIME_MAP[ext];
    if (!allowedMime) {
      throw new Error(`Disallowed file extension for PlayManifest: ${safePath}`);
    }
    if (sealed.contentType.trim().toLowerCase() !== allowedMime.toLowerCase()) {
      throw new Error(
        `MIME mismatch for ${safePath}: expected "${allowedMime}", got "${sealed.contentType}"`,
      );
    }

    const absFile = await verifyInsideRootNoSymlink(path.join(canonicalOutDir, safePath), canonicalOutDir);
    const rawBytesBuffer = safePath === entryRecord.path ? entryBytes : await readFile(absFile);
    if (rawBytesBuffer.byteLength !== sealed.bytes) {
      throw new Error(`Sealed file byte length mismatch for ${safePath}: expected ${sealed.bytes}, got ${rawBytesBuffer.byteLength}`);
    }
    const actualDigest = sha256Hex(rawBytesBuffer);
    if (actualDigest !== sealed.sha256Hex) {
      throw new Error(`Sealed file SHA-256 mismatch for ${safePath}`);
    }

    const compressible = PLAY_COMPRESSIBLE_TEXT_EXTENSIONS.has(ext);
    const brotliBytes = compressible
      ? Math.min(
          brotliCompressSync(rawBytesBuffer, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality },
          }).byteLength,
          sealed.bytes,
        )
      : sealed.bytes;
    const gzipBytes = compressible
      ? Math.min(gzipSync(rawBytesBuffer, { level: 6 }).byteLength, sealed.bytes)
      : sealed.bytes;
    const estimatedTransferBytes = brotliBytes;
    const stage = classifyPlayFileStage(safePath, artifact.manifest.entry, sealed.bytes, {
      entryLinkedPaths,
      ...(options.stageOverrides ? { stageOverrides: options.stageOverrides } : {}),
    });

    const rawAlternatives = options.fileAlternatives?.[safePath];
    let alternatives: string[] | undefined;
    if (rawAlternatives && rawAlternatives.length > 0) {
      alternatives = rawAlternatives.map((alt) => {
        const cleanAlt = assertSafeRelativePosixPath(alt);
        if (cleanAlt === safePath || !validPathSet.has(cleanAlt)) {
          throw new Error(`Invalid file alternative "${alt}" for ${safePath}`);
        }
        return cleanAlt;
      });
    }

    manifestFiles.push({
      path: safePath,
      digest: sealed.sha256Hex,
      bytes: sealed.bytes,
      mime: allowedMime,
      estimatedTransferBytes,
      stage,
      ...(alternatives ? { alternatives } : {}),
    });
    fileMetrics.push({
      path: safePath,
      rawBytes: sealed.bytes,
      brotliBytes,
      gzipBytes,
      estimatedTransferBytes,
      compressible,
    });
  }

  let designConstraints: z.infer<typeof DesignConstraintsSchema> | null = null;
  if (options.designConstraintsPath) {
    // Bundle and package the same declarations without executing project code.
    const file = path.join(path.dirname(options.designConstraintsPath), "src", "voxa-play.json");
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info) {
      if (!info.isFile() || info.size > 8192) throw new Error("Invalid Play declarations");
      const declared = PlayDeclarationsSchema.parse(JSON.parse(await readFile(file, "utf8")));
      options = { ...options, declarations: { ...declared, ...options.declarations } };
    }
    try {
      const st = await lstat(options.designConstraintsPath!);
      if (st.isFile() && !st.isSymbolicLink()) {
        const parsed = DesignConstraintsSchema.safeParse(
          JSON.parse(await readFile(options.designConstraintsPath!, "utf8")),
        );
        if (parsed.success) designConstraints = parsed.data;
      }
    } catch {
      // Optional metadata; omit cleanly if unavailable.
    }
  }

  const budget = evaluatePlayTransferBudget(manifestFiles);
  const detectedViewportMode = detectOrientationFromHtml(entryHtmlText);
  const viewportMode = options.declarations?.viewportMode ?? detectedViewportMode;
  const defaultMinViewport =
    viewportMode === "landscape"
      ? { width: 844, height: 390 }
      : viewportMode === "portrait"
        ? { width: 390, height: 640 }
        : { width: 390, height: 390 };
  const isPhaser = options.engine === "phaser-2d";
  const hasMultiTouch = /(?:virtual-stick|touch-pad|touch-actions|touch-controls)/i.test(entryHtmlText);
  const defaultInputCapabilities: PlayDeclarations["inputCapabilities"] = [
    {
      devices: ["touch"],
      touchPoints: isPhaser ? (hasMultiTouch ? 2 : 1) : 2,
      gestures: isPhaser ? (hasMultiTouch ? ["tap", "drag"] : ["tap"]) : ["tap", "drag"],
    },
    {
      devices: ["keyboard", "pointer"],
      touchPoints: 0,
      gestures: [],
    },
  ];
  const defaultMemoryRisk: "low" | "medium" | "high" =
    budget.totalRawBytes >= 4 * 1024 * 1024
      ? "high"
      : budget.totalRawBytes >= 512 * 1024
        ? "medium"
        : "low";
  const defaultGraphics: PlayDeclarations["graphics"] = {
    backend: isPhaser ? "webgl" : "webgl2",
    memoryRisk: defaultMemoryRisk,
  };
  const defaultExperience: PlayDeclarations["experience"] = {
    start: "Press Start on the title screen",
    coreAction: trimExperienceLabel(designConstraints?.coreLoop, "Control the primary game action"),
    observableResult: trimExperienceLabel(designConstraints?.coreFantasy, "Game state responds visibly to player input"),
    restart: "Restart the same sealed release cleanly",
  };

  const declarations = PlayDeclarationsSchema.parse({
    viewportMode,
    minViewport: options.declarations?.minViewport ?? defaultMinViewport,
    safeArea: options.declarations?.safeArea ?? true,
    fit: options.declarations?.fit ?? "contain",
    inputCapabilities: options.declarations?.inputCapabilities ?? defaultInputCapabilities,
    graphics: options.declarations?.graphics ?? defaultGraphics,
    audio: options.declarations?.audio ?? { required: false, supportsMute: true },
    requiredFeatures: options.declarations?.requiredFeatures ?? [],
    lifecycle: options.declarations?.lifecycle ?? {
      version: VOXA_PLAY_VERSION,
      pause: true,
      resume: true,
      teardown: true,
      timeoutMs: 5000,
    },
    replay: options.declarations?.replay ?? { mode: "cold_restart" },
    experience: options.declarations?.experience ?? defaultExperience,
  });

  if (options.sharedRuntime !== undefined) {
    const parsedShared = PlaySharedRuntimeSchema.parse(options.sharedRuntime);
    if (!validPathSet.has(parsedShared.fallback)) {
      throw new Error(`sharedRuntime.fallback "${parsedShared.fallback}" must exist in sealed files[]`);
    }
  }

  const releaseId = deriveReleaseId({
    ...(options.releaseId !== undefined ? { releaseId: options.releaseId } : {}),
    ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
    artifactDigest: artifact.artifactDigestHex,
  });
  const poster = options.poster ?? selectPosterFromSealedFiles(manifestFiles, artifact.artifactDigestHex);
  const aspectRatio = options.aspectRatio ?? (viewportMode === "portrait" ? 9 / 16 : 16 / 9);
  const remix: PlayManifestRemixConfig = {
    allowed: options.remix?.allowed ?? false,
    editableSnapshot: options.remix?.editableSnapshot ?? false,
    ...(options.remix?.sourceReleaseId !== undefined ? { sourceReleaseId: options.remix.sourceReleaseId } : {}),
    ...(options.remix?.attribution !== undefined ? { attribution: options.remix.attribution } : {}),
  };

  const rawManifest: PlayManifestOutput = {
    schemaVersion: 1,
    releaseId,
    projectId: options.projectId ?? null,
    artifactDigest: artifact.artifactDigestHex,
    entry: artifact.manifest.entry,
    engine: options.engine,
    runtimeVersion: options.runtimeVersion,
    contractVersion: VOXA_PLAY_VERSION,
    ...declarations,
    splash: {
      poster,
      ...(options.recordingDigest !== undefined ? { recordingDigest: options.recordingDigest } : {}),
      aspectRatio,
      focalPoint: options.focalPoint ?? { x: 0.5, y: 0.5 },
      scene: options.scene ?? "title",
      startCondition: options.startCondition ?? "title",
      firstInteractiveBytes: budget.firstInteractiveTransferBytes,
    },
    files: manifestFiles,
    ...(options.sharedRuntime !== undefined ? { sharedRuntime: options.sharedRuntime } : {}),
    remix,
  };

  const manifest = PlayManifestOutputSchema.parse(rawManifest) as PlayManifestOutput;
  const manifestDigest = computePlayManifestDigest(manifest);

  return {
    manifest,
    manifestDigest,
    ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
    budget,
    fileMetrics,
  };
}
