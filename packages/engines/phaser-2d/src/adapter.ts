import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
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
  MOBILE_ANTI_ZOOM_GUARD_JS,
  PersistedEditableDocumentSchema,
  STUDIO_ENGINE_CATALOG,
  DesignConstraintsSchema,
  formatCreatorJsonFileSchemaHint,
  GameConfigSchema,
  hardenGameHtmlForMobilePlay,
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
  normalizeAndHashManifest,
  computeTrackedSourceDigest,
  listTrackedSourceFiles,
  sha256FileStreaming,
  sha256Hex,
  captureBuildSourceSinglePass,
  captureBuildSource,
  upgradeTemplateAssetConsumers,
  installedSlotConsumerContracts,
  assertNoPortablePathCollisions,
  listCapturedBuildOutputs,
  runBoundedParallel,
  writeFileExclusiveTracked,
  readVerifiedBuildSource,
  type BuildSourceEntry,
} from "@pressmake/protocol/node";

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** When running inside packaged Electron ASAR, prefer unpacked resources for templates, skills & phaser. */
const PKG_ROOT = RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
  ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
  : RAW_PKG_ROOT;
const DEFAULT_TEMPLATES_DIR = path.join(PKG_ROOT, "templates");
const DEFAULT_SKILLS_DIR = path.join(PKG_ROOT, "skills");
const DEFAULT_ENGINE_NODE_MODULES = path.join(PKG_ROOT, "node_modules");

export interface Phaser2DEngineOptions {
  templatesDir?: string;
  skillsDir?: string;
  nodeModulesDir?: string;
  /** Trusted offline grants for this adapter instance. Never read from project files. */
  approvedDependencies?: readonly ReviewedModule[];
  dependencyRevocation?: AbortSignal;
}

export type PlayManifestStage = "first_paint" | "first_interactive" | "next_segment" | "high_detail";
export type PlayTransferTier = "fast" | "enhanced" | "heavy";

// Local/desktop builds do not enforce artificial 15 MiB single-file or 100 MiB total caps.
// Cloud web publishing enforces its own transport limits separately via @pressmake/cloud-contract.
export const PLAY_TRANSFER_BUDGET_BYTES = Object.freeze({
  entryTargetBytes: 400 * 1024,
  fastTierMaxBytes: 768 * 1024,
  enhancedTierMaxBytes: 1536 * 1024,
  maxSingleFileBytes: Number.MAX_SAFE_INTEGER,
  maxTotalBytes: Number.MAX_SAFE_INTEGER,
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

export interface Phaser2DPreviewBuildOptions {
  readonly minify?: boolean;
}

export interface Phaser2DPreviewBuildArtifact {
  readonly kind: "preview";
  readonly official: false;
  readonly semanticCheck: "pending";
  readonly minified: boolean;
  readonly artifact: BuiltArtifact;
  readonly compilerVersion: string;
  readonly runtimePackVersion: string;
}

export interface Phaser2DCompileWithPlayManifestResult extends EngineCompileResult {
  readonly playManifestPackage?: PlayManifestPackage;
}

const ALLOWED_SKELETONS = new Set(["blank", "pixel-dash", "gate-rush"]);
const DEFAULT_SCENE_BY_SKELETON: Record<string, string> = {
  blank: "main",
  "pixel-dash": "rooftop-run",
  "gate-rush": "gate-highway",
};
const GAME_SDK_PACKAGE = "@pressmake/game-sdk";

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
const GAME_SDK_IMPORTS = new Set([
  GAME_SDK_PACKAGE,
  `${GAME_SDK_PACKAGE}/multiplayer`,
  `${GAME_SDK_PACKAGE}/testing`,
  `${GAME_SDK_PACKAGE}/ui-surface`,
  `${GAME_SDK_PACKAGE}/recent-play`,
  `${GAME_SDK_PACKAGE}/voxa-play`,
]);
const ENGINE_RUNTIME_DIST_BY_IMPORT: Readonly<Record<string, string>> = {
  "@pressmake/engine-phaser-2d/combat-feel": path.join("dist", "combat-feel-2d.js"),
  "@pressmake/engine-phaser-2d/campaign-kit": path.join("dist", "campaign-kit.js"),
};
const ENGINE_RUNTIME_IMPORTS = new Set(Object.keys(ENGINE_RUNTIME_DIST_BY_IMPORT));
const RESERVED_STATIC_ASSET_NAMES_LOWER = new Set(["main.js", "style.css"]);
const NON_RUNTIME_STATIC_ASSET_DOC_EXTENSIONS = new Set([".md", ".markdown"]);

function isNonRuntimeStaticAssetDoc(relativePath: string): boolean {
  const ext = path.posix.extname(relativePath).toLowerCase();
  return NON_RUNTIME_STATIC_ASSET_DOC_EXTENSIONS.has(ext);
}
const PHASER_SHIM_NAMESPACE = "pressmake-phaser-shim";
const PHASER_RAW_IMPORT = "__pressmake_raw_phaser__";
const PHASER_DIST_RUNTIME = /^dist\/phaser(?:-arcade-physics|-ie9)?(?:\.esm)?(?:\.min)?\.js$/;
const PHASER_RUNTIME_SHIM_SOURCE = `function allowsUnactivatedFocus(win) {
  const policy = win.document.permissionsPolicy ?? win.document.featurePolicy;
  const feature = "focus-without-user-activation";
  if (policy?.features().includes(feature)) {
    return policy.allowsFeature(feature);
  }
  // Older browsers may not expose this policy. Keep ordinary same-origin embeds working.
  const frame = win.frameElement;
  return win.top === win || Boolean(frame && !frame.hasAttribute("sandbox"));
}

const gameProto = Phaser && Phaser.Game && Phaser.Game.prototype;
const origBoot = gameProto && gameProto.boot;
if (typeof origBoot === "function" && !origBoot.__pmSafeFocusGuarded) {
  const safeBoot = function pressmakeSafeBoot() {
    const win = typeof window !== "undefined" ? window : undefined;
    if (!win || !this.config.autoFocus || allowsUnactivatedFocus(win)) {
      return origBoot.apply(this, arguments);
    }

    // The input managers snapshot autoFocus at boot, and VisibilityHandler reads it at start.
    this.config.autoFocus = false;
    const result = origBoot.apply(this, arguments);

    // Phaser may route input to elements other than its canvas. Touch activation starts on release.
    const mouseTarget = this.input.mouse?.target;
    const touchTarget = this.input.touch?.target;
    const tryUserActivatedFocus = () => {
      if (win.navigator.userActivation?.isActive && !win.document.hasFocus()) {
        win.focus();
      }
    };
    const listenerOptions = { capture: true, passive: true };
    mouseTarget?.addEventListener("mousedown", tryUserActivatedFocus, listenerOptions);
    touchTarget?.addEventListener("touchend", tryUserActivatedFocus, listenerOptions);
    this.events.once("destroy", () => {
      mouseTarget?.removeEventListener("mousedown", tryUserActivatedFocus, listenerOptions);
      touchTarget?.removeEventListener("touchend", tryUserActivatedFocus, listenerOptions);
    });
    return result;
  };
  safeBoot.__pmSafeFocusGuarded = true;
  gameProto.boot = safeBoot;
}

const scaleProto = Phaser?.Scale?.ScaleManager?.prototype;
const bootScale = scaleProto?.boot;
if (typeof bootScale === "function" && !bootScale.__pmParentSync) {
  const boot = function () {
    if (this.parent && this.scaleMode !== Phaser.Scale.NONE) {
      // Phaser 3.90 measures the parent at the end of refresh, hiding the change
      // from the next frame. Read it first for both rotation and explicit refresh.
      const refresh = this.refresh;
      this.refresh = function () {
        this.getParentBounds();
        return refresh.apply(this, arguments);
      };
      // An embedded stage can resize without a window event. Let Phaser handle
      // the change on its next step, including centering and input transforms.
      if (typeof ResizeObserver === "function") {
        const observer = new ResizeObserver(() => { this.dirty = true; });
        observer.observe(this.parent);
        this.game.events.once("destroy", () => observer.disconnect());
      }
    }
    return bootScale.apply(this, arguments);
  };
  boot.__pmParentSync = true;
  scaleProto.boot = boot;
}
`;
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

const REQUIRED_FILES = [
  "index.html",
  "src/main.ts",
  "src/style.css",
  "src/config.json",
  "design-constraints.json",
  "src/assets.manifest.json",
] as const;

/**
 * Restricts esbuild module resolution strictly to:
 * 1) Relative source files inside the canonical build/workspace root (rejecting symlinks & escapes!)
 * 2) Explicitly whitelisted engine runtime packages (`phaser`) inside the adapter's fixed node_modules!
 * When the source index is supplied, each loaded module's bytes must match its captured digest.
 */
function createConstrainedResolverPlugin(
  canonicalSourceRoot: string,
  canonicalPhaserRoot: string,
  engineNodeModulesDir: string,
  canonicalSdkRoot: string | null,
  canonicalRuntimeFiles: ReadonlyMap<string, string>,
  resolveBaseDir: string,
  immutableSourceFiles?: ReadonlyMap<string, BuildSourceEntry>,
): esbuild.Plugin {
  let realEngineNmPromise: Promise<string> | undefined;
  return {
    name: "pressmake-constrained-resolver",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if ((args.pluginData as { __pmInternalResolve?: boolean } | undefined)?.__pmInternalResolve) {
          return null;
        }
        if (args.namespace === PHASER_SHIM_NAMESPACE && args.path === PHASER_RAW_IMPORT) {
          const rawTarget = (args.pluginData as { __pmRawPhaserTarget?: unknown } | undefined)?.__pmRawPhaserTarget;
          if (typeof rawTarget !== "string" || !isInsideDir(rawTarget, canonicalPhaserRoot)) {
            return { errors: [{ text: "Invalid raw Phaser shim target" }] };
          }
          return { path: rawTarget };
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

        // Allow Phaser's own internal relative imports strictly within canonicalPhaserRoot
        if (args.resolveDir && isInsideDir(args.resolveDir, canonicalPhaserRoot)) {
          if (args.path.startsWith(".") || args.path.startsWith("/")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            const resolved = await resolveExistingModulePath(candidate, canonicalPhaserRoot, false);
            return { path: resolved };
          }
          const realEngineNm = await (realEngineNmPromise ??= realpath(engineNodeModulesDir));
          const result = await build.resolve(args.path, {
            resolveDir: args.resolveDir,
            kind: args.kind,
            pluginData: { __pmInternalResolve: true },
          });
          if (result.errors.length > 0) return { errors: result.errors };
          const realTarget = await realpath(result.path);
          if (!isInsideDir(realTarget, realEngineNm)) {
            return {
              errors: [{ text: `Phaser internal import escaped engine node_modules: ${args.path}` }],
            };
          }
          return { path: realTarget };
        }

        // From user source files: strictly forbid node:* and absolute paths
        if (args.path.startsWith("node:") || path.isAbsolute(args.path)) {
          return {
            errors: [{ text: `Forbidden absolute or node:* import in game source: ${args.path}` }],
          };
        }

        // Relative import inside sealed game source tree
        if (args.path.startsWith("./") || args.path.startsWith("../")) {
          const baseDir = args.resolveDir || canonicalSourceRoot;
          const candidate = path.resolve(baseDir, args.path);
          if (isOfflineArtSourcePath(path.relative(canonicalSourceRoot, candidate).split(path.sep).join("/"))) throw new Error("Offline source is not a runtime module");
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

        // Bare package import: ONLY allow explicit engine package whitelist (`phaser`, `@pressmake/game-sdk`, `@pressmake/engine-phaser-2d/*`)
        if (ENGINE_RUNTIME_IMPORTS.has(args.path)) {
          const runtimeFile = canonicalRuntimeFiles.get(args.path);
          if (!runtimeFile) {
            return { errors: [{ text: `Engine runtime module unavailable: ${args.path}` }] };
          }
          return { path: runtimeFile };
        }
        const isPhaserImport = args.path.split("/")[0] === "phaser";
        if (/^(three|phaser)\//.test(args.path) && !/^(three|phaser)(?:\/[\w-][\w.-]*)+$/.test(args.path)) {
          throw new Error("Disallowed package import " + args.path);
        }
        const allowedRoot = GAME_SDK_IMPORTS.has(args.path)
          ? canonicalSdkRoot
          : isPhaserImport ? canonicalPhaserRoot : null;
        if (!allowedRoot) {
          return {
            errors: [
              {
                text: `Disallowed package import "${args.path}" (allowed engine packages: phaser, ${[...GAME_SDK_IMPORTS, ...ENGINE_RUNTIME_IMPORTS].join(", ")})`,
              },
            ],
          };
        }

        // Resolve whitelisted package strictly from fixed engine node_modules (not workspace!)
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
        if (isPhaserImport) {
          const runtimePath = path.relative(canonicalPhaserRoot, realTarget).split(path.sep).join("/");
          if (args.path === "phaser" || PHASER_DIST_RUNTIME.test(runtimePath)) {
            // Both entry aliases share one virtual module when they resolve to the same file.
            return {
              path: runtimePath,
              namespace: PHASER_SHIM_NAMESPACE,
              pluginData: { __pmRawPhaserTarget: realTarget },
            };
          }
        }
        return { path: realTarget };
      });

      build.onLoad({ filter: /.*/, namespace: PHASER_SHIM_NAMESPACE }, (args) => {
        const nativeEsm = /\.esm(?:\.min)?\.js$/.test(args.path);
        const raw = JSON.stringify(PHASER_RAW_IMPORT);
        return {
          contents: nativeEsm
            ? `import * as Phaser from ${raw};\n${PHASER_RUNTIME_SHIM_SOURCE}\nexport * from ${raw};\n`
            : `const Phaser = require(${raw});\n${PHASER_RUNTIME_SHIM_SOURCE}\nmodule.exports = Phaser;\n`,
          loader: "js",
          pluginData: args.pluginData,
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

export class Phaser2DEngineAdapter implements EngineAdapter {
  readonly id = "phaser-2d" as const;
  readonly displayName = "Phaser 2D";
  readonly compilerVersion = `esbuild@${esbuild.version}`;
  readonly runtimePackVersion = "phaser-2d@0.1.0+game-sdk@0.1.0";
  private readonly templatesRoot: string;
  private readonly skillsRoot: string;
  private readonly engineNodeModules: string;
  private readonly resolveBaseDir: string;
  private readonly dependencies: ReviewedDependencyCatalog;

  constructor(options?: Phaser2DEngineOptions) {
    this.templatesRoot = options?.templatesDir ?? DEFAULT_TEMPLATES_DIR;
    this.skillsRoot = options?.skillsDir ?? DEFAULT_SKILLS_DIR;
    this.engineNodeModules = options?.nodeModulesDir ?? DEFAULT_ENGINE_NODE_MODULES;
    this.dependencies = new ReviewedDependencyCatalog(options?.approvedDependencies ?? [], sha256Hex, options?.dependencyRevocation);
    this.resolveBaseDir = path.dirname(this.engineNodeModules);
  }

  async inspectProjectDependencies(workspaceDir: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await assertNoSymlinkAncestors(workspaceDir);
    const project = await readProject(workspaceDir);
    signal?.throwIfAborted();
    return this.dependencies.inspect(project, ["phaser", ...GAME_SDK_IMPORTS, ...ENGINE_RUNTIME_IMPORTS]);
  }

  async getCompilationFingerprint(): Promise<string> {
    const phaserRoot = path.join(this.engineNodeModules, "phaser");
    const phaserDist = path.join(phaserRoot, "dist");
    const gameSdkRoot = path.join(this.engineNodeModules, "@pressmake/game-sdk");
    const runtimeDigests = await Promise.all(
      Object.entries(ENGINE_RUNTIME_DIST_BY_IMPORT).map(async ([spec, rel]) => {
        const abs = path.join(PKG_ROOT, rel);
        const exists = await stat(abs).then((st) => st.isFile(), () => false);
        return exists ? cachedFileSha256(abs) : `missing:${spec}`;
      }),
    );
    const entries = await Promise.all([
      cachedFileSha256(fileURLToPath(import.meta.url)),
      installedSlotConsumerContracts(this.templatesRoot),
      ...runtimeDigests,
      cachedFileSha256(path.join(phaserRoot, "package.json")),
      cachedImmutableTreeSha256(phaserDist, [path.join(phaserRoot, "package.json"), phaserDist]),
      cachedFileSha256(path.join(gameSdkRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(gameSdkRoot, "dist")),
    ]);
    // Recheck the live grant after asynchronous runtime hashing.
    return sha256Hex(JSON.stringify([this.dependencies.fingerprint(), ...entries]));
  }

  private async resolveCanonicalEngineRuntimeFiles(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    await Promise.all(
      Object.entries(ENGINE_RUNTIME_DIST_BY_IMPORT).map(async ([spec, rel]) => {
        const resolved = await realpath(path.join(PKG_ROOT, rel)).catch(() => null);
        if (resolved) map.set(spec, resolved);
      }),
    );
    return map;
  }

  async detectEnvironment(): Promise<EngineEnvironmentStatus> {
    return {
      available: true,
      version: `esbuild-${esbuild.version}`,
      details: "Built-in Phaser 3 + esbuild 2D pipeline ready",
    };
  }

  skillsDir(): string {
    return this.skillsRoot;
  }

  async prepareCandidateWorkspace(workspace: string): Promise<void> {
    await upgradeTemplateAssetConsumers(workspace, this.templatesRoot, assertNoSymlinkAncestors);
  }

  async scaffold(
    targetDir: string,
    skeletonId: string,
    projectName: string,
    opts?: { allowExistingPressMakeDir?: boolean },
  ): Promise<void> {
    const resolvedSkeleton = skeletonId || STUDIO_ENGINE_CATALOG.find((engine) => engine.engineId === this.id)!.defaultSkeletonId;
    if (!ALLOWED_SKELETONS.has(resolvedSkeleton)) {
      throw new Error(
        `Unknown or disallowed phaser-2d skeleton "${resolvedSkeleton}" (allowed: ${[...ALLOWED_SKELETONS].join(", ")})`,
      );
    }

    const templateRoot = path.join(this.templatesRoot, resolvedSkeleton);
    const resolvedTarget = path.resolve(targetDir);

    // Reject symlinks on ALL existing ancestors up to root & refuse non-empty conflicting target dirs!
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
      const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));
      const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
      const canonicalRuntimeFiles = await this.resolveCanonicalEngineRuntimeFiles();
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
          tsconfigRaw: {},
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          nodePaths: [this.engineNodeModules],
          plugins: [
            lockedResolver(modules, this.dependencies),
            createConstrainedResolverPlugin(
              canonicalRoot,
              canonicalPhaser,
              this.engineNodeModules,
              canonicalSdkRoot,
              canonicalRuntimeFiles,
              this.resolveBaseDir,
              immutableSourceFiles,
            ),
          ],
          logLevel: "silent",
        },
        limits,
      );
      this.dependencies.assertActive(modules);
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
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
      ok: !issues.some((i) => i.severity === "error"),
      issues,
      durationMs: Date.now() - start,
    };
  }

  async build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact> {
    const start = Date.now();
    const ctx = await this.prepareBuildContext(stagingDir, outDir, limits);
    const { result, bundleDurationMs } = await this.runNativeBundleStep(ctx, limits, { minify: true });
    return this.sealBuildOutputsStep(ctx, result, bundleDurationMs, start, limits);
  }

  /**
   * Fast native esbuild preview path sharing the exact constrained resolver and
   * output-sealing steps. Emits an explicit preview receipt marked
   * `semanticCheck: "pending"` that never impersonates an official build.
   */
  async buildPreviewFast(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
    options?: Phaser2DPreviewBuildOptions,
  ): Promise<Phaser2DPreviewBuildArtifact> {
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
      compilerVersion: this.compilerVersion,
      runtimePackVersion: this.runtimePackVersion,
    };
  }

  /** Runs full structural, schema, dependency-lock, and bundle verification. */
  async runSemanticVerification(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    return this.validate(workspaceDir, limits);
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
  ): Promise<Phaser2DCompileWithPlayManifestResult> {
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
  ): Promise<Phaser2DBuildContext> {
    limits.signal?.throwIfAborted();
    await assertNoSymlinkAncestors(stagingDir);
    await assertNoSymlinkAncestors(path.join(outDir, "assets"));
    await mkdir(outDir, { recursive: true });

    const canonicalStaging = await realpath(stagingDir);
    const canonicalOutDir = await realpath(outDir);
    const assetsOut = path.join(canonicalOutDir, "assets");
    const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));
    const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
    const canonicalRuntimeFiles = await this.resolveCanonicalEngineRuntimeFiles();
    const allowedRuntimeFileSet = new Set(canonicalRuntimeFiles.values());

    const {
      entries: immutableSourceFiles,
      sourceRev: builtFromSourceRev,
      writtenOutputs,
    } = await captureBuildSourceSinglePass(
      canonicalStaging,
      canonicalOutDir,
      (relative) => {
        if (!relative.startsWith("assets/") || isOfflineArtSourcePath(relative) || isNonRuntimeStaticAssetDoc(relative)) return undefined;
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
      canonicalPhaser,
      canonicalSdkRoot,
      canonicalRuntimeFiles,
      allowedRuntimeFileSet,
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
    ctx: Phaser2DBuildContext,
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
        // EOF notices are grouped by physical node_modules paths. A workspace
        // symlink and a deployed package must seal the same bytes and licenses.
        legalComments: "inline",
        minify: options?.minify ?? true,
        write: false,
        tsconfigRaw: {},
        metafile: true,
        format: "esm",
        platform: "browser",
        target: ["es2022"],
        banner: { js: MOBILE_ANTI_ZOOM_GUARD_JS },
        nodePaths: [this.engineNodeModules],
        plugins: [
          lockedResolver(ctx.modules, this.dependencies),
          createConstrainedResolverPlugin(
            ctx.canonicalStaging,
            ctx.canonicalPhaser,
            this.engineNodeModules,
            ctx.canonicalSdkRoot,
            ctx.canonicalRuntimeFiles,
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
        (inputKey) =>
          !inputKey.startsWith("reviewed:") && !inputKey.startsWith("pressmake-immutable-src:") &&
          !inputKey.startsWith(`${PHASER_SHIM_NAMESPACE}:`),
      );
      await runBoundedParallel(
        externalInputs,
        BUILD_IO_CONCURRENCY,
        async (inputKey) => {
          limits.signal?.throwIfAborted();
          // Resolve strictly against fixed `absWorkingDir` (`canonicalStaging`), NEVER ambient `process.cwd()`!
          const realInput = await realpath(path.resolve(ctx.canonicalStaging, inputKey));
          if (
            !isInsideDir(realInput, ctx.canonicalStaging) &&
            !isInsideDir(realInput, ctx.canonicalPhaser) &&
            (!ctx.canonicalSdkRoot || !isInsideDir(realInput, ctx.canonicalSdkRoot)) &&
            !ctx.allowedRuntimeFileSet.has(realInput)
          ) {
            throw new Error(`esbuild read unauthorized input outside sealed root: ${inputKey}`);
          }
        },
        limits.signal,
      );
    }

    return { result, bundleDurationMs };
  }

  private async sealBuildOutputsStep(
    ctx: Phaser2DBuildContext,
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
    const editableDocEntry = ctx.immutableSourceFiles.get("src/editable-document.json");
    if (editableDocEntry) {
      const parsedEditableDoc = JSON.parse((await readVerifiedBuildSource(editableDocEntry)).toString("utf8")) as unknown;
      html = embedEditableDocumentInHtml(html, parsedEditableDoc);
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
    await runBoundedParallel(generated, 2, async ({ relative, data, digest }) => {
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
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }
  }

  playtestProfile(project: ProjectMeta): PlaytestProfile {
    return {
      engineId: this.id,
      skeletonId: project.skeletonId,
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 12_000,
      requiresWebGL: false,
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
      ...(project.skeletonId === "blank" && project.archetypeId ? { gameplayMode: "generic-interactive" as const } : {}),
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
  const candidates: string[] = [baseRel];
  if (baseRel.endsWith(".js")) {
    candidates.unshift(`${baseRel.slice(0, -3)}.ts`);
    candidates.push(`${baseRel.slice(0, -3)}.tsx`);
  } else if (!path.extname(baseRel)) {
    candidates.push(
      `${baseRel}.ts`,
      `${baseRel}.js`,
      `${baseRel}.json`,
      `${baseRel}/index.ts`,
      `${baseRel}/index.js`,
    );
  }
  for (const rel of candidates) {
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
    throw new Error(`Import path escapes build root: ${filePath}`);
  }
  const rel = path.relative(canonicalRoot, resolved);
  const segs = rel ? rel.split(path.sep) : [];
  let cur = canonicalRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink import forbidden inside source tree: ${rel}`);
    }
  }
  const real = await realpath(resolved);
  if (!isInsideDir(real, canonicalRoot)) {
    throw new Error(`Resolved import escapes build root: ${filePath}`);
  }
  return real;
}

async function resolveExistingModulePath(
  candidate: string,
  canonicalRoot: string,
  forbidSymlinks: boolean,
): Promise<string> {
  if (!isInsideDir(candidate, canonicalRoot)) throw new Error("Module escaped sealed root");
  const candidates: string[] = [candidate];
  if (candidate.endsWith(".js")) {
    candidates.unshift(`${candidate.slice(0, -3)}.ts`);
    candidates.push(`${candidate.slice(0, -3)}.tsx`);
  } else if (!path.extname(candidate)) {
    candidates.push(`${candidate}.ts`, `${candidate}.js`, `${candidate}.json`, path.join(candidate, "index.ts"), path.join(candidate, "index.js"));
  }

  for (const c of candidates) {
    try {
      const st = await stat(c);
      if (st.isFile()) {
        if (forbidSymlinks) {
          return await verifyInsideRootNoSymlink(c, canonicalRoot);
        }
        const real = await realpath(c);
        if (!isInsideDir(real, canonicalRoot)) {
          throw new Error(`Resolved module escapes allowed root: ${c}`);
        }
        return real;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  throw new Error(`Cannot resolve module "${candidate}" within allowed root`);
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden for target path: ${cur}`);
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

function embedEditableDocumentInHtml(htmlText: string, parsedEditableDoc: unknown): string {
  const safeJson = JSON.stringify(parsedEditableDoc).replace(/</g, "\\u003c");
  const scriptTag = `<script id="pm-editable-document" type="application/json">${safeJson}</script>`;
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
      const hints = new Set<string>();
      for (const issue of res.error.issues) {
        const hint = formatCreatorJsonFileSchemaHint(relPath, issue.path);
        const suffix = hint && !hints.has(hint) ? " — " + hint : "";
        if (hint) hints.add(hint);
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: `${issue.path.join(".") || "(root)"}: ${issue.message}${suffix}`,
          file: relPath,
        });
      }
    }
  } catch (err) {
    issues.push({
      severity: "error",
      code: "JSON_INVALID",
      message: err instanceof Error ? err.message : String(err),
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
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, 3000); }),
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
  // Attach noop catch so interruptPromise never triggers unhandledRejection if build finishes first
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
      // Dispose a late context as soon as it exists, even after staging cleanup has begun.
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

interface Phaser2DBuildContext {
  readonly outDir: string;
  readonly canonicalStaging: string;
  readonly canonicalOutDir: string;
  readonly assetsOut: string;
  readonly canonicalPhaser: string;
  readonly canonicalSdkRoot: string | null;
  readonly canonicalRuntimeFiles: ReadonlyMap<string, string>;
  readonly allowedRuntimeFileSet: ReadonlySet<string>;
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
    Number.isSafeInteger(totalBytes) &&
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

  // Read and verify entry HTML first so linked entry assets and viewport hints come from real sealed output.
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
