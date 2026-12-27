import { creationMediaPolicy, projectMediaPolicy, blockedMediaKinds } from "@pressmake/protocol";
import { resolveHealthyTempDir } from "@pressmake/core";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  EnhancePromptRequestSchema,
  EnhancePromptResultSchema,
  ExecutionPlanProposalSchema,
  buildDirectorPromptEnhancerMessages,
  classifyPromptEngineAndDimension,
  formatCreatorMediaLimits,
  resolveLookSpecForPrompt,
  resolveWorldThemeForPrompt,
  type CodingSession,
  type DesignConstraints,
  type EngineId,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
} from "@pressmake/protocol";
import {
  SafePrefixStreamBuffer,
  createVisibleChatTurn,
  formatDesignConstraintsPromptBlock,
  readDesignConstraintsFromSourceRev,
  resolveInvokedSkills,
  sanitizeLocalPathsForStorage,
  sanitizeVisibleErrorMessage,
  type TurnExecutionResult,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { formatArtDirectionHint } from "../../project-lifecycle.js";
import {
  SubmitPlanTurnRequestSchema,
  type SubmitPlanTurnRequest,
} from "../../rpc.js";
import type {
  CachedVerifiedCandidatePlaytest,
  StudioHostOpsContext,
  StudioPlanTurnResult,
} from "../types.js";
import {
  assertPlanBaselineOp,
  resolveInitialTurnProject,
} from "./candidate-build.js";
import {
  canonicalProfileFingerprint,
  relocateVerifiedPlaytestEvidence,
} from "./playtest-evidence.js";
import {
  resolveHostToolSurface,
  stripOuterMarkdownFence,
  toCodingSkills,
} from "./session-compaction.js";
import {
  createCreatorChatSession,
  sanitizePlanDisplayFields,
  sanitizePlanText,
  sanitizeQuestionnaireDisplayFields,
  throwVisibleTurnError,
} from "../creator-chat-session.js";
import type { PrepareOriginalStageObserver } from "../prepare-original-telemetry.js";

export interface InTurnEvidenceCacheController {
  verifiedHead: (sourceRev: string) => CachedVerifiedCandidatePlaytest | undefined;
  recordVerifiedEvidence: (verified: {
    preparedSourceDigest: string;
    order: number;
    grant?: AbortSignal;
    artifactDigestHex: string;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    testSuiteVersion: string;
    evidence: PlaytestEvidence;
    evidenceDir: string;
    evidenceBaseDir: string;
  }) => Promise<void>;
  tryReuseVerifiedEvidence: (reuseReq: {
    preparedSourceDigest: string;
    currentReview?: () => import("@pressmake/protocol").ExperienceReviewRequest | undefined;
    artifactDigestHex: string;
    seed: number;
    startSceneId: string;
    testSuiteVersion: string;
    profile: PlaytestProfile;
    evidenceOutDir: string;
    evidenceBaseDir: string;
  }) => Promise<PlaytestEvidence | null>;
  cleanup: () => Promise<void>;
}

export function createInTurnEvidenceCache(currentReview?: () => import("@pressmake/protocol").ExperienceReviewRequest | undefined): InTurnEvidenceCacheController {
  let cachedPlaytest: (CachedVerifiedCandidatePlaytest & {
    preparedSourceDigest: string; order: number; grant?: AbortSignal;
  }) | null = null;
  let cacheRoot: string | null = null;
  let closed = false;

  return {
    verifiedHead(sourceRev) {
      return !closed && cachedPlaytest?.preparedSourceDigest === sourceRev &&
        !cachedPlaytest.grant?.aborted ? cachedPlaytest : undefined;
    },
    async recordVerifiedEvidence(verified) {
      if (closed || verified.grant?.aborted) return;
      const nextCacheRoot = await mkdtemp(path.join(resolveHealthyTempDir(), "pm-inturn-pt-cache-"));
      const nextEvDir = path.join(nextCacheRoot, "evidence");
      try {
        await cp(verified.evidenceDir, nextEvDir, { recursive: true });
        // A delayed response may finish copying after a newer check or cleanup.
        if (closed || verified.grant?.aborted || (cachedPlaytest && cachedPlaytest.order > verified.order)) {
          await rm(nextCacheRoot, { recursive: true, force: true });
          return;
        }
        const prevRoot = cacheRoot;
        cachedPlaytest = {
          preparedSourceDigest: verified.preparedSourceDigest,
          order: verified.order,
          ...(verified.grant ? { grant: verified.grant } : {}),
          artifactDigestHex: verified.artifactDigestHex,
          seed: verified.seed,
          startSceneId: verified.startSceneId,
          testSuiteVersion: verified.testSuiteVersion,
          profileFingerprint: canonicalProfileFingerprint(verified.profile),
          evidenceDir: nextEvDir,
          evidenceBaseDir: nextCacheRoot,
          origEvidenceDir: verified.evidenceDir,
          evidence: structuredClone(verified.evidence),
        };
        cacheRoot = nextCacheRoot;
        if (prevRoot) {
          await rm(prevRoot, { recursive: true, force: true }).catch(() => {});
        }
      } catch {
        await rm(nextCacheRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
    async tryReuseVerifiedEvidence(reuseReq) {
      const cached = cachedPlaytest;
      if (!cached) return null;
      if (
        closed || cached.grant?.aborted || cached.preparedSourceDigest !== reuseReq.preparedSourceDigest ||
        cached.artifactDigestHex !== reuseReq.artifactDigestHex ||
        cached.seed !== reuseReq.seed ||
        cached.startSceneId !== reuseReq.startSceneId ||
        cached.testSuiteVersion !== reuseReq.testSuiteVersion ||
        cached.profileFingerprint !== canonicalProfileFingerprint(reuseReq.profile)
      ) {
        return null;
      }
      const relocated = await relocateVerifiedPlaytestEvidence(
        cached,
        reuseReq.evidenceOutDir,
        reuseReq.evidenceBaseDir,
        { profile: reuseReq.profile, sourceRev: cached.preparedSourceDigest, ...(reuseReq.currentReview || currentReview ? { currentReview: reuseReq.currentReview ?? currentReview! } : {}), ...(cached.grant ? { signal: cached.grant } : {}) },
      );
      return cached.grant?.aborted || closed ? null : relocated;
    },
    async cleanup() {
      closed = true;
      cachedPlaytest = null;
      if (cacheRoot) {
        await rm(cacheRoot, { recursive: true, force: true }).catch(() => {});
        cacheRoot = null;
      }
    },
  };
}

export function recordVerifiedInlineImages(
  host: StudioHostOpsContext,
  generatedImages: TurnExecutionResult["generatedImages"],
): void {
  if (!generatedImages?.length) return;
  for (const img of generatedImages) {
    const clean = img.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
    const hash = sha256Hex(Buffer.from(clean, "base64"));
    host.verifiedInlineImages.set(hash, {
      provider:
        img.source === "gemini-image"
          ? "google"
          : img.source === "codex-inline"
            ? "codex-cli"
            : "ai-inline",
      model:
        img.source === "gemini-image"
          ? "gemini-image"
          : img.source === "codex-inline"
            ? "codex-image"
            : "inline-image",
      ...(img.prompt ? { prompt: img.prompt } : {}),
    });
    if (host.verifiedInlineImages.size > 64) {
      const first = host.verifiedInlineImages.keys().next().value;
      if (first) host.verifiedInlineImages.delete(first);
    }
  }
}

export async function enhancePromptOp(
  host: StudioHostOpsContext,
  rawReq: EnhancePromptRequest,
  opts?: {
    signal?: AbortSignal;
    turnToken?: string;
    telemetryObserver?: PrepareOriginalStageObserver;
    cleanupFn?: (tmpRoot: string) => Promise<void>;
  },
): Promise<EnhancePromptResult> {
  const serviceEntryStartMs = performance.now();
  const req = EnhancePromptRequestSchema.parse(rawReq);
  if (!host.codingSessionFactory) {
    const err = new Error("未配置 AI 引擎：请在设置中连接本机 Codex、Claude Code 或填写模型 API Key。");
    opts?.telemetryObserver?.onStageError("provider");
    throw err;
  }
  opts?.signal?.throwIfAborted();

  const active = host.getActiveProject();
  const activeCtx = active && !host.closingProjects.has(active) ? active : null;
  const requestedProjectBinding = Boolean(req.projectId || req.projectSessionId);
  const matchedCtx =
    requestedProjectBinding &&
    activeCtx &&
    (!req.projectId || activeCtx.project.projectId === req.projectId) &&
    (!req.projectSessionId || activeCtx.projectSessionId === req.projectSessionId)
      ? activeCtx
      : null;

  let constraints: DesignConstraints | null = null;
  let revision = 0;
  if (matchedCtx) {
    try {
      const current = host.resolveCurrentSourceRev(matchedCtx);
      revision = current.revision;
      constraints = await readDesignConstraintsFromSourceRev(matchedCtx.store, current.sourceRev);
    } catch {
      constraints = null;
    }
  }

  const isExistingEdit = matchedCtx && (matchedCtx.project.skeletonId !== "blank" || revision > 0);
  const preparingOriginal = req.scope === "prepare-original";
  const intent = classifyPromptEngineAndDimension(req.prompt);
  const rawEngineId = isExistingEdit ? matchedCtx.project.engineId
    : intent.explicitEngine ?? (intent.explicitDimension || intent.excludes3D ? intent.engineId
      : req.engineId ?? matchedCtx?.project.engineId ?? intent.engineId);
  const engineId: EngineId =
    rawEngineId === "phaser-2d" || rawEngineId === "godot-4" || rawEngineId === "three-3d"
      ? rawEngineId
      : "three-3d";
  const projectName = req.projectName?.trim() || matchedCtx?.project.name || undefined;
  const artDirection = constraints?.artDirection ?? null;
  const artDirectionHint = formatArtDirectionHint(artDirection);

  const is3dOrGodot = engineId === "three-3d" || engineId === "godot-4";
  const inferredLookSpec = is3dOrGodot && !preparingOriginal
    ? resolveLookSpecForPrompt(req.prompt, engineId, artDirectionHint)
    : undefined;
  const lookPreset = matchedCtx?.project.lookPreset ?? inferredLookSpec?.presetId;
  const worldTheme =
    matchedCtx?.project.worldTheme ??
    inferredLookSpec?.worldTheme ??
    (is3dOrGodot && !preparingOriginal ? resolveWorldThemeForPrompt(req.prompt, lookPreset, artDirectionHint) : undefined);

  const summaryLines: string[] = [];
  if (constraints?.gameTitle) summaryLines.push(`Game Title: ${constraints.gameTitle}`);
  if (constraints?.coreFantasy) summaryLines.push(`Core Fantasy: ${constraints.coreFantasy}`);
  if (constraints?.coreLoop) summaryLines.push(`Core Loop: ${constraints.coreLoop}`);
  if (constraints?.signatureMoment) summaryLines.push(`Signature Moment: ${constraints.signatureMoment}`);
  if (constraints?.lockedRules?.length) {
    summaryLines.push(
      `Locked Rules:\n${constraints.lockedRules.map((rule) => `- ${rule.statement}`).join("\n")}`,
    );
  }
  const existingSummary = summaryLines.length > 0 ? summaryLines.join("\n") : undefined;

  const { systemPrompt, userPrompt } = buildDirectorPromptEnhancerMessages({
    rawPrompt: req.prompt,
    engineId,
    ...(isExistingEdit ? { scope: "edit" as const }
      : req.scope || matchedCtx ? { scope: "first-playable" as const } : {}),
    ...(preparingOriginal ? { preparingOriginal: true } : {}),
    ...(projectName ? { projectName } : {}),
    ...(lookPreset ? { lookPreset } : {}),
    ...(worldTheme ? { worldTheme } : {}),
    ...(artDirection ? { artDirection } : {}),
    ...(existingSummary ? { existingSummary } : {}),
    mediaPolicy: projectMediaPolicy(constraints?.creatorRequest, matchedCtx?.project.mediaPolicy),
  });

  let tmpRoot: string;
  try {
    tmpRoot = await mkdtemp(path.join(resolveHealthyTempDir(), "pressmake-enhance-"));
  } catch (err) {
    opts?.telemetryObserver?.onStageError("system");
    throw err;
  }
  const isolatedWorkspaceDir = path.join(tmpRoot, "workspace");
  const isolatedPrivateTmpDir = path.join(tmpRoot, "tmp");
  const enhanceStreamGate = new SafePrefixStreamBuffer("creator", { streamSafePrefixes: true });
  let emittedEnhanceChars = 0;
  const onAbortStream = () => enhanceStreamGate.discard();
  opts?.signal?.addEventListener("abort", onAbortStream, { once: true });
  try {
    try {
      await mkdir(isolatedWorkspaceDir, { recursive: true, mode: 0o700 });
      await mkdir(isolatedPrivateTmpDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      opts?.telemetryObserver?.onStageError("system");
      throw err;
    }
    opts?.signal?.throwIfAborted();

    const sessionProject: ProjectMeta = matchedCtx
      ? {
          ...matchedCtx.project,
          name: projectName ?? matchedCtx.project.name,
          engineId,
          ...(lookPreset ? { lookPreset } : {}),
          ...(worldTheme ? { worldTheme } : {}),
        }
      : {
          projectId: `enhance-${randomUUID().slice(0, 8)}`,
          name: projectName ?? "Untitled Game",
          engineId,
          skeletonId: "blank",
          ...(lookPreset ? { lookPreset } : {}),
          ...(worldTheme ? { worldTheme } : {}),
          servingProfile: "standard-static",
          createdAt: new Date().toISOString(),
        };

    const attemptId = `enhance-${randomUUID().slice(0, 8)}`;
    const commandId = `studio-enhance-${randomUUID().slice(0, 8)}`;
    const enhanceRequestId = req.requestId?.trim() || opts?.turnToken || attemptId;

    let session: CodingSession;
    try {
      session = await host.codingSessionFactory({
        project: sessionProject,
        workspaceDir: isolatedWorkspaceDir,
        ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
      });
    } catch (err) {
      opts?.telemetryObserver?.onStageError("provider");
      throw err;
    }
    opts?.telemetryObserver?.onServiceEntry({
      durationMs: performance.now() - serviceEntryStartMs,
      enhanceAttemptId: attemptId,
      providerKind: session.adapterKind,
      ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
    });
    opts?.signal?.throwIfAborted();

    const providerRunStartMs = performance.now();
    let recordedFirstChunk = false;
    let res: Awaited<ReturnType<CodingSession["run"]>>;
    try {
      res = await session.run(
        {
          attemptId,
          mode: "text",
          baseRevision: 0,
          baselineArtDirection: artDirection,
          skills: [],
          workspaceDir: isolatedWorkspaceDir,
          privateTmpDir: isolatedPrivateTmpDir,
          systemPrompt,
          userPrompt,
          command: {
            commandId,
            projectId: sessionProject.projectId,
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: 1,
            kind: "edit",
            prompt: req.prompt,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
        (ev) => {
          if (ev.type === "assistant_delta" && ev.attemptId === attemptId && ev.text) {
            if (!recordedFirstChunk) {
              recordedFirstChunk = true;
              opts?.telemetryObserver?.onProviderFirstChunk(performance.now() - providerRunStartMs);
            }
            // Preparation receives structured JSON. Its draft is displayed after interpretation.
            if (preparingOriginal) return;
            const safeDelta = enhanceStreamGate.push(ev.text);
            if (safeDelta) {
              emittedEnhanceChars += safeDelta.length;
              host.emit({
                type: "enhance_prompt_delta",
                requestId: enhanceRequestId,
                delta: safeDelta,
                totalChars: emittedEnhanceChars,
              }, attemptId, enhanceRequestId);
            }
          }
        },
      );
      await session.awaitSettled(attemptId);
    } catch (err) {
      enhanceStreamGate.discard();
      opts?.telemetryObserver?.onStageError("provider");
      opts?.telemetryObserver?.onProviderSettled({ durationMs: performance.now() - providerRunStartMs });
      if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
      throwVisibleTurnError(err);
    }

    opts?.telemetryObserver?.onProviderSettled({
      durationMs: performance.now() - providerRunStartMs,
      ...(res.provider ? { provider: res.provider } : {}),
      ...(res.modelId ? { modelId: res.modelId } : {}),
    });

    if (opts?.signal?.aborted || res.cancelled) {
      enhanceStreamGate.discard();
      const abortErr = new Error("已取消 Prompt 扩写");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (res.errorMessage) {
      enhanceStreamGate.discard();
      const err = new Error(sanitizeVisibleErrorMessage(res.errorMessage, "creator"));
      opts?.telemetryObserver?.onStageError("provider");
      throw err;
    }
    if (!res.settled || res.disposition !== "settled") {
      enhanceStreamGate.discard();
      const err = new Error("AI 扩写未完整结束。");
      opts?.telemetryObserver?.onStageError("provider");
      throw err;
    }

    const parseStartMs = performance.now();
    let parsedResult: EnhancePromptResult;
    try {
      const enhancedPrompt = stripOuterMarkdownFence(res.finalText);
      if (!enhancedPrompt) {
        throw new Error("AI 未返回扩写结果，请稍后重试。");
      }

      parsedResult = EnhancePromptResultSchema.parse({
        originalPrompt: req.prompt,
        enhancedPrompt: preparingOriginal ? enhancedPrompt : sanitizePlanText(enhancedPrompt) || req.prompt,
        ...(res.provider ? { provider: res.provider } : {}),
        ...(res.modelId ? { modelId: res.modelId } : {}),
        ...(typeof res.costUsd === "number" && Number.isFinite(res.costUsd) && res.costUsd >= 0
          ? { costUsd: res.costUsd }
          : {}),
        ...(typeof res.inputTokens === "number" && Number.isInteger(res.inputTokens) && res.inputTokens >= 0
          ? { inputTokens: res.inputTokens }
          : {}),
        ...(typeof res.outputTokens === "number" && Number.isInteger(res.outputTokens) && res.outputTokens >= 0
          ? { outputTokens: res.outputTokens }
          : {}),
      });
    } catch (err) {
      opts?.telemetryObserver?.onStageError("parse");
      throw err;
    } finally {
      opts?.telemetryObserver?.onEnhanceParsed(performance.now() - parseStartMs);
    }
    const tailDelta = enhanceStreamGate.flush();
    if (tailDelta) {
      emittedEnhanceChars += tailDelta.length;
      host.emit({
        type: "enhance_prompt_delta",
        requestId: enhanceRequestId,
        delta: tailDelta,
        totalChars: emittedEnhanceChars,
      }, attemptId, enhanceRequestId);
    }
    return parsedResult;
  } finally {
    opts?.signal?.removeEventListener("abort", onAbortStream);
    enhanceStreamGate.discard();
    const cleanupStartMs = performance.now();
    try {
      if (opts?.cleanupFn) {
        await opts.cleanupFn(tmpRoot);
      } else {
        await rm(tmpRoot, { recursive: true, force: true });
      }
      opts?.telemetryObserver?.onCleanup(performance.now() - cleanupStartMs, false);
    } catch {
      opts?.telemetryObserver?.onCleanup(performance.now() - cleanupStartMs, true);
    }
  }
}

type PlanQuestionnaire = NonNullable<StudioPlanTurnResult["questionnaire"]>;
const planQuestionnaires = new WeakMap<object, Array<{
  prompt: string;
  baseSourceRev: string;
  original: PlanQuestionnaire;
  displayed: PlanQuestionnaire;
}>>();

function restoreQuestionnaireAnswers(
  req: SubmitPlanTurnRequest,
  ctx: object,
  baseSourceRev: string,
): Pick<SubmitPlanTurnRequest, "questionnaireAnswers" | "questionnaireQuestions"> {
  const { questionnaireAnswers, questionnaireQuestions } = req;
  if (!questionnaireAnswers || !questionnaireQuestions) return { questionnaireAnswers, questionnaireQuestions };
  const prior = planQuestionnaires.get(ctx)?.findLast(({ prompt, baseSourceRev: rev, displayed }) =>
    prompt === req.prompt && rev === baseSourceRev &&
    displayed.questions.every((q) => questionnaireQuestions[q.id] === q.question),
  );
  if (!prior) return { questionnaireAnswers, questionnaireQuestions };
  const answers = { ...questionnaireAnswers };
  const questions = { ...questionnaireQuestions };
  prior.displayed.questions.forEach((question, index) => {
    const original = prior.original.questions[index]!;
    const restore = (label: string) => original.options[question.options.indexOf(label)] ?? label;
    const answer = answers[question.id];
    if (answer !== undefined) {
      answers[question.id] = typeof answer === "string" ? restore(answer) : answer.map(restore);
    }
    questions[question.id] = original.question;
  });
  return { questionnaireAnswers: answers, questionnaireQuestions: questions };
}

export async function submitPlanTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitPlanTurnRequest,
  turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
): Promise<StudioPlanTurnResult> {
  const toolSurface = resolveHostToolSurface(turnOpts?.toolSurface);
  const req = SubmitPlanTurnRequestSchema.parse(rawReq);
  const originalPrompt = req.originalPrompt ?? req.prompt;
  const supplementalPrompt = originalPrompt === req.prompt ? undefined : req.prompt;
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (!host.codingSessionFactory) {
    throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
  }
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  return host.trackProjectWrite<StudioPlanTurnResult>(ctx, turnToken, async (abortController) => {
    const { revision: baseRevision, sourceRev: baseSourceRev } = assertPlanBaselineOp(
      host, ctx, req.expectedRevision, req.expectedCasVersion,
    );
    const { questionnaireAnswers, questionnaireQuestions } = restoreQuestionnaireAnswers(req, ctx, baseSourceRev);
    const attemptId = `plan-${randomUUID().slice(0, 8)}`;
    const constraints = await readDesignConstraintsFromSourceRev(ctx.store, baseSourceRev);
    const artDirectionHint = formatArtDirectionHint(constraints?.artDirection);
    const mediaPolicy = creationMediaPolicy(originalPrompt, {
      prior: projectMediaPolicy(constraints?.creatorRequest, ctx.project.mediaPolicy),
    });
    const planProject = resolveInitialTurnProject(ctx.project, baseRevision, originalPrompt, artDirectionHint);
    const skills = await host.listSkillsForProject(ctx);
    const invoked = resolveInvokedSkills(
      originalPrompt,
      skills,
      planProject,
      {
        ...(artDirectionHint ? { artDirectionHint } : {}),
        ...(constraints?.creatorRequest ? { projectCreatorRequest: constraints.creatorRequest } : {}),
        turnKind: baseRevision === 0 ? "create" : "edit",
        toolSurface,
      },
    );

    const staging = await ctx.store.createIsolatedStagingFromSourceRev(
      baseSourceRev,
      host.externalStagingBaseDir ? { externalBaseDir: host.externalStagingBaseDir } : undefined,
    );
    let res: Awaited<ReturnType<CodingSession["run"]>>;
    try {
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const existingSnap = baseRevision > 0
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, baseRevision) ?? undefined)
        : undefined;
      const rawSession = await host.codingSessionFactory!({
        project: planProject,
        workspaceDir: ctx.canonicalWorkspaceDir,
        toolSurface,
        ...(turnToken ? { turnToken } : {}),
        ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
      });
      const session = createCreatorChatSession(rawSession, {
        mode: "plan",
        preservePlanData: true,
      });
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const commandId = `studio-plan-${randomUUID().slice(0, 8)}`;
      host.emit({
        type: "turn_started", commandId, attemptId, baseRevision, timestamp: new Date().toISOString(),
      }, attemptId, turnToken);
      res = await session.run(
        {
          attemptId,
          mediaPolicy, blockedMediaKinds: blockedMediaKinds(mediaPolicy),
          mode: "plan",
          ...(req.effortMode ? { effortMode: req.effortMode } : {}),
          baseRevision,
          baseSourceRev,
          baselineArtDirection: constraints?.artDirection ?? null,
          skills: toCodingSkills(skills),
          ...(questionnaireAnswers ? { questionnaireAnswers } : {}),
          ...(questionnaireQuestions ? { questionnaireQuestions } : {}),
          workspaceDir: staging.stagingWorkspace,
          privateTmpDir: staging.privateTmpDir,
          systemPrompt: [
            `You are planning edits for Press Make project "${ctx.project.name}" (${ctx.project.engineId}).`,
            toolSurface === "unified"
              ? "You are in STRICT READ-ONLY PLAN MODE. Inspect files, optionally ask 1-3 crisp multiple-choice questions via pressmake_plan (action: \"ask_questionnaire\"), and submit a concrete plan via pressmake_plan (action: \"submit_plan\")."
              : "You are in STRICT READ-ONLY PLAN MODE. Inspect files, optionally ask 1-3 crisp multiple-choice questions via pressmake_ask_questionnaire, and submit a concrete plan via pressmake_submit_plan.",
            "Use the creator's original request as requirements. Treat any supplemental draft as suggestions and keep the plan within the requested scope.",
            "For a narrow change, describe the change, the behaviors to keep and the checks for that change. Include all explicitly requested modes when planning a first playable.",
            formatCreatorMediaLimits([], mediaPolicy),
            [
              toolSurface === "unified"
                ? "Whenever planning a new game or any major visual/gameplay feature, populate `directorSpec` thoroughly inside `pressmake_plan` (`action: \"submit_plan\"`) (with NO artificial low word/character limit):"
                : "Whenever planning a new game or any major visual/gameplay feature, populate `directorSpec` thoroughly inside `pressmake_submit_plan` (with NO artificial low word/character limit):",
              "- `openingShot`: Exact first-2-seconds camera framing, foreground hero, moving mid-ground landmark, far horizon silhouette, live attract-mode menu composition, and 9:16 mobile portrait legibility.",
              "- `paletteAndLighting`: Concrete sky/key-light/shadow color triad, surface palette, dynamic lighting, and shading/post-pass recipe.",
              "- `landmarksAndLife`: Recognizable landmarks and ambient motion where they help the requested gameplay or presentation.",
              "- `distinctSilhouettes`: Readable silhouettes for the characters and vehicles the request needs.",
              "- `feelAndSecondaryMotion`: Concrete physics/tuning numbers, single-table physics/visual/audio coupling, secondary inertia motion, and impact/feedback cues.",
              "- `moduleContract`: Coordinate conventions, shared state/physics table, and single-source event bus contract.",
              "- `verificationChecklist`: 5-8 game-specific failure-mode QA checks to inspect on desktop and mobile screenshots during candidate playtest.",
            ].join("\n"),
            ...(constraints ? [formatDesignConstraintsPromptBlock(constraints)] : []),
            ...(planProject !== ctx.project && planProject.engineId === "three-3d" && planProject.lookPreset
              ? ["Use the proposed LookSpec below for the plan. The first build applies it to an untouched starter src/look-spec.json."]
              : []),
            invoked.block,
          ].filter(Boolean).join("\n\n"),
          userPrompt: supplementalPrompt
            ? `[Creator's Original Request]\n${originalPrompt}\n\n[Supplemental draft]\n${supplementalPrompt}`
            : originalPrompt,
          ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
          ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
          command: {
            commandId,
            projectId: ctx.project.projectId,
            expectedRevision: baseRevision,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: ctx.ledger.getProject(ctx.project.projectId)?.pointers.workerEpoch ?? 1,
            kind: "edit",
            prompt: originalPrompt,
            ...(req.selectedObject ? { selectedObject: req.selectedObject } : {}),
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
          signal: abortController.signal,
        },
        (ev) => host.emit(ev, attemptId),
      );
      await session.awaitSettled(attemptId);

      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, baseSourceRev);
    } finally {
      await staging.cleanup().catch(() => {});
    }

    abortController.signal.throwIfAborted();
    host.assertNotClosing(ctx);
    assertPlanBaselineOp(host, ctx, req.expectedRevision, req.expectedCasVersion);
    const ok = res.settled && !res.cancelled && !res.errorMessage;
    const rawPlan = ok && res.plan
      ? ExecutionPlanProposalSchema.parse({
          ...res.plan, planId: randomUUID(), baseSourceRev, baseRevision, prompt: originalPrompt,
        })
      : undefined;
    const boundPlan = rawPlan ? sanitizePlanDisplayFields(rawPlan) : undefined;
    const boundQuestionnaire = ok && res.questionnaire
      ? sanitizeQuestionnaireDisplayFields({ ...res.questionnaire, baseSourceRev })
      : undefined;
    if (res.questionnaire && boundQuestionnaire) {
      const recent = planQuestionnaires.get(ctx) ?? [];
      recent.push({ prompt: req.prompt, baseSourceRev, original: res.questionnaire, displayed: boundQuestionnaire });
      planQuestionnaires.set(ctx, recent.slice(-16));
    }
    const sanitizedFinalText = sanitizePlanText(res.finalText);
    const sanitizedErrorMessage = res.errorMessage
      ? sanitizeVisibleErrorMessage(res.errorMessage, "creator")
      : undefined;
    if (ok) {
      const reply = sanitizeLocalPathsForStorage([
        sanitizedFinalText.trim(),
        ...(boundPlan ? [boundPlan.title, boundPlan.summary, ...boundPlan.steps.map((step) => `${step.title} — ${step.detail}`)] : []),
        ...(boundQuestionnaire?.questions.map((question) => question.question) ?? []),
      ].filter(Boolean).join("\n"));
      ctx.ledger.appendVisibleChat(
        ctx.project.projectId, baseRevision, req.expectedCasVersion,
        createVisibleChatTurn(originalPrompt, reply || "规划完成（未提出修改步骤）。", res.snapshot.adapterKind),
      );
    }
    if (rawPlan) {
      host.pendingPlans.set(rawPlan.planId, {
        projectId: ctx.project.projectId,
        projectSessionId: ctx.projectSessionId,
        baseCasVersion: req.expectedCasVersion,
        plan: rawPlan,
        ...(supplementalPrompt ? { supplementalPrompt } : {}),
        invokedSkillsFingerprint: invoked.fingerprint,
        selectedObject: req.selectedObject,
        questionnaireAnswers,
        questionnaireQuestions,
      });
      if (host.pendingPlans.size > 16) {
        const oldest = host.pendingPlans.keys().next().value;
        if (oldest) host.pendingPlans.delete(oldest);
      }
    }

    return {
      attemptId,
      ok,
      ...(res.cancelled ? { cancelled: true } : {}),
      baseRevision,
      baseSourceRev,
      finalText: sanitizedFinalText,
      ...(boundPlan ? { plan: boundPlan } : {}),
      ...(boundQuestionnaire ? { questionnaire: boundQuestionnaire } : {}),
      usage: {
        provider: res.provider,
        modelId: res.modelId,
        inputTokens: res.inputTokens,
        ...(res.cachedInputTokens ? { cachedInputTokens: res.cachedInputTokens } : {}),
        ...(res.contextInputTokens ? { contextInputTokens: res.contextInputTokens } : {}),
        outputTokens: res.outputTokens,
        costUsd: res.costUsd,
      },
      ...(sanitizedErrorMessage ? { errorMessage: sanitizedErrorMessage } : {}),
    };
  });
}
