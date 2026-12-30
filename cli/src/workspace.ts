import { readFile, realpath } from "node:fs/promises";
import { displacedFiles, withRecoveryReceipt, type CliReceipt } from "./recovery-receipt.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  buildPlayOriginUrl,
  isIgnoredSourceEntry,
  PLAYTEST_SUITE_VERSION,
  resolvePromptStart,
  scrubCredentialPatterns,
  QualityTierSchema,
  STUDIO_ENGINE_CATALOG,
  resolveVisualDeliveryStatus,
  type StudioEngineId,
  type CodingSession,
  type EngineAdapter,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  LocalCasStore,
  LocalLedger,
  buildPlaytestProfileWithDesignProbes,
  readDesignConstraintsFromSourceRev,
  sanitizeVisibleSummaryLine,
  TurnOrchestrator,
  type TurnExecutionResult,
  assertLocalNonNetworkRoot,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  isOutsideRoot,
} from "@pressmake/core";
import {
  ByoZipDeployAdapter,
  CloudflarePagesDeployAdapter,
  DEPLOY_PROVIDER_IDS,
  GitHubPagesDeployAdapter,
  S3R2DeployAdapter,
  STUDIO_TEMPLATE_CATALOG,
  assertStrictHttpsUrl,
  criticalPublishAssetPaths,
  findStudioTemplate,
  redactSecrets,
  type DeployProviderId,
  type DeployReceipt,
  type DeployTargetInput,
} from "@pressmake/studio-host/main";
import type { StudioHost, StudioProjectSnapshot } from "@pressmake/studio-host";
import type { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { createMcpStudioSession, servePressMakeMcpStdio } from "./mcp-server.js";
import { parseMcpEntryArgs } from "./mcp-entry.js";

type CliPlaytest = Pick<PlaywrightPlaytestRunner, "run" | "probeBoot" | "suiteVersion">;

// Commands such as status and rollback can recover a project without loading
// browser tooling. Actual verification still uses the full runner and fails
// through the normal command receipt if it cannot be loaded.
function commandPlaytest(): CliPlaytest {
  let runner: Promise<PlaywrightPlaytestRunner> | undefined;
  const load = () => runner ??= import("@pressmake/playtest").then(m => new m.PlaywrightPlaytestRunner());
  return {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(input) { return (await load()).run(input); },
    async probeBoot(input) { return (await load()).probeBoot(input); },
  };
}

export interface LocalProjectContext<T extends CliPlaytest = PlaywrightPlaytestRunner> {
  workspaceDir: string;
  metaDir: string;
  workspaceBackupDir?: string;
  project: ProjectMeta;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter;
  playtest: T;
}

const META_DIR_NAME = ".pressmake";
const PROJECT_JSON = "project.json";

export async function initLocalProject(params: {
  targetDir: string;
  name: string;
  engineId?: StudioEngineId;
  skeletonId?: string;
  initialPrompt?: string;
}): Promise<{ project: ProjectMeta; workspaceDir: string }> {
  if (!params.targetDir.trim()) throw new Error("Expected a non-empty project directory");
  const skeletonId = params.skeletonId?.trim();
  if (skeletonId === "") throw new Error("--skeleton requires a non-empty template ID");
  if (skeletonId && skeletonId !== "blank" && !findStudioTemplate(skeletonId)) {
    throw new Error('Unknown skeleton "' + skeletonId + '". Run pressmake --help for available templates.');
  }
  const template = findStudioTemplate(skeletonId);
  if (template && params.engineId && template.engineId !== params.engineId) {
    throw new Error(`--skeleton ${skeletonId} requires --engine ${template.engineId}, received ${params.engineId}.`);
  }
  const { initStudioProject } = await import("@pressmake/studio-host");
  return initStudioProject({
    ...params,
    ...(skeletonId ? { skeletonId } : {}),
    playtestSuiteVersion: PLAYTEST_SUITE_VERSION,
  });
}

interface OpenOptions {
  recoverOnOpen?: boolean;
  requireSyncedInput?: boolean;
  onWorkspace?: (workspace: string) => void;
}

export async function openLocalProject(targetDir: string, opts?: OpenOptions): Promise<LocalProjectContext> {
  const { PlaywrightPlaytestRunner } = await import("@pressmake/playtest");
  return openWithPlaytest(targetDir, new PlaywrightPlaytestRunner(), opts);
}

async function localWorkspaceDir(targetDir: string): Promise<string> {
  if (!targetDir.trim()) throw new Error("Expected a non-empty project directory");
  const requestedDir = await assertLocalNonNetworkRootAsync(targetDir);
  await assertNoSymlinkPath(requestedDir, { leaf: "directory" });
  const workspaceDir = await realpath(requestedDir);
  assertLocalNonNetworkRoot(workspaceDir);
  return workspaceDir;
}

async function openWithPlaytest<T extends CliPlaytest>(
  targetDir: string, playtest: T, opts?: OpenOptions,
): Promise<LocalProjectContext<T>> {
  const workspaceDir = await localWorkspaceDir(targetDir);
  const metaDir = path.join(workspaceDir, META_DIR_NAME);
  const projectJson = path.join(metaDir, PROJECT_JSON);
  await assertNoSymlinkPath(projectJson, { leaf: "file" });
  const raw = await readFile(projectJson, "utf8");
  const project = JSON.parse(raw) as ProjectMeta;
  opts?.onWorkspace?.(workspaceDir);

  const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
  try {
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();

    const { createStudioEngineAdapter, recoverProjectConfig } = await import("@pressmake/studio-host");
    const engine = createStudioEngineAdapter(project.engineId);

    // P1-1: Unified crash recovery on cold CLI process open (fences dead worker & reconciles pending sync!)
    let workspaceBackupDir: string | undefined;
    if (opts?.recoverOnOpen !== false) {
      const sync = ledger.getProjectSyncState(project.projectId);
      // A commit must snapshot the user's visible input. Recovering a pending
      // publication first can replace it with an older, already sealed version.
      if (opts?.requireSyncedInput && sync &&
          (sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion)) {
        throw new Error(`Commit rejected: workspace sync pending for preview v${sync.previewRev ?? 0} (CAS ${sync.casVersion}). ` +
          "No new revision created. Save your edits separately, then run status to reconcile and review the files before committing.");
      }
      await recoverProjectConfig(workspaceDir);
      if (
        sync &&
        (sync.activeAttemptId !== null ||
          sync.pendingSyncSourceRev !== null ||
          sync.syncedCasVersion < sync.casVersion)
      ) {
        const existingSnap =
          sync.previewRev !== null
            ? (ledger.getSessionSnapshot(project.projectId, sync.previewRev) ?? undefined)
            : undefined;
        const recoveryOrch = new TurnOrchestrator({
          project,
          workspaceDir,
          ledger,
          store,
          engine,
          session: createPreservingCliSession(existingSnap),
          playtest,
        });
        ({ workspaceBackupDir } = await recoveryOrch.recoverAfterProcessRestart());
      }
    }

    return {
      workspaceDir,
      metaDir,
      ...(workspaceBackupDir ? { workspaceBackupDir } : {}),
      project,
      ledger,
      store,
      engine,
      playtest,
    };
  } catch (err) {
    ledger.close();
    throw err;
  }
}

/**
 * CLI session facade that PRESERVES any committed Pi SDK (or prior) SessionSnapshot
 * instead of clobbering it with an empty mock snapshot during deterministic CLI commits/tunes!
 */
export function createPreservingCliSession(existingSnapshot?: SessionSnapshot, summary = ""): CodingSession {
  let snap: SessionSnapshot = existingSnapshot ?? makeIdleSnapshot();
  return {
    adapterKind: snap.adapterKind,
    async run(req) {
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: summary,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: snap.provider,
        modelId: snap.modelId,
        snapshot: snap,
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot() {
      return snap;
    },
    async restore(next) {
      snap = next;
    },
  };
}

export interface RunCliCommandOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

function publicationReceipt(ctx: LocalProjectContext<CliPlaytest>, res: TurnExecutionResult, success: string) {
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
  const published = res.publication;
  const superseded = res.workspaceSyncSuperseded || (published &&
    (sync.casVersion !== published.casVersion || sync.workerEpoch !== published.workerEpoch));
  const current = `Current preview v${sync.previewRev ?? 0}, CAS ${sync.casVersion}, epoch ${sync.workerEpoch}.`;
  const backups = new Set([res.workspaceBackupDir, ctx.workspaceBackupDir]);
  const details = [
    superseded ? `Publication was taken over or superseded. ${current}` : "",
    sync.pendingSyncSourceRev || sync.syncedCasVersion < sync.casVersion ? `Workspace sync pending. ${current}` : "",
    res.workspaceBackupDir ? "Workspace changed during publication." : "",
    ...Array.from(backups, backup => backup ? displacedFiles(ctx.workspaceDir, backup) : ""),
  ].filter(Boolean);
  if (details.length) {
    if (res.errorMessage) details.push(res.errorMessage);
    return { exitCode: superseded || res.workspaceSyncPending || res.workspaceBackupDir ? 1 : 0,
      stdout: `Recorded v${res.revision!.revision} in SQLite (CAS ${published?.casVersion ?? sync.casVersion}).`,
      stderr: details.join("\n") };
  }
  return { exitCode: 0, stdout: success, stderr: "" };
}

export async function runCliCommand(
  argv: readonly string[],
  opts?: RunCliCommandOptions,
): Promise<CliReceipt> {
  let workspace: string | undefined;
  let recovered: string | undefined;
  const result = await executeCliCommand(argv, opts, async (dir, options) => {
    const ctx = await openWithPlaytest(dir, commandPlaytest(), { ...options, onWorkspace: name => { workspace = name; } });
    recovered = ctx.workspaceBackupDir;
    return ctx;
  }, snapshot => {
    workspace = snapshot.workspaceDir;
    recovered = snapshot.workspaceBackupDir;
  });
  return withRecoveryReceipt(result, argv[0], workspace, recovered);
}

async function executeCliCommand(
  argv: readonly string[],
  opts: RunCliCommandOptions | undefined,
  openProject: (dir: string, opts?: OpenOptions) => Promise<LocalProjectContext<CliPlaytest>>,
  onHostOpen: (snapshot: StudioProjectSnapshot) => void,
): Promise<CliReceipt> {
  const env = opts?.env ?? process.env;
  const activeSecrets = [
    env.CLOUDFLARE_API_TOKEN,
    env.AWS_SECRET_ACCESS_KEY,
    env.AWS_SESSION_TOKEN,
    env.GITHUB_TOKEN,
  ];
  const [cmd, ...rest] = argv;
  let jsonErrors = false;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      exitCode: 0,
      stdout: [
        "VoxaGame CLI (formerly Press Make CLI)",
        "",
        "Commands:",
        `  pressmake init <dir> [--name <title>] [--skeleton ${[...STUDIO_TEMPLATE_CATALOG.map((template) => template.skeletonId), "blank"].join("|")}]`,
        "  pressmake init <dir> [--name <title>] [--engine three-3d|phaser-2d|godot-4] [--prompt <idea>] [--skeleton ...]",
        "  pressmake status [dir]",
        "  pressmake build [dir]",
        "  pressmake playtest [dir] [--seed 42] [--json] [--measure-frame-cadence] [--require-quality deliverable|playable_needs_polish]",
        "  pressmake commit [dir] [--message <summary>]",
        "  pressmake verify-revision [dir] [--revision <n>] [--skip-if-verified] [--json]",
        "    Run the full ship check on a committed revision (default: current preview) and record Workbench evidence.",
        "  pressmake export [dir] --format single-html [--revision <n>] [--out <path>] [--json]",
        "    Export the sealed revision (default: current preview) to .pressmake/exports/v<n>.html or --out.",
        "  pressmake tune [dir] <key=value>...",
        "  pressmake bind-fighting-ui [dir] --fighters <id1,id2> --defender-hud <id> --defender-hp <metric> --expected-revision <n>",
        "  pressmake rollback [dir] <targetRevision>",
        "  pressmake publish [dir] [revision] [--domain pmplay.gg | --local | --target cloudflare-pages|s3-r2|github-pages|byo-zip ...]",
        "    --target byo-zip --out <zipPath> [--include-launchers] [--custom-domain <url>]",
        "    --target cloudflare-pages --account-id <id> --project-name <name> [--branch <bname>] [--custom-domain <url>] [--no-verify-live]",
        "    --target s3-r2 --bucket <name> --endpoint <httpsUrl> [--region auto] [--prefix <path>] --custom-domain <httpsUrl> [--no-verify-live]",
        "    --target github-pages --repo <owner/repo> [--branch gh-pages] [--custom-domain <host>] [--no-verify-live]",
        "  pressmake mcp [--workspace <dir>]",
      ].join("\n"),
      stderr: "",
    };
  }

  try {
    if (cmd === "init") {
      const { dir: targetDir, values } = parseProjectArgs(rest, ["--skeleton", "--prompt", "--name", "--engine"]);
      const engineFlag = values.get("--engine");
      const engine = STUDIO_ENGINE_CATALOG.find(item => item.engineId === engineFlag);
      if (engineFlag && !engine) {
        throw new Error(`Unknown --engine "${engineFlag}". Expected ${STUDIO_ENGINE_CATALOG.map(item => item.engineId).join(", ")}.`);
      }
      const explicitSkeleton = values.get("--skeleton");
      const promptArg = values.get("--prompt");
      const route = !explicitSkeleton && promptArg ? resolvePromptStart(promptArg, engine?.engineId) : null;
      const skeletonId = explicitSkeleton ?? route?.skeletonId;
      const templateMeta = findStudioTemplate(skeletonId);
      const name = values.get("--name") ?? templateMeta?.name ??
        (promptArg ? "Original Game" : explicitSkeleton === "blank" ? engine?.blankProjectName : engine?.defaultProjectName) ?? "Pixel Dash";
      const { project, workspaceDir } = await initLocalProject({
        targetDir,
        name,
        ...(engine ? { engineId: engine.engineId } : {}),
        ...(explicitSkeleton ? { skeletonId: explicitSkeleton } : {}),
        ...(promptArg ? { initialPrompt: promptArg } : {}),
      });
      return {
        exitCode: 0,
        stdout: [
          `Initialized VoxaGame project "${project.name}" (${project.projectId}) at ${workspaceDir}`,
          `Engine: ${project.engineId} | Skeleton: ${project.skeletonId}`,
          ...(project.archetypeId ? [`Routed archetype: ${project.archetypeId}`] : []),
        ].join("\n"),
        stderr: "",
      };
    }

    if (cmd === "status") {
      const ctx = await openProject(parseProjectArgs(rest, []).dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const revs = ctx.ledger.listRevisions(ctx.project.projectId);
        const cost = ctx.ledger.getProjectTotalCost(ctx.project.projectId);
        const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
        const lines = [
          `Project: ${proj.name} (${proj.projectId})`,
          `Engine:  ${proj.engineId} | Skeleton: ${proj.skeletonId}`,
          `Preview: ${proj.pointers.previewRev !== null ? `v${proj.pointers.previewRev}` : "(none)"} | CAS: ${proj.pointers.casVersion} | Epoch: ${proj.pointers.workerEpoch}`,
          `Publish: ${proj.pointers.publishedRev !== null ? `v${proj.pointers.publishedRev} (${proj.pointers.publishedDigestLabel})` : "(unpublished)"}`,
          `Workspace sync: ${sync.pendingSyncSourceRev || sync.syncedCasVersion < sync.casVersion ? "pending" : "complete"} (synced CAS ${sync.syncedCasVersion})`,
          `Cost:    $${cost.totalUsd.toFixed(4)} (${cost.entryCount} entries)`,
          `History: ${revs.length} committed revision(s)`,
          ...revs
            .slice(0, 8)
            .map((r) => `  v${r.revision}  ${r.artifactDigestLabel.slice(0, 12)}  ${r.summary}`),
        ];
        return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "build") {
      const ctx = await openProject(parseProjectArgs(rest, []).dir);
      try {
        const { sourceRev } = await ctx.store.snapshotSource(ctx.workspaceDir);
        const staging = await ctx.store.createIsolatedStagingFromSourceRev(sourceRev);
        try {
          const val = await ctx.engine.validate(staging.stagingWorkspace, { timeoutMs: 45_000 });
          if (!val.ok) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: `Validation failed:\n${val.issues.map(i => {
                const location = i.file ? [i.file, i.line, i.column].filter(value => value !== undefined).join(":") + " " : "";
                return `- [${i.code}] ${location}${i.message}`;
              }).join("\n")}`,
            };
          }
          const raw = await ctx.engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
            timeoutMs: 45_000,
          });
          if (raw.builtFromSourceRev !== sourceRev) {
            throw new Error(
              `Built artifact sourceRev mismatch: builtFromSourceRev=${String(raw.builtFromSourceRev)}, expected=${sourceRev}`,
            );
          }
          await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, sourceRev);
          const sealed = await ctx.store.sealBuiltOutput({
            rawOutDir: raw.outDir,
            engineId: ctx.engine.id,
            entry: raw.manifest.entry,
            servingProfile: raw.manifest.servingProfile,
            durationMs: raw.durationMs,
            warnings: raw.warnings,
            expectedArtifactDigestHex: raw.artifactDigestHex,
          });
          if (sealed.artifactDigestHex !== raw.artifactDigestHex) {
            throw new Error(
              `Sealed artifact digest mismatch: sealed=${sealed.artifactDigestHex}, builder=${raw.artifactDigestHex}`,
            );
          }
          await ctx.store.verifySealedArtifact(sealed.artifactDigestHex);
          return {
            exitCode: 0,
            stdout: [
              `Built & sealed immutable artifact (${sealed.durationMs}ms)`,
              `  sourceRev:    ${sourceRev}`,
              `  digestHex:    ${sealed.artifactDigestHex}`,
              `  digestLabel:  ${sealed.artifactDigestLabel}`,
              `  totalBytes:   ${sealed.manifest.totalBytes}`,
              `  files:        ${sealed.manifest.files.length}`,
            ].join("\n"),
            stderr: "",
          };
        } finally {
          await staging.cleanup();
        }
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "playtest") {
      const { dir, values, asJson, enabledFlags } = parseProjectArgs(rest, ["--seed", "--require-quality"], true, ["--measure-frame-cadence"]);
      const measureFrameCadence = enabledFlags.has("--measure-frame-cadence");
      const qualityFlag = values.get("--require-quality");
      const requireQuality = qualityFlag === undefined ? undefined : QualityTierSchema.safeParse(qualityFlag);
      if (requireQuality && !requireQuality.success) {
        throw new Error(`Unknown --require-quality tier "${qualityFlag}". Expected ${QualityTierSchema.options.join(", ")}.`);
      }
      jsonErrors = asJson;
      const minimumTier = requireQuality?.data;
      const rawSeed = values.get("--seed");
      const seed = rawSeed === undefined ? 42 : Number(rawSeed);
      if (!Number.isSafeInteger(seed) || (rawSeed !== undefined && !/^-?\d+$/.test(rawSeed))) {
        throw new Error("--seed requires a safe integer");
      }

      const ctx = await openProject(dir);
      try {
        const { sourceRev } = await ctx.store.snapshotSource(ctx.workspaceDir);
        const staging = await ctx.store.createIsolatedStagingFromSourceRev(sourceRev);
        let sealed;
        try {
          const raw = await ctx.engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
            timeoutMs: 45_000,
          });
          if (raw.builtFromSourceRev !== sourceRev) {
            throw new Error(
              `Built artifact sourceRev mismatch: builtFromSourceRev=${String(raw.builtFromSourceRev)}, expected=${sourceRev}`,
            );
          }
          await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, sourceRev);
          sealed = await ctx.store.sealBuiltOutput({
            rawOutDir: raw.outDir,
            engineId: ctx.engine.id,
            entry: raw.manifest.entry,
            servingProfile: raw.manifest.servingProfile,
            durationMs: raw.durationMs,
            warnings: raw.warnings,
            expectedArtifactDigestHex: raw.artifactDigestHex,
          });
          if (sealed.artifactDigestHex !== raw.artifactDigestHex) {
            throw new Error(
              `Sealed artifact digest mismatch: sealed=${sealed.artifactDigestHex}, builder=${raw.artifactDigestHex}`,
            );
          }
        } finally {
          await staging.cleanup();
        }
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        if (!policy) throw new Error("Project has no trusted playtest policy");
        const needs3DQuality = minimumTier !== undefined &&
          (policy.profile.engineId === "three-3d" || policy.profile.archetypeId === "custom-3d-runtime" ||
            policy.profile.skeletonId === "puzzle-room-3d" || policy.profile.skeletonId === "forward-plus-3d" ||
            (policy.profile.engineId === "godot-4" && ["puzzle-room-main", "forward-plus-main"].includes(policy.profile.defaultSceneId)));
        const design = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
        const profile = buildPlaytestProfileWithDesignProbes(
          { ...policy.profile, ...(needs3DQuality ? { requireHardware3D: true } : {}) },
          design,
        );
        const evDir = path.join(ctx.store.evidenceDir, `cli-${Date.now()}`);
        const evidence = await ctx.playtest.run({
          artifact: sealed,
          profile,
          seed,
          startSceneId: profile.defaultSceneId,
          evidenceOutputDir: evDir,
          evidenceBaseDir: ctx.store.storeRoot,
          ...(measureFrameCadence ? { measureFrameCadence } : {}),
        });
        const passed = evidence.assertions.filter((a) => a.passed).length;
        const qa = evidence.qualityAssessment;
        const visualDeliveryStatus = resolveVisualDeliveryStatus(evidence, profile);
        const pendingReview = minimumTier === "deliverable" && visualDeliveryStatus === "pending_visual_review";
        const qualityOk = minimumTier === undefined || (!pendingReview && qa !== undefined &&
          QualityTierSchema.options.indexOf(qa.tier) <= QualityTierSchema.options.indexOf(minimumTier));
        const ok = evidence.promotable && qualityOk;
        const failures = evidence.assertions.filter(a => !a.passed).map(a => ({
          device: a.viewportId, id: a.id,
          action: redactSecrets(a.id === "representative_action_replayed" ? evidence.experienceProbe?.action ?? a.name : a.name, activeSecrets),
          error: redactSecrets(a.message || a.name, activeSecrets),
        }));
        const rejectionReasons = ok ? [] : (qa?.rejectionReasons ?? [])
          .filter(reason => reason.trim()).map(reason => redactSecrets(reason, activeSecrets));
        if (pendingReview && !rejectionReasons.some(reason => reason.includes("pending_visual_review") && reason.includes("visual_passed"))) {
          rejectionReasons.push("pending_visual_review: Review the gameplay frames in the evidence directory and obtain visual_passed for this artifact before delivery.");
        }
        if (!ok) {
          rejectionReasons.push(...[...evidence.pageErrors, ...evidence.consoleErrors].map(error => redactSecrets(error, activeSecrets)));
          if (!rejectionReasons.length) rejectionReasons.push(...failures.map(f => `${f.device} [${f.action}] ${f.error}`));
          if (!rejectionReasons.length) rejectionReasons.push(
            `Verification ${evidence.verificationLevel}, quality ${qa?.tier ?? "missing"}. Inspect ${evDir} and rerun playtest after resolving the failed checks.`,
          );
        }
        if (asJson) {
          return {
            exitCode: ok ? 0 : 1,
            stdout: JSON.stringify(
              {
                ok,
                promotable: evidence.promotable,
                verificationLevel: evidence.verificationLevel,
                artifactLabel: sealed.artifactDigestLabel,
                assertionsPassed: passed,
                assertionsTotal: evidence.assertions.length,
                visualDeliveryStatus,
                rejectionReasons,
                failures,
                qualityAssessment: qa && !ok ? { ...qa, rejectionReasons } : qa ?? null,
                experienceProbe: evidence.experienceProbe ?? null,
                evidenceDir: evDir,
                ...(measureFrameCadence ? { frameCadence: evidence.environments.map(e => ({
                  viewport: e.viewportId, viewportWidth: e.viewportWidth, viewportHeight: e.viewportHeight,
                  browserVersion: e.browserVersion, gpuBackend: e.gpuBackend, renderMode: e.renderMode,
                  sample: e.frameCadence ?? null, actionSample: e.actionFrameCadence ?? null,
                  gameplayCanvasSize: e.gameplayCanvasSize ?? null,
                })) } : {}),
              },
              null,
              2,
            ),
            stderr: "",
          };
        }
        return {
          exitCode: ok ? 0 : 1,
          stdout: [
            `Playtest ${ok ? "PASSED" : "FAILED"} (${evidence.verificationLevel}) in ${evidence.durationMs}ms`,
            `  artifactLabel: ${sealed.artifactDigestLabel}`,
            `  assertions:    ${passed}/${evidence.assertions.length}`,
            ...(qa ? [`  engineering:   ${qa.tier} (${qa.score0to10}/10, backend=${qa.renderBackend})`] : []),
            ...(measureFrameCadence ? evidence.environments.map(e => {
              const format = (f: typeof e.frameCadence | typeof e.actionFrameCadence) =>
                f ? `rAF p50=${f.medianFrameIntervalMs}ms p95=${f.p95FrameIntervalMs}ms` +
                  (f.worstFrameIntervalMs !== undefined ? `, worst=${f.worstFrameIntervalMs}ms` : "") +
                  `; >33ms ${f.over33ms}/${f.intervals}` +
                  (f.over50ms !== undefined ? `, >50ms ${f.over50ms}/${f.intervals}` : "") : "unavailable";
              return `  cadence [${e.viewportId}]: idle-playing ${format(e.frameCadence)}; representative action ${format(e.actionFrameCadence)}`;
            }) : []),
            `  frames:        ${evidence.contactSheetPaths.length} PNG(s) in ${evDir}/frames`,
            ...failures.map(f => `  FAIL [${f.device}:${f.id}] ${f.action}: ${f.error}`),
            ...rejectionReasons.map(reason => `  FAIL [quality] ${reason}`),
            ...(!qualityOk
              ? [`  FAIL [quality-gate] required=${minimumTier}, actual=${qa?.tier ?? "missing"}`]
              : []),
          ].join("\n"),
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "export" || cmd === "verify-revision") {
      const { dir, values, asJson, enabledFlags } = cmd === "export"
        ? parseProjectArgs(rest, ["--format", "--revision", "--out"], true)
        : parseProjectArgs(rest, ["--revision"], true, ["--skip-if-verified"]);
      jsonErrors = asJson;
      if (!dir.trim()) throw new Error("Expected a non-empty project directory");
      if (cmd === "export" && values.get("--format") !== "single-html") {
        throw new Error("Export requires --format single-html");
      }
      const rawRevision = values.get("--revision");
      const requested = rawRevision === undefined ? undefined : parseRevision(rawRevision);
      const out = values.get("--out");
      if (out && !out.toLowerCase().endsWith(".html")) throw new Error("--out must end with .html");
      const outHtmlPath = out ? await localExportDestination(dir, out) : undefined;

      const { StudioHost } = await import("@pressmake/studio-host");
      const host = new StudioHost({ playtest: commandPlaytest() });
      try {
        const snapshot = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
        onHostOpen(snapshot);
        const revision = requested ?? snapshot.pointers.previewRev;
        if (revision === null) throw new Error("No committed revision available");
        const target = { projectId: snapshot.project.projectId, projectSessionId: snapshot.projectSessionId, revision };
        if (cmd === "export") {
          return await exportProject(host, target, snapshot.workspaceDir, outHtmlPath, asJson);
        }
        return await verifyRevision(host, target, enabledFlags.has("--skip-if-verified"), asJson, activeSecrets);
      } finally {
        await host.close();
      }
    }

    if (cmd === "commit") {
      const { dir, values } = parseProjectArgs(rest, ["--message"]);
      // Keep the complete message for verification-track selection. Only the history title is one line.
      const defaultTitle = "Commit verified workspace revision";
      const message = scrubCredentialPatterns(redactSecrets(values.get("--message") ?? defaultTitle, activeSecrets));
      const summary = sanitizeVisibleSummaryLine(message) || defaultTitle;
      const ctx = await openProject(dir, { requireSyncedInput: true });
      try {
        // A concurrent publisher may have advanced between the opening read
        // and recovery of an abandoned attempt.
        if (ctx.workspaceBackupDir) {
          return { exitCode: 1, stdout: "", stderr: "Commit rejected: recovery moved the original input. " +
            `Review displaced files before committing: ${path.join(ctx.workspaceDir, ctx.workspaceBackupDir)}` };
        }
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        // Capture current live edits into the attempt's working copy so CLI commit picks up manual edits!
        const prior = proj.pointers.previewRev !== null
          ? ctx.ledger.getRevision(ctx.project.projectId, proj.pointers.previewRev) : undefined;
        const liveSnap = await ctx.store.snapshotSource(ctx.workspaceDir, undefined, prior
          ? { workspaceDir: ctx.workspaceDir, publishedSourceRev: prior.sourceRev } : undefined);
        const preservingSession = createPreservingCliSession(existingSnap, summary);
        const cliCommitSession: CodingSession = {
          ...preservingSession,
          async run(req) {
            await ctx.store.restoreSource(liveSnap.sourceRev, req.workspaceDir);
            return preservingSession.run(req);
          },
        };
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: cliCommitSession,
          playtest: ctx.playtest,
        });
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        const strictUiCraft = policy?.profile.uiCraftProfile === "fighting-ui-v1";
        const now = new Date().toISOString();
        const isFirst = proj.pointers.previewRev === null;
        const res = await orch.execute(
          isFirst
            ? {
                commandId: `cli-commit-${randomUUID()}`,
                projectId: ctx.project.projectId,
                expectedRevision: 0,
                expectedCasVersion: proj.pointers.casVersion,
                workerEpoch: proj.pointers.workerEpoch,
                kind: "create",
                prompt: message,
                createdAt: now,
                expiresAt: new Date(Date.now() + 120_000).toISOString(),
              }
            : {
                commandId: `cli-commit-${randomUUID()}`,
                projectId: ctx.project.projectId,
                expectedRevision: proj.pointers.previewRev!,
                expectedCasVersion: proj.pointers.casVersion,
                workerEpoch: proj.pointers.workerEpoch,
                kind: "edit",
                prompt: message,
                createdAt: now,
                expiresAt: new Date(Date.now() + 120_000).toISOString(),
              },
          undefined,
          {
            ...(strictUiCraft ? { verificationTrack: "full_gate" as const } : {}),
            // CLI commit adopts the captured manual edits. Compare with that input
            // again under the publication lock so changes made during build survive.
            expectedLiveSourceRev: liveSnap.sourceRev,
            verifyActiveWorkspace: async () => {
              if (await ctx.store.computeSourceDigest(ctx.workspaceDir) !== liveSnap.sourceRev) {
                throw new Error("Workspace source changed after it was captured for CLI commit");
              }
            },
          },
        );
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Commit rejected: ${res.errorMessage}` };
        }
        return publicationReceipt(ctx, res, `Committed verified v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`);
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "tune") {
      const hasDir = rest[0] !== undefined && !rest[0].includes("=");
      const dir = hasDir ? rest[0]! : ".";
      const kvArgs = hasDir ? rest.slice(1) : rest;
      if (kvArgs.length === 0) {
        return { exitCode: 1, stdout: "", stderr: "Usage: pressmake tune [dir] key=value..." };
      }
      const patch: Record<string, number | boolean> = Object.create(null);
      for (const kv of kvArgs) {
        const [k, rawVal, extra] = kv.split("=");
        if (!k?.trim() || !rawVal?.trim() || extra !== undefined) {
          throw new Error("Expected tuning key=value");
        }
        if (Object.hasOwn(patch, k)) throw new Error(`Duplicate tuning key: ${k}`);
        if (rawVal === "true" || rawVal === "false") {
          patch[k] = rawVal === "true";
        } else {
          const n = Number(rawVal);
          if (!Number.isFinite(n)) throw new Error(`Invalid tuning value for ${k}: ${rawVal}`);
          patch[k] = n;
        }
      }

      const ctx = await openProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: createPreservingCliSession(existingSnap),
          playtest: ctx.playtest,
        });
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        const strictUiCraft = policy?.profile.uiCraftProfile === "fighting-ui-v1";
        const now = new Date().toISOString();
        const res = await orch.execute(
          {
            commandId: `cli-tune-${randomUUID()}`,
            projectId: ctx.project.projectId,
            expectedRevision: proj.pointers.previewRev ?? 0,
            expectedCasVersion: proj.pointers.casVersion,
            workerEpoch: proj.pointers.workerEpoch,
            kind: "tune_apply",
            tuningPatch: patch,
            createdAt: now,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          undefined,
          strictUiCraft ? { verificationTrack: "full_gate" } : undefined,
        );
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Tune rejected: ${res.errorMessage}` };
        }
        return publicationReceipt(ctx, res, `Committed v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`);
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "bind-fighting-ui") {
      const { dir, values } = parseProjectArgs(rest, [
        "--fighters",
        "--defender-hud",
        "--defender-hp",
        "--expected-revision",
      ]);
      const rawFighters = values.get("--fighters");
      const defenderHudId = values.get("--defender-hud");
      const defenderHpMetric = values.get("--defender-hp");
      const rawExpectedRev = values.get("--expected-revision");
      if (!rawFighters || !defenderHudId || !defenderHpMetric || rawExpectedRev === undefined) {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "Usage: pressmake bind-fighting-ui <dir> --fighters <id1,id2> --defender-hud <id> --defender-hp <metric> --expected-revision <n>",
        };
      }
      const fighterParts = rawFighters.split(",").map((s) => s.trim());
      if (fighterParts.length !== 2 || !fighterParts[0] || !fighterParts[1] || fighterParts[0] === fighterParts[1]) {
        throw new Error("--fighters requires two distinct comma-separated actor IDs (<id1,id2>)");
      }
      if (!/^\d+$/.test(rawExpectedRev)) {
        throw new Error(`Invalid --expected-revision "${rawExpectedRev}": must be a non-negative integer`);
      }
      const expectedRevision = Number(rawExpectedRev);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new Error(`Invalid --expected-revision "${rawExpectedRev}": must be a non-negative integer`);
      }

      const ctx = await openProject(dir, { recoverOnOpen: false });
      try {
        const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
        if (!sync) {
          throw new Error(`Project not found in ledger: ${ctx.project.projectId}`);
        }
        const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId, {
          leaseId: `maint-bind-fighting-ui-${randomUUID()}`,
          expectedWorkerEpoch: sync.workerEpoch,
        });
        try {
          const updated = ctx.ledger.bindFightingUiCraftProfile({
            projectId: ctx.project.projectId,
            binding: {
              fighterIds: [fighterParts[0], fighterParts[1]],
              defenderHudId,
              defenderHpMetric,
            },
            expectedRevision,
            expectedCasVersion: sync.casVersion,
            lease,
          });
          return {
            exitCode: 0,
            stdout: [
              `Bound trusted fighting-ui-v1 profile on "${ctx.project.name}" (${ctx.project.projectId})`,
              `  fighters:      ${updated.profile.fighterUiEvidence!.fighterIds.join(", ")}`,
              `  defenderHud:   ${updated.profile.fighterUiEvidence!.defenderHudId}`,
              `  defenderHp:    ${updated.profile.fighterUiEvidence!.defenderHpMetric}`,
              `  viewports:     ${updated.profile.viewports.map((vp) => vp.id).join(", ")}`,
              `  suite:         ${updated.expectedSuiteVersion}`,
            ].join("\n"),
            stderr: "",
          };
        } finally {
          ctx.ledger.releaseMaintenanceLease(ctx.project.projectId, lease.leaseId);
        }
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "rollback") {
      if (rest.length !== 1 && rest.length !== 2) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Usage: pressmake rollback [dir] <targetRevision>",
        };
      }

      const targetRev = parseRevision(rest.at(-1)!);
      const dir = rest.length === 2 ? rest[0]! : ".";
      const ctx = await openProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: createPreservingCliSession(existingSnap),
          playtest: ctx.playtest,
        });
        const now = new Date().toISOString();
        const res = await orch.execute({
          commandId: `cli-rb-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedRevision: proj.pointers.previewRev ?? 0,
          expectedCasVersion: proj.pointers.casVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "rollback",
          rollbackTargetRevision: targetRev,
          createdAt: now,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Rollback failed: ${res.errorMessage}` };
        }
        return publicationReceipt(ctx, res, `Rolled back preview to v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`);
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "publish") {
      const parsed = parsePublishArgs(rest);
      if (parsed.local && parsed.target) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Cannot combine --local with --target",
        };
      }
      let outZipPath: string | undefined;
      if (parsed.target === "byo-zip") {
        const out = parsed.out?.trim();
        if (!out) throw new Error("--out <zipPath> is required for --target byo-zip");
        if (!out.toLowerCase().endsWith(".zip")) throw new Error("--out must end with .zip for --target byo-zip");
        outZipPath = await localExportDestination(parsed.dir, out);
      }
      const ctx = await openProject(parsed.dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const revNum = parsed.revision ?? proj.pointers.previewRev;
        if (!revNum) {
          return { exitCode: 1, stdout: "", stderr: "No committed revision available to publish" };
        }
        const rev = ctx.ledger.getRevision(ctx.project.projectId, revNum);
        if (!rev) {
          return { exitCode: 1, stdout: "", stderr: `Revision v${revNum} not found` };
        }

        if (!parsed.target) {
          const domain = parsed.domain ?? "pmplay.gg";
          const url = buildPlayOriginUrl(domain, rev.artifactDigestLabel);
          await ctx.store.verifySealedArtifact(rev.artifactDigestHex);

          return {
            exitCode: 0,
            stdout: [
              `Prepared v${revNum}${parsed.local ? " (local)" : ""}. Live verification pending.`,
              `  Origin URL: ${url}`,
              `  Digest:     ${rev.artifactDigestHex}`,
            ].join("\n"),
            stderr: "",
          };
        }

        if (!DEPLOY_PROVIDER_IDS.includes(parsed.target as DeployProviderId)) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Unsupported publish --target "${parsed.target}". Expected one of: ${DEPLOY_PROVIDER_IDS.join(", ")}`,
          };
        }
        const target = parsed.target as DeployProviderId;
        const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
        const entry = verified.manifest.entry;
        const deployInput: DeployTargetInput = {
          artifactDir: verified.filesDir,
          artifactDigestHex: rev.artifactDigestHex,
          sourceDigestHex: rev.sourceRev,
          projectTitle: proj.name,
          entry,
          criticalPaths: criticalPublishAssetPaths(verified.manifest.files.map((file) => file.path)),
          verifyLive: !parsed.noVerifyLive,
          ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        };

        let receipt: DeployReceipt;
        if (outZipPath !== undefined) {
          const plannedLiveUrl = parsed.customDomain
            ? normalizeCustomHttpsUrl(parsed.customDomain, "BYO ZIP custom domain")
            : undefined;
          receipt = await new ByoZipDeployAdapter().deploy(deployInput, {
            outZipPath,
            ...(parsed.includeLaunchers ? { includeDoubleClickLaunchers: true } : {}),
            ...(plannedLiveUrl ? { plannedLiveUrl } : {}),
          });
        } else if (target === "cloudflare-pages") {
          const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
          if (!apiToken) {
            throw new Error("CLOUDFLARE_API_TOKEN environment variable is required for --target cloudflare-pages");
          }
          const accountId = (parsed.accountId ?? env.CLOUDFLARE_ACCOUNT_ID)?.trim();
          const projectName = parsed.projectName?.trim();
          if (!accountId) {
            throw new Error("--account-id (or CLOUDFLARE_ACCOUNT_ID) is required for --target cloudflare-pages");
          }
          if (!projectName) {
            throw new Error("--project-name is required for --target cloudflare-pages");
          }
          const customLiveUrl = parsed.customDomain
            ? normalizeCustomHttpsUrl(parsed.customDomain, "Cloudflare custom domain")
            : undefined;
          receipt = await new CloudflarePagesDeployAdapter().deploy(deployInput, {
            accountId,
            projectName,
            apiToken,
            ...(parsed.branch ? { branch: parsed.branch } : {}),
            ...(customLiveUrl ? { customLiveUrl } : {}),
          });
        } else if (target === "s3-r2") {
          const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
          const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
          const sessionToken = env.AWS_SESSION_TOKEN?.trim();
          if (!accessKeyId || !secretAccessKey) {
            throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables are required for --target s3-r2");
          }
          const bucket = parsed.bucket?.trim();
          const endpoint = (parsed.endpoint ?? env.AWS_ENDPOINT_URL)?.trim();
          const region = (parsed.region ?? env.AWS_REGION ?? "auto").trim();
          const rawPublicUrl = (parsed.publicBaseUrl ?? parsed.customDomain)?.trim();
          if (!bucket) {
            throw new Error("--bucket is required for --target s3-r2");
          }
          if (!endpoint) {
            throw new Error("--endpoint is required for --target s3-r2");
          }
          if (!rawPublicUrl) {
            throw new Error("--custom-domain (or --public-base-url) is required for --target s3-r2");
          }
          const publicBaseUrl = normalizeCustomHttpsUrl(rawPublicUrl, "S3/R2 public base URL");
          receipt = await new S3R2DeployAdapter().deploy(deployInput, {
            endpoint,
            bucket,
            region,
            accessKeyId,
            secretAccessKey,
            ...(sessionToken ? { sessionToken } : {}),
            ...(parsed.prefix ? { keyPrefix: parsed.prefix } : {}),
            publicBaseUrl,
          });
        } else {
          const token = env.GITHUB_TOKEN?.trim();
          if (!token) {
            throw new Error("GITHUB_TOKEN environment variable is required for --target github-pages");
          }
          const { owner, repo } = parseGitHubOwnerRepo(parsed.owner, parsed.repo);
          const cname = parsed.customDomain ? normalizeGitHubCname(parsed.customDomain) : undefined;
          receipt = await new GitHubPagesDeployAdapter().deploy(deployInput, {
            owner,
            repo,
            token,
            ...(parsed.branch ? { branch: parsed.branch } : {}),
            ...(cname ? { cname } : {}),
          });
        }

        if (receipt.verifiedLive === true) {
          ctx.ledger.publishVerifiedRevision(ctx.project.projectId, revNum);
        }

        const lines = [
          receipt.verifiedLive === true
            ? `Published verified v${revNum} via ${receipt.provider}`
            : target === "byo-zip"
              ? `Exported v${revNum} as an offline deployment ZIP`
              : `Uploaded v${revNum} via ${receipt.provider} (live verification pending)`,
          ...(receipt.liveUrl ? [`  Live URL:     ${receipt.liveUrl}`] : []),
          ...(receipt.localOutputPath ? [`  Output ZIP:   ${receipt.localOutputPath}`] : []),
          `  Deployment:   ${receipt.deploymentId}`,
          `  Files:        ${receipt.uploadedFileCount} uploaded, ${receipt.skippedFileCount} skipped (${receipt.totalBytes} bytes)`,
          `  Verified:     ${receipt.verifiedLive ? "yes" : "no"}`,
          `  Digest:       ${rev.artifactDigestHex}`,
          ...receipt.warnings.map((w) => `  Warning:      ${w}`),
        ];
        return {
          exitCode: 0,
          stdout: lines.join("\n"),
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "mcp") {
      const { help, workspaceDir } = parseMcpEntryArgs(rest);
      if (help) return { exitCode: 0, stdout: "Usage: pressmake mcp [--workspace <projectDir>] [projectDir]", stderr: "" };
      const session = await createMcpStudioSession(workspaceDir);
      await servePressMakeMcpStdio({ session }).done;
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `Unknown command: ${cmd}` };
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    return {
      exitCode: 1,
      stdout: jsonErrors ? JSON.stringify({ ok: false, error: message, rejectionReasons: [message] }) : "",
      stderr: message,
    };
  }
}

type RevisionTarget = { projectId: string; projectSessionId: string; revision: number };

// Resolve aliases such as /tmp on macOS even when the export directory doesn't exist yet.
async function canonicalExportPath(requested: string): Promise<string> {
  let ancestor = path.dirname(requested);
  for (;;) {
    try {
      return path.join(await realpath(ancestor), path.relative(ancestor, requested));
    } catch (err) {
      const parent = path.dirname(ancestor);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw err;
      ancestor = parent;
    }
  }
}

async function localExportDestination(dir: string, out: string): Promise<string> {
  const requested = await assertLocalNonNetworkRootAsync(out);
  await assertNoSymlinkPath(requested, { leaf: "file", allowMissing: true });
  const destination = await canonicalExportPath(requested);
  const parts = destination.toLowerCase().split(path.sep);
  if (parts.some((part, i) => part.replace(/[. ]+$/, "") === META_DIR_NAME && parts[i + 1] !== "exports")) {
    throw new Error("Exports inside .pressmake must stay in .pressmake/exports");
  }
  // The atomic exporter replaces its destination. Even an uncommitted ZIP can be source.
  const relative = path.relative(await localWorkspaceDir(dir), destination);
  if (relative.toLowerCase() === "index.html") throw new Error("Cannot overwrite the project's index.html");
  if (!isOutsideRoot(relative) && !isIgnoredSourceEntry(relative.split(path.sep)[0]!, 0)) {
    throw new Error("Cannot export into project source. Use .pressmake/exports or a path outside the project.");
  }
  return requested;
}

async function exportProject(
  host: StudioHost, target: RevisionTarget, workspace: string, out: string | undefined, asJson: boolean,
): Promise<CliReceipt> {
  const outHtmlPath = out ?? await localExportDestination(
    workspace, path.join(workspace, META_DIR_NAME, "exports", `v${target.revision}.html`),
  );
  const result = await host.exportSingleFileHtml({ ...target, outHtmlPath });
  return {
    exitCode: 0,
    stdout: asJson ? JSON.stringify({ ok: true, format: "single-html", revision: target.revision, ...result }) : [
      `Exported sealed v${target.revision} to ${result.outHtmlPath}`,
      `  Sealed manifest digest: ${result.artifactDigestHex}`,
      `  HTML SHA-256: ${result.htmlSha256Hex}`,
      `  HTML bytes: ${result.htmlBytes}`,
      `  Inlined entries: ${result.inlinedEntryCount} | Embedded assets: ${result.embeddedAssetCount}`,
    ].join("\n"),
    stderr: "",
  };
}

async function verifyRevision(
  host: StudioHost, target: RevisionTarget, skipIfAlreadyVerified: boolean, asJson: boolean,
  activeSecrets: readonly (string | undefined)[],
): Promise<CliReceipt> {
  const result = await host.runFullShipVerification({ ...target, skipIfAlreadyVerified });
  const { ok, revision, revisionRecord, verificationLevel, verificationTrack, needsFullShipCheck, evidenceId } = result;
  // A failed gate also records evidence. Only a verified cache hit leaves the revision unchanged.
  const workbenchEvidenceUpdated = !result.alreadyFullVerified && revisionRecord.evidenceId === evidenceId;
  const reasons = result.reasons.map(reason => redactSecrets(scrubCredentialPatterns(reason), activeSecrets));
  const artifactDigestHex = revisionRecord.artifactDigestHex;
  return {
    exitCode: ok ? 0 : 1,
    stdout: asJson ? JSON.stringify({
      ok, revision, artifactDigestHex, verificationLevel, verificationTrack, needsFullShipCheck,
      promotable: result.promotable, durationMs: result.durationMs,
      evidenceId, workbenchEvidenceUpdated, alreadyFullVerified: result.alreadyFullVerified ?? false, reasons,
    }) : [
      `Full ship check ${ok ? "PASSED" : "FAILED"} for v${revision} (${verificationLevel})`,
      `  Sealed manifest digest: ${artifactDigestHex}`,
      `  Verification track: ${verificationTrack} | needsFullShipCheck: ${needsFullShipCheck}`,
      `  Workbench evidence updated: ${workbenchEvidenceUpdated ? "yes" : "no"} (${evidenceId})`,
      ...reasons.map(reason => `  FAIL: ${reason}`),
    ].join("\n"),
    stderr: "",
  };
}

function parseProjectArgs(args: readonly string[], valueFlags: readonly string[], allowJson = false, booleanFlags: readonly string[] = []) {
  const hasDir = args[0] !== undefined && !args[0].startsWith("-");
  const dir = hasDir ? args[0]! : ".";
  const values = new Map<string, string>();
  const enabledFlags = new Set<string>();
  let asJson = false;
  for (let i = hasDir ? 1 : 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--json" && allowJson) {
      if (asJson) throw new Error("Duplicate option: --json");
      const next = args[i + 1];
      if (eq !== -1 || (next !== undefined && !next.startsWith("-"))) {
        throw new Error("--json does not take a value");
      }
      asJson = true;
      continue;
    }
    if (booleanFlags.includes(flag)) {
      const next = args[i + 1];
      if (eq !== -1 || (next !== undefined && !next.startsWith("-"))) throw new Error(`${flag} does not take a value`);
      if (enabledFlags.has(flag)) throw new Error(`Duplicate option: ${flag}`);
      enabledFlags.add(flag);
      continue;
    }
    if (!valueFlags.includes(flag)) throw new Error(`Unexpected argument: ${arg}`);
    if (values.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    const rawValue = eq === -1 ? args[++i] : arg.slice(eq + 1);
    const value = rawValue?.trim();
    const negativeNumber = (flag === "--seed" || flag === "--expected-revision") && /^-\d+$/.test(value ?? "");
    if (!value || (value.startsWith("-") && !negativeNumber)) {
      throw new Error(`${flag} requires a non-empty value`);
    }
    values.set(flag, value);
  }
  return { dir, values, asJson, enabledFlags };
}

function parseRevision(raw: string): number {
  const revision = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`Invalid revision number: ${raw}. Expected a positive safe integer.`);
  }
  return revision;
}

interface ParsedPublishArgs {
  dir: string;
  revision?: number;
  domain?: string;
  local: boolean;
  target?: string;
  out?: string;
  accountId?: string;
  projectName?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  publicBaseUrl?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  customDomain?: string;
  noVerifyLive: boolean;
  includeLaunchers: boolean;
}

const PUBLISH_VALUE_FLAGS = new Set([
  "--domain",
  "--target",
  "--out",
  "--account-id",
  "--project-name",
  "--bucket",
  "--region",
  "--endpoint",
  "--prefix",
  "--public-base-url",
  "--owner",
  "--repo",
  "--branch",
  "--custom-domain",
]);

function parsePublishArgs(args: readonly string[]): ParsedPublishArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  let local = false;
  let noVerifyLive = false;
  let includeLaunchers = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--local") {
      local = true;
      continue;
    }
    if (token === "--no-verify-live") {
      noVerifyLive = true;
      continue;
    }
    if (token === "--include-launchers") {
      includeLaunchers = true;
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0 && PUBLISH_VALUE_FLAGS.has(token.slice(0, eqIdx))) {
      const flag = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      if (!val.trim()) throw new Error(`${flag} requires a non-empty value`);
      if (values.has(flag)) throw new Error(`Duplicate option: ${flag}`);
      values.set(flag, val);
      continue;
    }
    if (PUBLISH_VALUE_FLAGS.has(token)) {
      const next = args[i + 1];
      if (!next?.trim() || next.startsWith("--")) {
        throw new Error(`${token} requires a value`);
      }
      if (values.has(token)) throw new Error(`Duplicate option: ${token}`);
      values.set(token, next);
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`Unknown publish flag: ${token}`);
    }
    positionals.push(token);
  }

  let dir = ".";
  let revision: number | undefined;
  if (positionals.length === 1) {
    if (/^\d+$/.test(positionals[0]!)) {
      revision = parseRevision(positionals[0]!);
    } else {
      dir = positionals[0]!;
    }
  } else if (positionals.length === 2) {
    dir = positionals[0]!;
    revision = parseRevision(positionals[1]!);
  } else if (positionals.length > 2) {
    throw new Error("Usage: pressmake publish [dir] [revision] [options]");
  }

  return {
    dir,
    ...(revision !== undefined ? { revision } : {}),
    ...(values.has("--domain") ? { domain: values.get("--domain")! } : {}),
    local,
    ...(values.has("--target") ? { target: values.get("--target")!.trim() } : {}),
    ...(values.has("--out") ? { out: values.get("--out")! } : {}),
    ...(values.has("--account-id") ? { accountId: values.get("--account-id")! } : {}),
    ...(values.has("--project-name") ? { projectName: values.get("--project-name")! } : {}),
    ...(values.has("--bucket") ? { bucket: values.get("--bucket")! } : {}),
    ...(values.has("--region") ? { region: values.get("--region")! } : {}),
    ...(values.has("--endpoint") ? { endpoint: values.get("--endpoint")! } : {}),
    ...(values.has("--prefix") ? { prefix: values.get("--prefix")! } : {}),
    ...(values.has("--public-base-url") ? { publicBaseUrl: values.get("--public-base-url")! } : {}),
    ...(values.has("--owner") ? { owner: values.get("--owner")! } : {}),
    ...(values.has("--repo") ? { repo: values.get("--repo")! } : {}),
    ...(values.has("--branch") ? { branch: values.get("--branch")! } : {}),
    ...(values.has("--custom-domain") ? { customDomain: values.get("--custom-domain")! } : {}),
    noVerifyLive,
    includeLaunchers,
  };
}

function normalizeCustomHttpsUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  return assertStrictHttpsUrl(candidate, label).toString();
}

function normalizeGitHubCname(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("://")) {
    const parsed = assertStrictHttpsUrl(trimmed, "GitHub Pages custom domain");
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.port) {
      throw new Error("GitHub Pages --custom-domain must be a bare hostname without path, port, or query");
    }
    return parsed.hostname;
  }
  return trimmed;
}

function parseGitHubOwnerRepo(
  ownerFlag: string | undefined,
  repoFlag: string | undefined,
): { owner: string; repo: string } {
  const rawRepo = repoFlag?.trim() ?? "";
  if (!rawRepo) {
    throw new Error("--repo <owner/repo> is required for --target github-pages");
  }
  if (rawRepo.includes("/")) {
    const parts = rawRepo.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error("--repo must be formatted as <owner>/<repo>");
    }
    if (ownerFlag?.trim() && ownerFlag.trim() !== parts[0]) {
      throw new Error(`Conflicting --owner (${ownerFlag.trim()}) and --repo (${rawRepo})`);
    }
    return { owner: parts[0]!, repo: parts[1]! };
  }
  const owner = ownerFlag?.trim();
  if (!owner) {
    throw new Error("--repo must be formatted as <owner>/<repo> (or pass --owner <owner> --repo <repo>)");
  }
  return { owner, repo: rawRepo };
}

function makeIdleSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "cli-local",
    modelId: "deterministic",
    headerJson: JSON.stringify({ type: "session", id: "cli-idle" }),
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}
