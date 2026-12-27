import { createRestrictedWorkspaceOps, formatProjectDiagnostic, resolveHealthyTempDir } from "@pressmake/core";
import { buildProjectMap, readProjectMapFiles } from "@pressmake/core/authoring";
import { renameSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CompilationReceiptCache } from "../../session/compilation-receipt-cache.js";
import {
  DesignConstraintsSchema,
  GameConfigSchema,
  formatCreatorJsonFileSchemaHint,
  type BuiltArtifact,
  type DesignConstraints,
  type MultiSeedSimulationReport,
  type PlaytestEvidence,
  type ProjectMeta,
  type UiLayoutAuditIssue,
  type ValidationIssue,
} from "@pressmake/protocol";
import { copyTrackedWorkspace } from "@pressmake/core";
import {
  UI_LAYOUT_REPAIR_GUARDRAIL,
  effectiveWebGLRequirement,
  rankAndCapUiLayoutFixHints,
  type PlaySessionViewportId,
  compareBehavior,
  type BehaviorSummary,
  type PlayDiagnostic,
  type PlaySessionActionStepResult,
  type UiLayoutAuditReport,
} from "@pressmake/playtest/kernel";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  resolveBlank3dProjectPolicyBinding,
} from "../../project-lifecycle.js";
import type { SubmitAgentTurnRequest } from "../../rpc.js";
import {
  DEFAULT_PLAY_SESSION_MAX_CONCURRENT,
  PlanStaleError,
  type InteractiveTurnContext,
  type OpenProjectSession,
  type PendingPlan,
  type SimulateGameRequest,
  type StudioHostOpsContext,
  type StudioHostOptions,
  type StudioPlaySessionActionRequest,
  type StudioPlaySessionActionResult,
} from "../types.js";

type SessionRequest = Omit<StudioPlaySessionActionRequest, "viewport"> & { viewport?: PlaySessionViewportId };
type SessionDetails = {
  frameMetadata?: StudioPlaySessionActionResult["frameMetadata"];
  diagnostics?: PlayDiagnostic[];
  firstError?: PlayDiagnostic;
  failedStep?: PlaySessionActionStepResult;
  affectedState?: { phase?: string; tick?: number; subsequentSteps: number };
};
type SessionResult = Omit<StudioPlaySessionActionResult, "viewport"> & SessionDetails & { viewport?: PlaySessionViewportId };

function observation(res: SessionDetails & {
  viewport: PlaySessionViewportId;
  frames?: readonly { dataUrl: string }[];
  screenshotDataUrls?: string[];
  pageErrors: string[];
  consoleErrors: string[];
}) {
  const errorMessage = res.firstError?.message ?? res.pageErrors[0] ?? res.consoleErrors[0];
  const screenshots = res.frames?.length ? res.frames.map(f => f.dataUrl) : res.screenshotDataUrls;
  return {
    viewport: res.viewport,
    ok: !errorMessage,
    ...(errorMessage ? { errorMessage } : {}),
    ...(res.firstError ? { firstError: res.firstError } : {}),
    ...(res.diagnostics ? { diagnostics: res.diagnostics } : {}),
    ...(screenshots ? { screenshotDataUrls: screenshots } : {}),
    ...(res.frameMetadata ? { frameMetadata: res.frameMetadata } : {}),
  };
}

export function formatUiLayoutFixHintLine(hint: UiLayoutAuditIssue): string {
  return (
    `[${hint.viewport}/${hint.code}/${hint.severity}] target="${hint.target}" ` +
    `rect=[${hint.rectCss.join(",")}]` +
    (hint.blocker ? ` blocker="${hint.blocker}"` : "") +
    ` safeRect=[${hint.safeRectCss.join(",")}]` +
    (hint.screenshotRef ? ` frame="${hint.screenshotRef}"` : "") +
    `: ${hint.hint}`
  );
}

export function enrichPlaySessionUiLayoutAudit(
  uiLayoutAudit?: UiLayoutAuditReport,
  explicitHints?: readonly UiLayoutAuditIssue[],
): {
  uiLayoutAudit?: Record<string, unknown>;
  uiLayoutFixHints: UiLayoutAuditIssue[];
  summarySuffix: string;
} {
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    explicitHints?.length ? explicitHints : uiLayoutAudit?.fixHints ?? uiLayoutAudit?.findings ?? [],
    5,
  );
  if (!uiLayoutAudit && uiLayoutFixHints.length === 0) {
    return { uiLayoutFixHints: [], summarySuffix: "" };
  }
  const enriched: Record<string, unknown> = {
    ...(uiLayoutAudit ? (uiLayoutAudit as unknown as Record<string, unknown>) : {}),
    findings: uiLayoutFixHints,
    fixHints: uiLayoutFixHints,
    uiLayoutFixHints,
    ...(uiLayoutFixHints.length > 0 ? { repairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL } : {}),
  };
  if (uiLayoutFixHints.length === 0) {
    return { uiLayoutAudit: enriched, uiLayoutFixHints, summarySuffix: "" };
  }
  const topLines = uiLayoutFixHints.slice(0, 3).map(formatUiLayoutFixHintLine).join("; ");
  const summarySuffix =
    ` | uiLayoutFixHints(${uiLayoutFixHints.length}): ${topLines}` +
    ` | Repair rule: ${UI_LAYOUT_REPAIR_GUARDRAIL}`;
  return { uiLayoutAudit: enriched, uiLayoutFixHints, summarySuffix };
}

export function extractCandidatePlaytestUiLayoutHints(
  evidence: Pick<PlaytestEvidence, "qualityAssessment">,
): {
  uiLayoutFixHints: UiLayoutAuditIssue[];
  repairGuidance?: string;
  checklistLines: string[];
  summaryNote?: string;
} {
  const uiLayoutFixHints = rankAndCapUiLayoutFixHints(
    evidence.qualityAssessment?.uiLayoutFixHints ?? [],
    5,
  );
  if (uiLayoutFixHints.length === 0) {
    return { uiLayoutFixHints: [], checklistLines: [] };
  }
  const repairGuidance = UI_LAYOUT_REPAIR_GUARDRAIL;
  const checklistLines = [
    ...uiLayoutFixHints.map((hint) => `UI Layout Fix Hint: ${formatUiLayoutFixHintLine(hint)}`),
    `UI Layout Repair Guardrail: ${repairGuidance}`,
  ];
  const topSummary = uiLayoutFixHints.slice(0, 3).map(formatUiLayoutFixHintLine).join("; ");
  return {
    uiLayoutFixHints,
    repairGuidance,
    checklistLines,
    summaryNote: `UI layout fix hints (${uiLayoutFixHints.length}): ${topSummary}. ${repairGuidance}`,
  };
}

const MINIMAL_GAME_CONFIG_EXAMPLE = Object.freeze(
  GameConfigSchema.parse({
    schemaVersion: 1,
    specs: [
      {
        key: "moveSpeed",
        label: "Move Speed",
        type: "number",
        min: 100,
        max: 400,
        step: 10,
        defaultValue: 240,
        category: "feel",
      },
    ],
    values: { moveSpeed: 240 },
  }),
);

// Hosts can also run against a protocol that still requires two colours.
// In that case omit the example instead of proposing an arbitrary palette.
const MINIMAL_DESIGN_CONSTRAINTS_EXAMPLE = DesignConstraintsSchema.safeParse({
  schemaVersion: 1,
  gameTitle: "My Game",
  engineId: "phaser-2d",
  coreFantasy: "Core player fantasy",
  coreLoop: "Core gameplay loop",
  keyChoices: ["Primary tactical choice"],
  lockedRules: [],
  visualDirection: {
    palette: [],
    camera: "2D fixed or follow camera",
    readabilityHierarchy: ["Hero and interactive targets"],
    uiSafeZones: "Keep playfield unobstructed with safe-area HUD.",
    referenceAssetHashes: [],
  },
  audioDirection: {
    mood: "Upbeat arcade",
    eventCues: [],
  },
});

const KNOWN_JSON_SCHEMA_FILE_RE = /(?:^|[\s("'`])((?:src\/)?(?:config\.json|assets\.manifest\.json)|design-constraints\.json)(?=$|[\s)"'`:,])/i;

function normalizeSchemaFilePath(rawFile?: string, message?: string): string {
  const explicit = rawFile?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (explicit) return explicit;
  const matched = message?.match(KNOWN_JSON_SCHEMA_FILE_RE)?.[1];
  return matched ? matched.replace(/\\/g, "/").replace(/^\.\//, "") : "";
}

function parseSchemaIssuePath(message: string): (string | number)[] {
  const colonIdx = message.indexOf(":");
  if (colonIdx <= 0) return [];
  const head = message.slice(0, colonIdx).trim();
  if (!head || head === "(root)" || /\s/.test(head)) return [];
  return head
    .split(/[/.]/)
    .filter(Boolean)
    .map((part) => (/^(?:0|[1-9][0-9]{0,5})$/.test(part) ? Number(part) : part));
}

function resolveCandidateJsonSchemaHint(relPath: string, issuePath: readonly (string | number)[]): string | null {
  if (!relPath) return null;
  const protocolHint = formatCreatorJsonFileSchemaHint(relPath, issuePath);
  if (protocolHint) return protocolHint;
  if (relPath === "src/config.json" || relPath === "config.json") {
    return (
      `src/config.json requires schemaVersion:1, specs[], and values{} matching every declared spec key ` +
      `(category: feel|difficulty|presentation|accessibility; number values on min+k*step within [min,max]). ` +
      `Minimal valid JSON: ${JSON.stringify(MINIMAL_GAME_CONFIG_EXAMPLE)} (empty: {"schemaVersion":1,"specs":[],"values":{}})`
    );
  }
  if (relPath === "design-constraints.json") {
    return (
      `design-constraints.json: keep existing valid fields; required keys include schemaVersion:1, gameTitle, engineId, ` +
      `coreFantasy, coreLoop, keyChoices[>=1], lockedRules[], visualDirection{palette[],camera,readabilityHierarchy[>=1],uiSafeZones}, ` +
      `audioDirection{mood,eventCues[]}. Preserve the existing palette and any creator-specified colours.` +
      (MINIMAL_DESIGN_CONSTRAINTS_EXAMPLE.success
        ? ` Leave an unspecified palette empty. Minimal valid JSON: ${JSON.stringify(MINIMAL_DESIGN_CONSTRAINTS_EXAMPLE.data)}`
        : "")
    );
  }
  return null;
}

function messageAlreadyHasSchemaHint(text: string, relPath: string, hint: string): boolean {
  if (text.includes(hint)) return true;
  if (relPath === "src/assets.manifest.json" || relPath === "assets.manifest.json") {
    return text.includes('empty minimal manifest is {"schemaVersion":1,"slots":[]}');
  }
  if (relPath === "design-constraints.json") {
    if (hint.includes("Minimal experienceProbe:")) {
      return text.includes("Minimal experienceProbe:");
    }
    return /"visualDirection"\s*:\s*\{[^{}]*"palette"\s*:\s*\[/.test(text);
  }
  if (relPath === "src/config.json" || relPath === "config.json") {
    return text.includes('{"schemaVersion":1,"specs":[],"values":{}}');
  }
  return false;
}

export function formatCandidateValidationErrors(issues: readonly ValidationIssue[], sourceRoot?: string): string[] {
  const errorIssues = issues.filter((i) => i.severity === "error");
  const existingText = errorIssues.map(issue => issue.message).join("\n");
  const lines: string[] = [];
  const seenHints = new Set<string>();
  const hintsToAppend: string[] = [];

  for (const issue of errorIssues) {
    lines.push(formatProjectDiagnostic(issue, sourceRoot));

    if (issue.code === "SCHEMA_INVALID") {
      const relPath = normalizeSchemaFilePath(issue.file, issue.message);
      const issuePath = parseSchemaIssuePath(issue.message);
      const hint = resolveCandidateJsonSchemaHint(relPath, issuePath);
      if (hint && !seenHints.has(hint) && !messageAlreadyHasSchemaHint(existingText, relPath, hint)) {
        seenHints.add(hint);
        hintsToAppend.push(`Schema hint (${relPath}): ${hint}`);
      }
    }
  }

  return [...lines, ...hintsToAppend];
}

export function formatCandidateValidationFailure(errors: readonly string[]): string {
  const enriched = [...errors];
  const existingText = errors.join("\n");
  const seenHints = new Set<string>();

  for (const err of errors) {
    if (!err.includes("SCHEMA_INVALID")) continue;
    const relPath = normalizeSchemaFilePath(undefined, err);
    if (!relPath) continue;
    const afterCode = err.replace(/^SCHEMA_INVALID(?:\s*\([^)]*\))?:\s*/, "");
    const issuePath = parseSchemaIssuePath(afterCode);
    const hint = resolveCandidateJsonSchemaHint(relPath, issuePath);
    if (hint && !seenHints.has(hint) && !messageAlreadyHasSchemaHint(existingText, relPath, hint)) {
      seenHints.add(hint);
      enriched.push(`Schema hint (${relPath}): ${hint}`);
    }
  }

  return `Candidate validation failed: ${enriched.join("; ")}`;
}

// Only inspect the prepared copy. A bounded source map can silence a redundant
// suggestion, never grant edit scope or establish a runtime effect.
async function candidateTuningHint(workCopy: string, signal?: AbortSignal) {
  const ops = createRestrictedWorkspaceOps(workCopy);
  const config = await ops.readText("src/config.json")
    .then(text => GameConfigSchema.parse(JSON.parse(text))).catch(() => undefined);
  if (!config) return "Optional live tuning: config unavailable or invalid. No controls inferred.";
  const controls = config.specs.filter(s => s.type === "number" && s.max > s.min && s.category !== "accessibility");
  if (!controls.length) return "No adjustable numeric gameplay or presentation specs found. If useful, wire the requested cue to a number in src/config.json specs and values.";
  const declared = controls.flatMap(s => s.type === "number" && s.liveFeel ? [{ key: s.key, axis: s.liveFeel.axis }] : []);
  if (!declared.length) return "Adjustable numbers found but no liveFeel. If the key cue has a clear direction, add liveFeel to its number spec, retaining one visible owner via tuningKeys. Compare the cue at two values.";
  try {
    const files = await readProjectMapFiles(await ops.listFiles(), (file, maxFileBytes) =>
      ops.readBytes(file, { maxFileBytes, ...(signal ? { signal } : {}) }), signal ? { signal } : {});
    const { bindings } = buildProjectMap({ files });
    // Only repeat protocol enums, never author-controlled keys, labels or paths.
    const missing = new Set<string>();
    const shared = new Set<string>();
    for (const { key, axis } of declared) {
      const matches = bindings.filter(b => b.tuningKeys.includes(key));
      if (!matches.length) missing.add(axis);
      if (new Set(matches.map(b => b.objectId)).size > 1 ||
          new Set(matches.flatMap(b => b.sceneId ?? [])).size > 1) shared.add(axis);
    }
    if (!missing.size && !shared.size) return;
    return [
      "liveFeel declared.",
      missing.size && "Limited source evidence for " + [...missing].join(", ") + ". Dynamic bindings may already work.",
      shared.size && "Multiple possible owners for " + [...shared].join(", ") + ".",
      "Check one visible owner per key via tuningKeys, projected screenBounds for picking and actual getTuning after a live change.",
    ].filter(Boolean).join(" ");
  } catch {
    signal?.throwIfAborted();
    return "liveFeel declared. Source map unavailable. Check object tuningKeys and readback in play.";
  }
}

export async function buildCandidateInspectionOp(
  ctx: Pick<OpenProjectSession, "engine" | "store">,
  candidateWorkspaceDir: string,
  tmpBase: string,
  signal?: AbortSignal,
  prepareSnapshot?: (workspaceDir: string) => Promise<void>,
  compilationCache?: CompilationReceiptCache,
  snapshot?: { expectedCandidateSourceRev?: string; sealPreparedSource?: boolean; inspectTuning?: boolean },
): Promise<{ artifact: BuiltArtifact; design: DesignConstraints; tuningHint?: string; candidateSourceDigest: string;
  preparedSourceDigest: string } | { errors: string[]; candidateSourceDigest?: string; preparedSourceDigest?: string }> {
  const workCopy = path.join(tmpBase, "work");
  try {
    const before = await ctx.store.computeSourceDigest(candidateWorkspaceDir, signal);
    if (snapshot?.expectedCandidateSourceRev && before !== snapshot.expectedCandidateSourceRev) {
      throw new Error("Candidate source changed before snapshot");
    }
    await copyTrackedWorkspace(candidateWorkspaceDir, workCopy, signal);
    const [copied, after] = await Promise.all([
      ctx.store.computeSourceDigest(workCopy, signal),
      ctx.store.computeSourceDigest(candidateWorkspaceDir, signal),
    ]);
    if (before !== copied || before !== after) return { errors: ["Workspace changed while preparing the preview snapshot"] };
    await prepareSnapshot?.(workCopy);
    await ctx.engine.prepareCandidateWorkspace?.(workCopy);
    signal?.throwIfAborted();
    // Author grants refer to the original copy. Evidence and checkpoints must
    // refer to the actual build inputs, which may include host-provided assets.
    const preparedSourceDigest = snapshot?.sealPreparedSource
      ? (await ctx.store.snapshotSource(workCopy, signal)).sourceRev
      : await ctx.store.computeSourceDigest(workCopy, signal);
    const limits = signal ? { signal } : {};
    const designDoc: unknown = JSON.parse(await readFile(path.join(workCopy, "design-constraints.json"), "utf8"));
    const parsedDesign = DesignConstraintsSchema.safeParse(designDoc);
    // Keep the engine's full issue list. Supply the protocol example even for
    // adapters that omit per-field validation diagnostics.
    const probeIssues: ValidationIssue[] = parsedDesign.success ? [] : parsedDesign.error.issues
      .filter(issue => issue.path[0] === "experienceProbe")
      .map(issue => ({ severity: "error", code: "SCHEMA_INVALID", file: "design-constraints.json",
        message: issue.path.join(".") + ": " + issue.message }));
    const validationErrors = async (issues: readonly ValidationIssue[]) => formatCandidateValidationErrors(
      issues.some(issue => issue.code === "SCHEMA_INVALID" && issue.message.includes("experienceProbe"))
        ? issues : [...issues, ...probeIssues], await realpath(workCopy));
    const outDir = path.join(tmpBase, "out");
    const checkedFailure = async (issues: readonly ValidationIssue[]) => {
      signal?.throwIfAborted();
      await ctx.store.verifyWorkspaceMatchesSourceRev(workCopy, preparedSourceDigest);
      return { errors: await validationErrors(issues), candidateSourceDigest: copied, preparedSourceDigest };
    };
    const checkedBuild = async (artifact: BuiltArtifact) => {
      signal?.throwIfAborted();
      const tuningHint = snapshot?.inspectTuning ? await candidateTuningHint(workCopy, signal) : undefined;
      if ((artifact.builtFromSourceRev !== undefined && artifact.builtFromSourceRev !== preparedSourceDigest) ||
          await ctx.store.computeSourceDigest(workCopy, signal) !== preparedSourceDigest) {
        throw new Error("Candidate build does not match the prepared source snapshot");
      }
      return { design: parsedDesign.success ? parsedDesign.data : DesignConstraintsSchema.parse(designDoc),
        ...(tuningHint ? { tuningHint } : {}), candidateSourceDigest: copied, preparedSourceDigest, artifact };
    };
    if (compilationCache) {
      const compiled = await compilationCache.validateAndBuildWithReceipt(
        ctx.engine,
        workCopy,
        outDir,
        { timeoutMs: 120_000, ...limits },
      );
      if (!compiled.validation.ok || !compiled.artifact || probeIssues.length) {
        return await checkedFailure(compiled.validation.issues);
      }
      return await checkedBuild(compiled.artifact);
    }
    const validation = await ctx.engine.validate(workCopy, { timeoutMs: 30_000, ...limits });
    if (!validation.ok || probeIssues.length) {
      return await checkedFailure(validation.issues);
    }
    return await checkedBuild(await ctx.engine.build(workCopy, outDir, { timeoutMs: 120_000, ...limits }));
  } finally {
    await rm(workCopy, { recursive: true, force: true }).catch(() => {});
  }
}

// Only compare diagnostic observations from the same project session and
// workspace. Nothing here participates in the evidence cache or promotion.
const recentBehavior = new WeakMap<OpenProjectSession, Array<{ workspace: string; sample: BehaviorSummary }>>();
export function candidateBehavior(
  ctx: OpenProjectSession, workspace: string, artifactDigestHex: string, report: object,
) {
  const samples: BehaviorSummary[] = "behaviorSummaries" in report && Array.isArray(report.behaviorSummaries)
    ? report.behaviorSummaries.filter(sample => sample?.artifactDigestHex === artifactDigestHex).slice(0, 20) : [];
  if (!samples.length) return {};
  const history = recentBehavior.get(ctx) ?? [];
  const behaviorDeltas = samples.flatMap(sample => {
    for (const entry of history) {
      if (entry.workspace !== workspace || entry.sample.artifactDigestHex === artifactDigestHex) continue;
      const comparison = compareBehavior(entry.sample, sample);
      if (comparison) return [comparison];
    }
    return [];
  });
  recentBehavior.set(ctx, [...samples.map(sample => ({ workspace, sample: structuredClone(sample) })), ...history].slice(0, 60));
  return { behaviorSummaries: samples, behaviorDeltas };
}

export async function simulateCandidateWorkspaceOp(
  host: StudioHostOpsContext,
  params: SimulateGameRequest & { simulateGameOverride?: StudioHostOptions["simulateGame"] },
): Promise<MultiSeedSimulationReport> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  const simulator = params.simulateGameOverride ?? host.simulateGame;
  if (!simulator) throw new Error("Game simulation is not enabled for this host");
  const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
  if (!policy) throw new Error("Project has no trusted playtest policy");
  const signal = params.signal;
  signal?.throwIfAborted();
  const tmpBase = await mkdtemp(path.join(resolveHealthyTempDir(), "pm-inturn-sim-"));
  try {
    const built = await buildCandidateInspectionOp(ctx, params.candidateWorkspaceDir, tmpBase, signal, undefined, host.compilationCache);
    if ("errors" in built) throw new Error(`Candidate validation failed: ${built.errors.join("; ")}`);
    signal?.throwIfAborted();
    const report = await simulator({
      artifact: built.artifact,
      sceneId: params.sceneId ?? policy.profile.defaultSceneId,
      gameplayMode: policy.profile.gameplayMode ?? "action",
      ...(params.seeds ? { seeds: params.seeds } : {}),
      ...(params.durationMsPerSeed !== undefined ? { durationMsPerSeed: params.durationMsPerSeed } : {}),
      ...(params.strategies ? { strategies: params.strategies } : {}),
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    return { ...report, ...candidateBehavior(ctx, params.candidateWorkspaceDir, built.artifact.artifactDigestHex, report) };
  } finally {
    await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

// The existing host facade uses the two-preset signature. The operation
// accepts the full backend viewport set, including a rotated session.
export function handlePlaySessionActionOp(
  host: StudioHostOpsContext, params: StudioPlaySessionActionRequest, turnContext?: InteractiveTurnContext,
): Promise<StudioPlaySessionActionResult & SessionDetails>;
export function handlePlaySessionActionOp(
  host: StudioHostOpsContext, params: SessionRequest, turnContext?: InteractiveTurnContext,
): Promise<SessionResult>;
export async function handlePlaySessionActionOp(
  host: StudioHostOpsContext,
  params: SessionRequest,
  turnContext?: InteractiveTurnContext,
): Promise<SessionResult> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  const signal = params.signal && turnContext?.signal
    ? AbortSignal.any([params.signal, turnContext.signal])
    : (params.signal ?? turnContext?.signal);
  try {
    signal?.throwIfAborted();
    const manager = await host.getOrCreatePlaySessionManager();

    if (params.action === "open") {
      const candidateWorkspaceDir = params.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir;
      if (host.getPlaySessionBuildsInFlight() >= DEFAULT_PLAY_SESSION_MAX_CONCURRENT) {
        throw new Error("Too many play session candidates are being built; retry after an open completes");
      }
      host.setPlaySessionBuildsInFlight(host.getPlaySessionBuildsInFlight() + 1);
      let tmpBase: string | undefined;
      try {
        tmpBase = await mkdtemp(path.join(resolveHealthyTempDir(), "pm-host-playsess-"));
        const candidate = await buildCandidateInspectionOp(ctx, candidateWorkspaceDir, tmpBase, signal, turnContext?.beforeBuild, host.compilationCache, params);
        if ("errors" in candidate) {
          await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
          const failureText = formatCandidateValidationFailure(candidate.errors);
          return {
            ok: false,
            action: "open",
            errorMessage: failureText,
            summary: failureText,
          };
        }
        if (params.expectedCandidateSourceRev && candidate.candidateSourceDigest !== params.expectedCandidateSourceRev) {
          throw new Error("Candidate changed before opening the requested session");
        }
        host.assertNotClosing(ctx);
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        const usedSeed = params.seed ?? policy?.profile.defaultSeed;
        const usedSceneId = params.sceneId ?? policy?.profile.defaultSceneId;
        const opened = await manager.open({
          artifact: candidate.artifact,
          ...(params.viewport ? { viewport: params.viewport } : {}),
          ...(usedSeed !== undefined ? { seed: usedSeed } : {}),
          ...(usedSceneId ? { sceneId: usedSceneId } : {}),
          ...(policy?.profile.requiresWebGL !== undefined ? {
            requiresWebGL: effectiveWebGLRequirement(ctx.project, policy.profile.requiresWebGL),
          } : {}),
          ...(policy?.profile.waivedConsolePatterns ? { waivedConsolePatterns: policy.profile.waivedConsolePatterns } : {}),
          ...(policy?.profile.sceneAuditPolicy ? { sceneAuditPolicy: policy.profile.sceneAuditPolicy } : {}),
          ...(signal ? { signal } : {}),
        });
        try {
          if (params.expectedCandidateSourceRev &&
              await ctx.store.computeSourceDigest(candidateWorkspaceDir, signal) !== candidate.candidateSourceDigest) {
            throw new Error("Candidate changed while opening the requested session");
          }
          signal?.throwIfAborted();
          host.assertNotClosing(ctx);
        } catch (err) {
          await manager.close({ sessionId: opened.sessionId }).catch(() => {});
          throw err;
        }
        if (!manager.listSessionIds().includes(opened.sessionId)) {
          throw new Error("Play session closed before its build could be registered");
        }
        host.playSessionTmpDirs.set(opened.sessionId, tmpBase);
        turnContext?.sessionIds?.add(opened.sessionId);
        if (opened.snapshot && !opened.firstError && !opened.consoleErrors.length && !opened.pageErrors.length) {
          turnContext?.onCandidate?.({
            artifact: candidate.artifact, tmpDir: tmpBase,
            ...(usedSeed !== undefined ? { seed: usedSeed } : {}),
            ...(usedSceneId !== undefined ? { sceneId: usedSceneId } : {}),
          });
        }
        return {
          action: "open",
          candidateSourceDigest: candidate.candidateSourceDigest,
          preparedSourceDigest: candidate.preparedSourceDigest,
          artifactDigestHex: candidate.artifact.artifactDigestHex,
          sessionId: opened.sessionId,
          ...observation(opened),
          url: opened.url,
          snapshot: opened.snapshot as Record<string, unknown> | null,
          interactiveElements: opened.interactiveElements,
          consoleErrors: opened.consoleErrors,
          pageErrors: opened.pageErrors,
          summary: `Opened ${opened.viewport} play session ${opened.sessionId} (${opened.interactiveElements.length} interactive element(s))`,
        };
      } catch (err) {
        if (tmpBase) await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
        throw err;
      } finally {
        host.setPlaySessionBuildsInFlight(host.getPlaySessionBuildsInFlight() - 1);
      }
    }

    if (params.action === "close") {
      const sid = params.sessionId?.trim();
      if (sid) {
        if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
          return {
            ok: false,
            action: "close",
            sessionId: sid,
            errorMessage: `Play session ${sid} does not belong to the active turn`,
          };
        }
        const res = await manager.close({ sessionId: sid });
        turnContext?.sessionIds?.delete(sid);
        await host.cleanupPlaySessionTmpDir(sid);
        return {
          ok: true,
          action: "close",
          sessionId: res.sessionId,
          closed: res.closed,
          summary: res.closed ? `Closed play session ${res.sessionId}` : `Play session ${res.sessionId} was already closed`,
        };
      }
      if (turnContext?.sessionIds) {
        const ids = [...turnContext.sessionIds];
        turnContext.sessionIds.clear();
        await Promise.allSettled(ids.map((id) => manager.close({ sessionId: id })));
        await Promise.allSettled(ids.map((id) => host.cleanupPlaySessionTmpDir(id)));
        return {
          ok: true,
          action: "close",
          closed: true,
          summary: `Closed ${ids.length} turn play session(s)`,
        };
      }
      await host.closeAllPlaySessions();
      return {
        ok: true,
        action: "close",
        closed: true,
        summary: "Closed all active play sessions",
      };
    }

    const sid = params.sessionId?.trim();
    if (!sid) {
      return {
        ok: false,
        action: params.action,
        errorMessage: `sessionId is required for play session action "${params.action}"`,
      };
    }
    if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
      return {
        ok: false,
        action: params.action,
        sessionId: sid,
        errorMessage: `Play session ${sid} does not belong to the active turn`,
      };
    }

    if (params.action === "act") {
      const res = await manager.act({
        sessionId: sid,
        actions: params.actions ?? [],
        ...(signal ? { signal } : {}),
      });
      const failedSteps = res.actionResults.filter((r) => !r.ok).length;
      const failedStep = res.failedStep ?? res.actionResults.find(step => !step.ok);
      return {
        action: "act",
        sessionId: res.sessionId,
        ...observation(res),
        ...(failedStep ? {
          ok: false,
          failedStep,
          errorMessage: `actions[${failedStep.index}] ${failedStep.type}: ${failedStep.error ?? failedStep.detail ?? "input failed"}`,
          affectedState: {
            ...(res.snapshot ? { phase: res.snapshot.phase, tick: res.snapshot.tick } : {}),
            subsequentSteps: res.actionResults.length - failedStep.index - 1,
          },
        } : {}),
        snapshot: res.snapshot as Record<string, unknown> | null,
        interactiveElements: res.interactiveElements,
        actionResults: res.actionResults,
        ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: res.consoleErrors,
        pageErrors: res.pageErrors,
        summary: `Executed ${res.actionResults.length} action(s) (${failedSteps} failed) on ${res.sessionId}`,
      };
    }

    if (params.action === "inspect") {
      const res = await manager.inspect({
        sessionId: sid,
        ...(signal ? { signal } : {}),
      });
      const enrichedUiLayout = enrichPlaySessionUiLayoutAudit(res.uiLayoutAudit, res.uiLayoutFixHints);
      return {
        action: "inspect",
        sessionId: res.sessionId,
        ...observation(res),
        url: res.url,
        snapshot: res.snapshot as Record<string, unknown> | null,
        interactiveElements: res.interactiveElements,
        ...(enrichedUiLayout.uiLayoutAudit ? { uiLayoutAudit: enrichedUiLayout.uiLayoutAudit } : {}),
        ...(res.sceneAudit ? { sceneAudit: res.sceneAudit as unknown as Record<string, unknown> } : {}),
        ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: res.consoleErrors,
        pageErrors: res.pageErrors,
        summary:
          `Inspected ${res.sessionId} (${res.viewport}): phase=${res.snapshot?.phase ?? "none"}, ${res.interactiveElements.length} interactive element(s)` +
          enrichedUiLayout.summarySuffix,
      };
    }

    const cap = await manager.capture({
      sessionId: sid,
      ...(params.burstCount !== undefined ? { burstCount: params.burstCount } : {}),
      ...(params.intervalMs !== undefined ? { intervalMs: params.intervalMs } : {}),
      ...(signal ? { signal } : {}),
    });
    return {
      action: "capture",
      sessionId: cap.sessionId,
      ...observation(cap),
      visualMetrics: cap.visualMetrics as unknown as Record<string, unknown>,
      motionDeltas: cap.motionDeltas,
      snapshot: cap.snapshot as Record<string, unknown> | null,
      ...(cap.hostAudio ? { hostAudio: cap.hostAudio as unknown as Record<string, unknown> } : {}),
      consoleErrors: cap.consoleErrors,
      pageErrors: cap.pageErrors,
      summary: `Captured ${cap.frames.length} frame(s) on ${cap.sessionId} (${cap.viewport})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: params.action,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      errorMessage: msg,
      summary: `Play session ${params.action} failed: ${msg}`,
    };
  }
}

export function assertPlanBaselineOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  expectedRevision: number,
  expectedCasVersion: number,
): { revision: number; sourceRev: string } {
  const current = host.resolveCurrentSourceRev(ctx);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (current.revision !== expectedRevision || sync?.casVersion !== expectedCasVersion) {
    throw new PlanStaleError();
  }
  return current;
}

export function requireApprovedPlanOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  req: SubmitAgentTurnRequest,
): PendingPlan {
  const stored = req.approvedPlanId ? host.pendingPlans.get(req.approvedPlanId) : undefined;
  if (
    !stored ||
    stored.projectId !== ctx.project.projectId || stored.projectId !== req.projectId ||
    stored.projectSessionId !== ctx.projectSessionId || stored.projectSessionId !== req.projectSessionId ||
    stored.baseCasVersion !== req.expectedCasVersion ||
    stored.plan.baseRevision !== req.expectedRevision ||
    (req.expectedBaseSourceRev !== undefined && stored.plan.baseSourceRev !== req.expectedBaseSourceRev)
  ) {
    throw new PlanStaleError();
  }
  const current = assertPlanBaselineOp(host, ctx, req.expectedRevision, req.expectedCasVersion);
  if (stored.plan.baseSourceRev !== current.sourceRev || host.getActiveTurnCtx()) throw new PlanStaleError();
  return stored;
}

export function resolveInitialTurnProject(
  project: ProjectMeta,
  revision: number,
  prompt: string,
  artDirectionHint?: string,
): ProjectMeta {
  if (revision !== 0 || project.preparedOriginal || project.skeletonId !== "blank" ||
      (project.engineId !== "three-3d" && project.engineId !== "godot-4") ||
      project.lookPreset || project.sceneAuditPolicy) return project;
  return {
    ...project,
    ...resolveBlank3dProjectPolicyBinding({
      project, prompt, ...(artDirectionHint ? { artDirectionHint } : {}),
    }),
  };
}

export async function bindInitialBlankProjectPolicyForTurnOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  prompt: string,
  artDirectionHint?: string,
  opts?: { expectedCasVersion?: number; signal?: AbortSignal },
): Promise<boolean> {
  opts?.signal?.throwIfAborted();
  const binding = resolveBlank3dProjectPolicyBinding({
    project: ctx.project,
    prompt,
    ...(artDirectionHint ? { artDirectionHint } : {}),
  });
  if (!binding.lookPreset && !binding.sceneAuditPolicy) return false;

  const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
  const projectJsonPath = path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, PROJECT_JSON);
  const tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
  try {
    opts?.signal?.throwIfAborted();
    const current = ctx.ledger.getProject(ctx.project.projectId);
    const existingPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    if (current?.lookPreset !== undefined || current?.sceneAuditPolicy !== undefined) {
      const { pointers: _pointers, ...boundMeta } = current;
      ctx.project = boundMeta;
      return false;
    }
    if (
      !current ||
      current.skeletonId !== "blank" ||
      current.pointers.previewRev !== null ||
      (opts?.expectedCasVersion !== undefined && current.pointers.casVersion !== opts.expectedCasVersion) ||
      existingPolicy?.profile.lookPreset !== undefined ||
      existingPolicy?.profile.sceneAuditPolicy !== undefined
    ) {
      return false;
    }
    const { pointers: _pointers, ...baseMeta } = current;
    const nextMeta: ProjectMeta = {
      ...baseMeta,
      ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
      ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
      ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
      ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
    };
    const expectedSuiteVersion = existingPolicy?.expectedSuiteVersion ?? host.playtest.suiteVersion;
    const baseNextProfile = ctx.engine.playtestProfile(nextMeta);
    const nextPolicy = {
      profile: {
        ...baseNextProfile,
        visualGateMode: existingPolicy?.profile.visualGateMode ?? ("visual-review-v2" as const),
      },
      expectedSuiteVersion,
    };
    await writeFile(tmpPath, `${JSON.stringify(nextMeta, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    opts?.signal?.throwIfAborted();
    host.assertNotClosing(ctx);
    const updated = ctx.ledger.bindInitialBlankProjectPolicy({
      projectId: ctx.project.projectId,
      projectPatch: {
        ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
        ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
        ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
        ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
      },
      policy: nextPolicy,
      lease,
    });
    const { pointers: _updatedPointers, ...updatedMeta } = updated;
    ctx.project = updatedMeta;
    renameSync(tmpPath, projectJsonPath);
    return true;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
  }
}
