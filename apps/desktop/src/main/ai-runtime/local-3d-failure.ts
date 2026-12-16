import {
  Local3dModelError, Local3dModelFailureSchema,
  type CodingRunResult, type Local3dModelFailure,
} from "@pressmake/protocol";
import type { LocalChatRoute } from "./provider-sessions.js";

const fields = Local3dModelFailureSchema.shape;

export function modelFailure(route: LocalChatRoute | undefined, failure: Local3dModelFailure) {
  const id = fields.modelId.safeParse(route?.info.activeModelLabel);
  const effort = fields.reasoningEffort.safeParse(route?.reasoningEffort);
  return new Local3dModelError({
    ...(route?.modelProvider ? { modelProvider: route.modelProvider } : {}),
    ...(id.success && id.data ? { modelId: id.data } : {}),
    ...(effort.success && effort.data ? { reasoningEffort: effort.data } : {}),
    ...failure,
  });
}

/** Inspect only a failed provider's error, never the generated text. No excerpts cross IPC. */
export function providerFailure(error: unknown, route?: LocalChatRoute,
  processExit?: CodingRunResult["processExit"], outputBytes?: number) {
  if (error instanceof Local3dModelError) return error;
  const meta = typeof error === "object" && error ? error as Record<string, unknown> : {};
  const message = typeof error === "string" ? error : typeof meta.message === "string" ? meta.message : "";
  const status = fields.httpStatus.safeParse(meta.status ?? meta.statusCode ?? meta.httpStatus ??
    Number(/(?:^|\b(?:http|status(?:\s*code)?)[:=_\s]+)([45]\d\d)\b/i.exec(message || String(meta.code ?? ""))?.[1]));
  const httpStatus = status.success ? status.data : undefined;
  const code = fields.exitCode.safeParse(processExit?.code);
  const signal = fields.signalName.safeParse(processExit?.signal);
  const extra = {
    ...(outputBytes !== undefined ? { outputBytes } : {}),
    ...(httpStatus ? { httpStatus } : {}),
    ...(code.success && code.data !== undefined ? { exitCode: code.data } : {}),
    ...(signal.success && signal.data ? { signalName: signal.data } : {}),
  };
  const fail = (modelSubreason: Local3dModelFailure["modelSubreason"]) =>
    modelFailure(route, { ...extra, modelSubreason });
  if (message === "forbidden_tool_item") return fail("forbidden_tool_item");
  if (/Invalid (?:text isolation|text-only request|review frame)|Image capability unavailable|no verified image input/i.test(message)) {
    return fail("invalid_isolated_request");
  }
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 429 ||
      /unauthori[sz]ed|authentication|not signed in|not authenticated|invalid.?api.?key|rate.?limit|too many requests|usage.?limit|quota|尚未配置.*API Key/i.test(message)) {
    return fail("auth_or_rate_limit");
  }
  if (processExit || /(?:app-server|CLI|process) exited|exited unexpectedly/i.test(message)) return fail("process_exited");
  if (/stream.?disconnect|stream.*(?:closed|interrupted|tooManyFailedAttempts)|idle timeout waiting for (?:SSE|websocket)|connection (?:reset|closed|lost)|ECONNRESET|socket hang up|stdout closed unexpectedly/i.test(message)) {
    return fail("stream_disconnected");
  }
  if (meta.name === "TimeoutError" || httpStatus === 408 || httpStatus === 504 || /timed? ?out|ETIMEDOUT|超时/i.test(message)) {
    const duration = fields.timeoutMs.safeParse(meta.timeoutMs ?? Number(/timed out after (\d+)ms/i.exec(message)?.[1]));
    return modelFailure(route, { ...extra, modelSubreason: "model_timeout", timedOut: true,
      ...(duration.success && duration.data ? { timeoutMs: duration.data } : {}) });
  }
  return fail("provider_error");
}
