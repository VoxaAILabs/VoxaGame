import { z } from "zod";

// An allowlist, not a redaction pass over vendor text (which may contain frames or secrets).
const phases = ["input", "routing", "identity", "probe", "scratch", "launch", "provider", "response", "bridge", "cancelled"] as const;
export type ReviewPhase = typeof phases[number];
const codes = ["ENOENT", "ENOTDIR", "EACCES", "ENOSPC", "EIO", "EAGAIN", "ETIMEDOUT", "ECONNRESET",
  "REVIEW_INSTRUCTIONS", "REVIEW_ISOLATION", "ECONNREFUSED", "ENETUNREACH", "EPIPE", "HTTP_429", "HTTP_503", "UNKNOWN"] as const;
export const ReviewFailureSchema = z.object({
  phase: z.enum(phases), errno: z.enum(codes), elapsedMs: z.number().int().nonnegative(), retryable: z.boolean(),
}).strict();
export type ReviewFailure = z.infer<typeof ReviewFailureSchema>;
export class ReviewUnavailable extends Error {
  constructor(readonly diagnostic: ReviewFailure) {
    super("critic_unavailable " + JSON.stringify(ReviewFailureSchema.parse(diagnostic)));
  }
}
export function reviewFailure(error: unknown, phase: ReviewPhase, started: number) {
  if (error instanceof ReviewUnavailable) return error;
  const e = error as { code?: unknown; name?: unknown; message?: unknown } | undefined;
  if (e?.name === "AbortError") phase = "cancelled";
  const errno = codes.find(code => code === e?.code || (typeof e?.message === "string" &&
    new RegExp("\\b" + code + "\\b").test(e.message))) ?? (e?.name === "TimeoutError" ? "ETIMEDOUT" : "UNKNOWN");
  // Only retry pre-dispatch transients or an explicit service refusal. A timed-out paid request may have run.
  const retryable = (["scratch", "probe", "launch", "routing"].includes(phase) &&
    ["ENOENT", "ENOTDIR", "EAGAIN", "EIO", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(errno)) ||
    (phase === "provider" && (errno === "HTTP_429" || errno === "HTTP_503"));
  return new ReviewUnavailable({ phase, errno, elapsedMs: Math.max(0, Date.now() - started), retryable });
}
