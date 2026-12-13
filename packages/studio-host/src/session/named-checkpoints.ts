import path from "node:path";
import { z } from "zod";
import { listChangedSourceEntries, readRegularFileBounded } from "@pressmake/core";
import {
  canonicalJson, EditPatchRecordSchema, GameConfigSchema, PersistedEditableDocumentSchema, RevisionRecordSchema,
  type CreatorCheckpointSummary, type EditCommand, type EditPatchRecord, type GameConfig,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession } from "../host/types.js";
import {
  ListCreatorCheckpointsRequestSchema, RestoreCreatorCheckpointRequestSchema,
  type ListCreatorCheckpointsRequest, type RestoreCreatorCheckpointRequest,
} from "../rpc.js";
import { sanitizeParamAgainstSpec, sanitizePropAgainstSpec, type CreatorCheckpointRecord, type CreatorSession } from "./creator-session.js";
import type { HostCreatorSessionBridge } from "./host-session-ops.js";

const CONFIG = "src/config.json";
const DOCUMENT = "src/editable-document.json";
const recordSchema = z.object({
  projectId: z.string().min(1).max(128),
  checkpointId: z.string().min(1).max(128),
  label: z.string().trim().min(1).max(200),
  documentRevision: z.number().int().safe().nonnegative(),
  committedRevision: z.number().int().safe().positive().nullable(),
  sourceRev: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime(),
}) satisfies z.ZodType<CreatorCheckpointRecord>;

export type CheckpointEdit = Pick<EditCommand, "target" | "patch">;
type Inspection = { status: CreatorCheckpointSummary["status"]; edits?: CheckpointEdit[] };
const incompatible = { status: "incompatible" } as const;
const equal = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

// Only the existing live-edit contract can be replayed on the current executable.
// Fail closed on changes to source, declarations, bindings or non-editable state.
function planEdits(session: CreatorSession, config: GameConfig, saved: PersistedEditableDocument | null): Inspection {
  const view = session.getSnapshot().documentView;
  const base = session.getBaseDocument();
  if (!equal({ ...config, values: view.values }, session.getConfigDraft()) ||
      !equal(saved?.uiSkinDescriptors, view.uiSkinDescriptors) ||
      !equal(saved?.assetSlots ?? base.assetSlots, view.assetSlots) ||
      (saved?.artRecipeId ?? base.artRecipeId) !== view.artRecipeId ||
      (saved?.cameraEntityId ?? base.cameraEntityId) !== view.cameraEntityId) return incompatible;
  const edits: CheckpointEdit[] = [];
  const params: EditPatchRecord = {};
  for (const spec of config.specs) {
    const value = config.values[spec.key]!;
    if (value === view.values[spec.key]) continue;
    for (const candidate of [value, view.values[spec.key]!]) {
      const checked = sanitizeParamAgainstSpec(spec, candidate);
      if (!checked.ok || checked.value !== candidate || spec.key === "artRecipeId") return incompatible;
    }
    params[spec.key] = value;
  }
  if (Object.keys(params).length) edits.push({ target: { kind: "param" }, patch: EditPatchRecordSchema.parse(params) });

  const entities = new Map(view.entities.map(entity => [entity.entityId, entity]));
  const targets = new Map(saved?.entities.map(entity => [entity.entityId, entity]));
  // The live param command also writes every declared mirror. Its inverse must
  // restore each of those props exactly, even on runtime-projected entities.
  for (const entity of entities.values()) {
    for (const spec of entity.editableProps) {
      const key = spec.key;
      if (!Object.hasOwn(params, key) || !entity.tuningKeys.includes(key)) continue;
      const checked = sanitizePropAgainstSpec(spec, params[key]!);
      if (!checked.ok || checked.value !== params[key] || entity.props[key] !== view.values[key]) return incompatible;
    }
  }
  if (targets.size !== (saved?.entities.length ?? 0) || entities.size !== view.entities.length ||
      base.entities.some(entity => !targets.has(entity.entityId)) ||
      Object.keys(saved?.entityPatchOverlay ?? {}).some(id => !targets.has(id))) return incompatible;
  for (const [entityId, target] of targets) {
    const entity = entities.get(entityId);
    if (!entity || !equal({ ...target, props: entity.props }, entity) ||
        !equal(Object.keys(entity.props).sort(), Object.keys(target.props).sort())) return incompatible;
    const patch: EditPatchRecord = {};
    for (const [key, value] of Object.entries(saved?.entityPatchOverlay[entityId] ?? {})) {
      if (target.props[key] !== value) return incompatible;
    }
    for (const [key, value] of Object.entries(target.props)) {
      const spec = entity.editableProps.find(prop => prop.key === key);
      const mirrored = entity.tuningKeys.includes(key) && Object.hasOwn(config.values, key);
      if (mirrored && config.values[key] !== value) return incompatible;
      if (value === entity.props[key]) continue;
      if (!spec) return incompatible;
      for (const candidate of [value, entity.props[key]!]) {
        const checked = sanitizePropAgainstSpec(spec, candidate);
        if (!checked.ok || checked.value !== candidate) return incompatible;
      }
      if (!mirrored || !Object.hasOwn(params, key)) patch[key] = value;
    }
    if (Object.keys(patch).length) edits.push({ target: { kind: "entity_prop", entityId }, patch: EditPatchRecordSchema.parse(patch) });
  }
  return edits.length ? { status: "available", edits } : { status: "unchanged" };
}

async function inspectSource(ctx: OpenProjectSession, session: CreatorSession, sourceRev: string): Promise<Inspection> {
  try {
    const source = await ctx.store.verifySealedSource(sourceRev);
    const base = await ctx.store.openSourceSnapshot(session.getBaseSourceRev());
    if (listChangedSourceEntries(base.files, source.files).some(file => file !== CONFIG && file !== DOCUMENT)) {
      return incompatible;
    }
    const sealed = await ctx.store.openSourceSnapshot(sourceRev);
    const config = await sealed.readFile(CONFIG, 2 * 1024 * 1024);
    const doc = await sealed.readFile(DOCUMENT, 2 * 1024 * 1024);
    if (!config) return { status: "invalid" };
    return planEdits(session, GameConfigSchema.parse(JSON.parse(config.toString())),
      doc && PersistedEditableDocumentSchema.parse(JSON.parse(doc.toString())));
  } catch (error) {
    return { status: error instanceof SyntaxError || error instanceof z.ZodError ? "invalid" : "sourceUnavailable" };
  }
}

async function readRecords(session: CreatorSession): Promise<unknown[]> {
  try {
    const raw = await readRegularFileBounded(path.join(session.getSessionDir(), "checkpoints.json"), 8 * 1024 * 1024);
    const records: unknown = JSON.parse(raw.toString());
    if (!Array.isArray(records)) throw new Error("Invalid index");
    return records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Checkpoint index is unreadable");
  }
}

async function inspectCheckpoints(ctx: OpenProjectSession, session: CreatorSession, selectedId?: string) {
  const records = await readRecords(session);
  const ids = new Map<string, number>();
  const named = [];
  for (const record of records) {
    if (!record || typeof record !== "object" || !("projectId" in record) || record.projectId !== ctx.project.projectId) continue;
    const row = record as Partial<CreatorCheckpointRecord>;
    const id = typeof row.checkpointId === "string" ? row.checkpointId : "";
    if (selectedId !== undefined && id !== selectedId) continue;
    ids.set(id, (ids.get(id) ?? 0) + 1);
    if (typeof row.label === "string" && row.label.trim()) named.push({ row, id, label: row.label.trim() });
  }
  const bySource = new Map<string, Inspection>();
  const result: { summary: CreatorCheckpointSummary; edits?: CheckpointEdit[] }[] = [];
  for (const { row, id, label } of named.reverse()) {
    const parsed = recordSchema.safeParse(row);
    const record = parsed.success && ids.get(id) === 1 ? parsed.data : null;
    let inspection: Inspection = { status: "invalid" };
    if (record) {
      const { committedRevision, projectId, sourceRev } = record;
      // The stored number is the only allowed association. Identical sources can have many revisions.
      const rev = committedRevision === null ? null : ctx.ledger.getRevision(projectId, committedRevision);
      if (committedRevision !== null && (rev?.projectId !== projectId || rev.revision !== committedRevision ||
          rev.sourceRev !== sourceRev || !RevisionRecordSchema.safeParse(rev).success)) {
        inspection = { status: "revisionMismatch" };
      } else {
        inspection = bySource.get(sourceRev) ?? await inspectSource(ctx, session, sourceRev);
        bySource.set(sourceRev, inspection);
      }
    }
    result.push({ summary: {
      checkpointId: id, label: label.slice(0, 200), recordDigest: sha256Hex(JSON.stringify(row)),
      createdAt: record?.createdAt ?? "", committedRevision: record?.committedRevision ?? null, status: inspection.status,
    }, ...(inspection.edits ? { edits: inspection.edits } : {}) });
  }
  return result;
}

export async function listCreatorCheckpointsOp(bridge: HostCreatorSessionBridge, raw: ListCreatorCheckpointsRequest) {
  const req = ListCreatorCheckpointsRequestSchema.parse(raw);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  const rows = await inspectCheckpoints(ctx, session);
  bridge.assertMatchingProjectId(bridge.requireProject(), req.projectId, req.projectSessionId);
  return rows.map(row => row.summary);
}

export async function assertCheckpointBase(ctx: OpenProjectSession, session: CreatorSession, expectedCas: number) {
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (!sync || sync.casVersion !== expectedCas || sync.syncedCasVersion !== expectedCas ||
      sync.pendingSyncSourceRev || session.getBaseCasVersion() !== expectedCas ||
      await computeTrackedSourceDigest(ctx.canonicalWorkspaceDir) !== session.getBaseSourceRev()) {
    throw new Error("Checkpoint baseline changed");
  }
}

export async function restoreCreatorCheckpointOp(bridge: HostCreatorSessionBridge, raw: RestoreCreatorCheckpointRequest) {
  const req = RestoreCreatorCheckpointRequestSchema.parse(raw);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  bridge.assertWritable(ctx);
  const session = bridge.requireCreatorSession();
  return bridge.runCheckpoint(ctx, () => session.restoreCheckpoint(req, async () => {
    const [match] = await inspectCheckpoints(ctx, session, req.checkpointId);
    if (!match || match.summary.recordDigest !== req.recordDigest) throw new Error("Checkpoint missing or changed");
    if (!match.edits) throw new Error("Checkpoint unavailable: " + match.summary.status);
    await assertCheckpointBase(ctx, session, req.expectedDraft.casVersion);
    bridge.assertNotClosing(ctx);
    bridge.assertMatchingProjectId(bridge.requireProject(), req.projectId, req.projectSessionId);
    return match.edits;
  }));
}
