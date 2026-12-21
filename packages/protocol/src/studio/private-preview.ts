import { z } from "zod";
import { PlayChallengeSchema, PlayDigestSchema, PlayIdSchema } from "../play/index.js";

export const STUDIO_PREVIEW_CHANNEL = "studio-preview-v1";
export const MAX_PRIVATE_COVER_BYTES = 2 * 1024 * 1024;
export const MAX_RUNTIME_FAULTS = 3;
const positive = z.number().int().safe().positive();
export const PrivatePreviewIdentitySchema = z.object({
  mountId: PlayIdSchema.regex(/^mount_[\w-]+$/), generation: positive,
  buildId: PlayIdSchema, artifactDigest: PlayDigestSchema,
}).strict();
export type PrivatePreviewIdentity = z.infer<typeof PrivatePreviewIdentitySchema>;

// Only a single line of plain diagnostic prose. Reject suspicious text in its
// entirety rather than trying to redact substrings inside a URL or a stack.
export const FAULT_TEXT = /^[\p{L}\p{N} .,:'"()_!$-]+$/u;
export const SENSITIVE_FAULT_TEXT = /[\w-]{32}|[a-z0-9-]+\.[a-z]{2,}\b|\d+\.\d+\.\d+\.\d+|:\d+:\d+|\bat\s+\S+\s*\(|token|secret|passw|api[-_ ]?key|bearer|authorization|cookie|credential|sk[-_]|gh[pousr]_|(?:data|file|blob|https?|javascript):/i;
export const FAULT_BUNDLE_PATH = /^(?:[A-Za-z0-9_-][\w.-]*\/)*[A-Za-z0-9_-][\w.-]*\.(?:m?js|cjs|html)$/;
export const SENSITIVE_FAULT_PATH = /\.{2}|[\w-]{32}|token|secret|passw|api[-_]?key|credential|sk[-_]|gh[pousr]_/i;

export function safeFaultText(value: string): boolean {
  return value.length > 0 && value === value.trim() && new TextEncoder().encode(value).length <= 320 &&
    FAULT_TEXT.test(value) && !SENSITIVE_FAULT_TEXT.test(value);
}
const frame = z.object({
  file: z.string().max(200).regex(FAULT_BUNDLE_PATH).refine(path => !SENSITIVE_FAULT_PATH.test(path)),
  line: positive, col: positive,
  fn: z.string().max(96).regex(/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*$/)
    .refine(fn => !SENSITIVE_FAULT_PATH.test(fn)).optional(),
}).strict();
const details = {
  phase: z.enum(["boot", "playing"]), kind: z.enum(["error", "rejection", "resource", "webgl"]),
  message: z.string().max(320).refine(safeFaultText), frames: z.array(frame).max(6),
};
export const RuntimeFaultSchema = z.object({
  v: z.literal(1), type: z.literal("runtime_fault"), projectId: PlayIdSchema, jobId: PlayIdSchema,
  revision: positive, ...PrivatePreviewIdentitySchema.shape, seq: positive, ...details,
}).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= 4096);
export type RuntimeFault = z.infer<typeof RuntimeFaultSchema>;

export function runtimeFaultKey(fault: Pick<RuntimeFault, "kind" | "message" | "frames">) {
  const first = fault.frames[0];
  return JSON.stringify([fault.kind, fault.message, first?.file, first?.line, first?.col]);
}

// Keep HTTP evidence free of the handshake challenge. The parent, never
// the game, supplies project, revision and job when constructing evidence.
const control = {
  channel: z.literal(STUDIO_PREVIEW_CHANNEL), identity: PrivatePreviewIdentitySchema,
  challenge: PlayChallengeSchema, expiresAt: z.string().datetime(), seq: positive,
};
export const PreviewHelloSchema = z.object({...control, type: z.literal("hello"), seq: z.literal(1)}).strict();
export const PreviewConnectSchema = z.object({...control, type: z.literal("connect"), seq: z.literal(1)}).strict();
export const CoverCaptureRequestSchema = z.object({
  ...control, type: z.literal("capture_cover"), requestId: PlayIdSchema,
}).strict();
export const CoverCaptureResponseSchema = z.object({
  ...control, type: z.literal("cover"), requestId: PlayIdSchema,
  mimeType: z.enum(["image/webp", "image/jpeg", "image/png"]),
  bytes: z.instanceof(ArrayBuffer).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= MAX_PRIVATE_COVER_BYTES),
}).strict();
export const PrivatePreviewMessageSchema = z.discriminatedUnion("type", [
  PreviewHelloSchema, PreviewConnectSchema, CoverCaptureRequestSchema, CoverCaptureResponseSchema,
  z.object({...control, type: z.literal("dispose")}).strict(),
  z.object({...control, type: z.literal("ready")}).strict(),
  z.object({...control, type: z.literal("fault"), ...details}).strict(),
  z.object({...control, type: z.literal("capture_failed"), requestId: PlayIdSchema}).strict(),
]);
export type PrivatePreviewMessage = z.infer<typeof PrivatePreviewMessageSchema>;
export type CoverCaptureRequest = z.infer<typeof CoverCaptureRequestSchema>;
export type CoverCaptureResponse = z.infer<typeof CoverCaptureResponseSchema>;

export function samePreviewIdentity(a: PrivatePreviewIdentity, b: PrivatePreviewIdentity): boolean {
  return a.buildId === b.buildId && a.mountId === b.mountId &&
    a.generation === b.generation && a.artifactDigest === b.artifactDigest;
}
