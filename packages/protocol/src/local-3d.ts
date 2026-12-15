import { z } from "zod";
import type { GlbRuntimeIntake } from "./media.js";
import { assertSafeRelativePosixPath } from "./codec.js";

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const uuid = z.string().uuid();
const session = z.object({ projectId: id, sessionId: id }).strict();
const category = z.enum(["prop", "character", "vehicle"]);
const number = z.number().finite().min(-1e6).max(1e6);
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/);
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/)
  .refine(value => !Object.hasOwn(Object.prototype, value) && value !== "prototype");
export const Local3dOverridesSchema = z.record(key, z.union([number, color, z.boolean()]))
  .refine(values => Object.keys(values).length > 0 && Object.keys(values).length <= 48);
export const Local3dParamsSchema = z.record(key, z.discriminatedUnion("type", [
  z.object({ type: z.literal("number"), value: number, min: number, max: number }).strict(),
  z.object({ type: z.literal("color"), value: color }).strict(),
  z.object({ type: z.literal("boolean"), value: z.boolean() }).strict(),
])).refine(params => Object.keys(params).length > 0 && Object.keys(params).length <= 48 &&
  Object.values(params).every(p => p.type !== "number" || (p.min < p.max && p.value >= p.min && p.value <= p.max)));
export type Local3dParams = z.infer<typeof Local3dParamsSchema>;

export const Local3dCapabilityRequestSchema = session.optional();
export const Local3dProjectIdSchema = id;
const snapshot = z.object({ workspaceRelPath: z.string().max(256).regex(/^assets\/.+\.(png|jpe?g|webp)$/i)
  .refine(p => { try { return assertSafeRelativePosixPath(p) === p; } catch { return false; } }) }).strict();
const local = z.object({ sourceFilePath: z.string().min(1).max(1024).regex(/\.(png|jpe?g|webp)$/i)
  .refine(p => !p.includes("\0") && !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(p)) }).strict();
const slotContext = z.object({ slotId: id }).strict().optional();
export const Local3dReferenceCheckSchema = session.extend({ slotContext });
const base = session.extend({
  idempotencyKey: id, category, prompt: z.string().max(8000),
  parentCandidateId: uuid.optional(),
  parentAssetRelPath: z.string().regex(/^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/).optional(),
  editInstruction: z.string().trim().min(1).max(4000).optional(),
  paramOverrides: Local3dOverridesSchema.optional(),
  slotContext,
});
function validEdit(r: z.infer<typeof base> & { referenceImage?: unknown }) {
  if (r.parentCandidateId && r.parentAssetRelPath) return false;
  if (r.parentCandidateId || r.parentAssetRelPath) return Boolean(r.editInstruction) !== Boolean(r.paramOverrides) &&
    !(r.referenceImage && r.paramOverrides);
  return !r.editInstruction && !r.paramOverrides && Boolean(r.prompt.trim() || r.referenceImage);
}
export const StartLocal3dRequestSchema = base.extend({ referenceImage: z.union([snapshot, local]).optional() }).refine(validEdit);
export const Local3dWorkerStartSchema = base.extend({ referenceImage: z.union([snapshot,
  z.object({ dataBase64: z.string().max(14_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict(),
]).optional() }).refine(validEdit);
export const ReadLocal3dRequestSchema = session.extend({ candidateId: uuid, includeGlb: z.boolean().optional() });
export const CancelLocal3dRequestSchema = session.extend({ jobId: uuid });
export const DiscardLocal3dRequestSchema = session.extend({ candidateId: uuid });
export const AdoptLocal3dRequestSchema = DiscardLocal3dRequestSchema.extend({
  expectedRevision: z.number().int().safe().nonnegative(), expectedCasVersion: z.number().int().safe().nonnegative(),
  writeToken: id, category, saveAsNew: z.boolean().optional(),
});
export type StartLocal3dRequest = z.infer<typeof StartLocal3dRequestSchema>;
export type Local3dWorkerStart = z.infer<typeof Local3dWorkerStartSchema>;
export type ReadLocal3dRequest = z.infer<typeof ReadLocal3dRequestSchema>;
export type CancelLocal3dRequest = z.infer<typeof CancelLocal3dRequestSchema>;
export type DiscardLocal3dRequest = z.infer<typeof DiscardLocal3dRequestSchema>;
export type AdoptLocal3dRequest = z.infer<typeof AdoptLocal3dRequestSchema>;

export interface Local3dModel {
  activeModelLabel?: string;
  modelDataLocality: "remote" | "local" | "unknown";
  supportsInlineImages: boolean;
}
export interface Local3dCapabilities extends Local3dModel {
  eligible: boolean;
  reasonCode: "ready" | "probing" | "no_blender" | "no_gltf_exporter" | "sandbox_unsupported" |
    "sandbox_unverified" | "no_chat_model" | "policy_blocked";
  blenderVersion?: string;
  sandboxMode?: string;
  canConvertBlend: boolean;
}
export const Local3dProgressSchema = session.extend({
  jobId: uuid, candidateId: uuid, sequence: z.number().int().positive(),
  stage: z.enum(["probing", "queued", "authoring_script", "running_blender", "baking_pbr",
    "optimizing_lods", "repairing", "inspecting_mesh", "preview_ready", "failed", "cancelled"]),
  errorCode: z.string().regex(/^[A-Z0-9_]{1,80}$/).optional(),
});
export type Local3dProgress = z.infer<typeof Local3dProgressSchema>;
export interface Local3dMeshChecks {
  zeroAreaFaces: number;
  invalidNormals: number;
  mirroredPrimitives: number;
  inconsistentEdges: number;
  inwardClosedComponents: number;
  openComponents: number;
}
export interface Local3dStats {
  sha256: string;
  intake: GlbRuntimeIntake;
  mesh: Local3dMeshChecks;
  size: [number, number, number];
  grounded: boolean;
  materials: number;
  playableClips: number;
  nodeNames: string[];
  nodes: Array<{ name: string; translation: [number, number, number]; scale: [number, number, number] }>;
  pose?: "t-pose" | "other" | "unknown";
}
export interface Local3dCandidate extends Local3dProgress, Local3dModel {
  category: StartLocal3dRequest["category"];
  expectedRevision: number;
  expectedCasVersion: number;
  modelCalls: number;
  /** Geometry and pose eligibility. Host still checks preview receipt, policy and version on adoption. */
  adoptable: boolean;
  params?: Local3dParams;
  stats?: Local3dStats;
  before?: Local3dStats;
  parentCandidateId?: string;
  parentAssetRelPath?: string;
  glbBase64?: string;
}
export interface StartLocal3dResult { jobId: string; candidateId: string; queued: boolean }
export interface AdoptLocal3dResult {
  committed: boolean;
  revision?: number;
  workspaceSyncPending: boolean;
  assetRelPath?: string;
  sha256?: string;
}
export interface Local3dApi {
  getLocal3dCapabilities(projectId?: string): Promise<Local3dCapabilities>;
  startLocal3d(req: StartLocal3dRequest): Promise<StartLocal3dResult>;
  readLocal3d(req: ReadLocal3dRequest): Promise<Local3dCandidate>;
  cancelLocal3d(req: CancelLocal3dRequest): Promise<void>;
  discardLocal3d(req: DiscardLocal3dRequest): Promise<void>;
  adoptLocal3d(req: AdoptLocal3dRequest): Promise<AdoptLocal3dResult>;
  onLocal3dProgress(listener: (progress: Local3dProgress) => void): () => void;
}
