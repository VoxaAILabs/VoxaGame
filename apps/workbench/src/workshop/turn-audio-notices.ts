import {
  classifyWorkshopAudioFailure,
  formatWorkshopAudioNoticeCopy,
  resolveWorkshopAudioProviderName,
  sanitizeWorkshopAudioText,
  shouldShowAudioProviderAction,
  type WorkshopAudioFailureKind,
} from "./media-tasks-and-ai-gen.js";

type AudioNoticeOutcome = "completed" | "pending" | "unknown_outcome" | "failed";
const PROCEDURAL_PROVIDER_ID = "pressmake-procedural";

interface AudioNoticeSource {
  readonly projectSessionId: string;
  readonly kind: "sfx" | "music";
  readonly operationId: string;
  readonly errorMessage?: string;
}

export interface WorkbenchTurnAudioNotice {
  readonly dedupeKey: string;
  readonly message: string;
  readonly subtext?: string;
  readonly failureKind?: WorkshopAudioFailureKind;
  readonly showProviderAction: boolean;
  readonly showWorkshopAction: boolean;
}

export interface AudioRuntimeEventNotice extends WorkbenchTurnAudioNotice {
  readonly outcome: AudioNoticeOutcome;
  readonly providerLabel: string;
}

function audioTurnNoticeKey(source: AudioNoticeSource, outcome: AudioNoticeOutcome): string {
  return JSON.stringify([source.projectSessionId, source.kind, source.operationId, outcome]);
}

// Legacy tool events carry localized summaries even when the UI locale differs.
// Match the host's built-in prefixes and zh-CN provider grammar independently of UI copy.
const BUILTIN_PREFIX = /^(?:(?:\u6b63\u5728\u751f\u6210)?\u5185\u7f6e|(?:Generating )?built-in)/i;
const GENERIC_EXTERNAL_PROVIDER_ZH = /^\u5916\u90e8\u97f3\u9891\u670d\u52a1\u5546$/;
// Optional "current", name, then plan/music/SFX/job/received/account/request/concurrency/selected/temporary.
const PROVIDER_IN_ZH_SUMMARY =
  /^(?:\u5f53\u524d\s+)?([^\s\uff0c\u3002,.\uff1a:]+?)\s+(?:\u5957\u9910|\u97f3\u4e50|\u97f3\u6548|\u4efb\u52a1|\u5df2\u6536\u5230|\u8d26\u6237|\u8bf7\u6c42|\u5e76\u53d1|\u6240\u9009|\u6682\u65f6)/;

function inferAudioRuntimeEventProvider(summary: string): {
  readonly providerId?: string;
  readonly providerName?: string;
} {
  if (BUILTIN_PREFIX.test(summary)) return { providerId: PROCEDURAL_PROVIDER_ID };
  if (/\bElevenLabs\b/i.test(summary)) return { providerId: "elevenlabs" };
  if (/\bMiniMax\b/i.test(summary)) return { providerId: "minimax" };
  if (/\bfal\.ai\b/i.test(summary)) return { providerId: "fal" };
  const name = PROVIDER_IN_ZH_SUMMARY.exec(summary)?.[1];
  return name && !GENERIC_EXTERNAL_PROVIDER_ZH.test(name) ? { providerName: name } : {};
}

export function projectWorkbenchTurnAudioNotice(input: AudioNoticeSource & {
  readonly outcome: AudioNoticeOutcome;
  readonly provider?: string;
  readonly model?: string;
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly providerErrorCategory?: string;
  readonly reasonCode?: string;
}): WorkbenchTurnAudioNotice {
  const providerName = resolveWorkshopAudioProviderName(input.provider);
  const isBuiltin = input.provider === PROCEDURAL_PROVIDER_ID;
  const failureMeta = {
    ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.providerErrorCode ? { providerErrorCode: input.providerErrorCode } : {}),
    ...(input.providerErrorCategory ? { providerErrorCategory: input.providerErrorCategory } : {}),
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
  };
  const failureKind =
    input.outcome === "failed" ? classifyWorkshopAudioFailure(failureMeta) : "connection_or_unavailable";
  const message = formatWorkshopAudioNoticeCopy({
    kind: input.kind,
    outcome: input.outcome,
    providerName,
    ...(input.provider ? { providerId: input.provider } : {}),
    ...failureMeta,
  });
  const model = input.model?.trim();
  return {
    dedupeKey: audioTurnNoticeKey(input, input.outcome),
    message,
    ...(model ? { subtext: `${providerName} · ${sanitizeWorkshopAudioText(model)}` } : {}),
    ...(input.outcome === "failed" ? { failureKind } : {}),
    showProviderAction: shouldShowAudioProviderAction(input.outcome, isBuiltin, failureKind),
    showWorkshopAction: true,
  };
}

export function projectAudioRuntimeEventNotice(input: AudioNoticeSource & {
  readonly state: "verified" | "fallback_preview" | "pending" | "unknown_outcome" | "failed";
  readonly summary: string;
}): AudioRuntimeEventNotice {
  const summary = sanitizeWorkshopAudioText(input.summary).slice(0, 240);
  const errorMessage = input.errorMessage ? sanitizeWorkshopAudioText(input.errorMessage).slice(0, 240) : undefined;
  const outcome = input.state === "verified" || input.state === "fallback_preview" ? "completed" : input.state;
  const { providerId, providerName } = inferAudioRuntimeEventProvider(summary);
  const providerLabel = providerName ?? resolveWorkshopAudioProviderName(providerId);
  const failureMeta = {
    userNotice: summary,
    ...(outcome !== "completed" && errorMessage ? { errorMessage } : {}),
  };
  const failureKind =
    outcome === "failed" ? classifyWorkshopAudioFailure(failureMeta) : "connection_or_unavailable";
  return {
    dedupeKey: audioTurnNoticeKey(input, outcome),
    outcome,
    message: formatWorkshopAudioNoticeCopy({
      kind: input.kind,
      outcome,
      ...(providerId ? { providerId } : {}),
      providerName: providerLabel,
      ...failureMeta,
    }),
    providerLabel,
    ...(outcome === "failed" ? { failureKind } : {}),
    showProviderAction:
      outcome !== "pending" && shouldShowAudioProviderAction(outcome, providerId === PROCEDURAL_PROVIDER_ID, failureKind),
    showWorkshopAction: true,
  };
}
