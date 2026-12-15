import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BlenderAssetJobReceiptSchema,
  BlenderAssetJobStatusSchema,
  MediaJobCheckpointSchema,
  MediaJobCollectionOptionsSchema,
  MediaJobKindSchema,
  MediaJobRecordSchema,
  MediaJobStatusSchema,
  isValidSha256Hex,
  Model3dResumeSettingsSchema,
  assertTrackedSourcePath,
  scrubMediaProviderText,
  type BlenderAssetJobReceipt,
  type BlenderAssetJobStatus,
  type MediaJobCheckpoint,
  type MediaJobCollectionOptions,
  type MediaJobKind,
  type StageModelScope,
  type MediaJobRecord,
  type MediaJobStatus,
  type Model3dResumeSettings,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint } from "@pressmake/protocol/node";
import { paidMediaOperationId } from "./stage-model.js";
import { isProcessAlive } from "./lock.js";
import { assertLocalNonNetworkRoot, assertNoSymlinkPathSync } from "./sandbox.js";

const FORBIDDEN_JSON_KEY_RE =
  /^(?:api[_-]?key|secret|access[_-]?token|token|authorization|bearer|download[_-]?url|signed[_-]?url|presigned[_-]?url|model[_-]?urls?|pbr[_-]?model|base[_-]?model|file[_-]?url)$/i;
export class MediaJobFingerprintMismatchError extends Error {
  readonly code = "MEDIA_JOB_FINGERPRINT_MISMATCH" as const;
  constructor(readonly idempotencyKey: string, message?: string) {
    super(
      message ??
        `Media job idempotency key "${idempotencyKey}" was reused with a different request fingerprint`,
    );
    this.name = "MediaJobFingerprintMismatchError";
  }
}

export class MediaJobConflictError extends Error {
  readonly code = "MEDIA_JOB_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "MediaJobConflictError";
  }
}

export type MediaJobClaimAction =
  | "submit"
  | "reuse_completed"
  | "poll_remote"
  | "in_progress"
  | "failed_terminal";

/** Host-issued, never parsed from a project or a provider callback. All amounts
 * are integer millionths of USD. Reservations survive unknown outcomes. */
export interface PaidMediaAuthorization {
  readonly projectId: string;
  readonly kind: MediaJobKind;
  readonly creationJobId: string;
  readonly slot: string;
  readonly intentVersion: number;
  readonly policyDigest: string;
  readonly providerId: string;
  readonly providerAccountId: string;
  readonly model: string;
  readonly outputPath: string;
  readonly reserveMicros: number;
  readonly budgetMicros: number;
}

export interface MediaJobClaimInput {
  paidAuthorization?: PaidMediaAuthorization;
  projectId: string;
  kind: MediaJobKind;
  providerId: string;
  providerAccountId?: string;
  model: string;
  idempotencyKey: string;
  requestFingerprint: string;
  ownerPid?: number;
  operationScoped?: boolean;
  initialStatus?: "claimed" | "queued";
  model3dResume?: Model3dResumeSettings;
  collectionOptions?: MediaJobCollectionOptions;
  legacyRequestFingerprint?: string;
}

export interface RecordCheckpointInput {
  checkpoint: MediaJobCheckpoint;
  expectedVersion?: number;
}

export interface MediaJobClaimResult {
  action: MediaJobClaimAction;
  job: MediaJobRecord;
}

export interface MediaJobKeyLookup {
  projectId: string;
  kind: MediaJobKind;
  providerAccountId?: string;
  idempotencyKey: string;
}

export interface MediaJobListFilter {
  projectId?: string;
  kind?: MediaJobKind;
  providerId?: string;
  status?: MediaJobStatus;
  limit?: number;
}

export interface MediaJobJournalOptions {
  /** Override OS process liveness probe (defaults to process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean;
}

export interface RecordRemoteSubmittedInput {
  providerJobId: string;
  checkpoint?: MediaJobCheckpoint;
  keepOwner?: boolean;
  expectedVersion?: number;
}

export interface RecordCompletedInput {
  localPath?: string;
  contentHash: string;
  mediaType: string;
  costUsd?: number;
  providerJobId?: string;
  resultJson?: string;
  expectedVersion?: number;
}

export interface RecordUnknownOutcomeInput {
  errorMessage: string;
  providerJobId?: string;
  expectedVersion?: number;
}

export interface RecordFailedInput {
  errorMessage: string;
  confirmedNotExecuted: boolean;
  providerJobId?: string;
  expectedVersion?: number;
}

export type BlenderJournalJobStatus = "running" | BlenderAssetJobStatus;

export interface BlenderJournalJobRecord {
  jobKey: string;
  jobId: string;
  slotId: string;
  status: BlenderJournalJobStatus;
  ownerPid: number | null;
  outputRelDir: string;
  artifactHashes: Record<string, string>;
  receipt: BlenderAssetJobReceipt | null;
  errorMessage: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimBlenderJobInput {
  jobKey: string;
  jobId: string;
  slotId: string;
  outputRelDir: string;
  ownerPid?: number;
}

export interface ClaimBlenderJobResult {
  action: "execute" | "reuse_completed" | "in_progress";
  record: BlenderJournalJobRecord;
}

export interface RecordBlenderJobCompletedInput {
  receipt: BlenderAssetJobReceipt;
  artifactHashes: Record<string, string>;
  expectedVersion?: number;
}

export interface RecordBlenderJobOutcomeInput {
  status: Exclude<BlenderAssetJobStatus, "completed">;
  receipt?: BlenderAssetJobReceipt;
  errorMessage?: string;
  expectedVersion?: number;
}

export interface BlenderJobListFilter {
  slotId?: string;
  status?: BlenderJournalJobStatus;
  limit?: number;
}

export interface BlenderMaterializationRecord {
  jobKey: string;
  outputRelDir: string;
  artifactHashes: Record<string, string>;
  receipt: BlenderAssetJobReceipt;
  updatedAt: string;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return scrubMediaProviderText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEY_RE.test(key)) continue;
      out[scrubMediaProviderText(key)] = sanitizeJsonValue(child);
    }
    return out;
  }
  return value;
}

function sanitizeResultJson(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(sanitizeJsonValue(parsed));
  } catch {
    return JSON.stringify(scrubMediaProviderText(raw));
  }
}

function requireNonEmpty(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`MediaJobJournal: ${fieldName} must be a non-empty string`);
  }
  return trimmed;
}

function requireSafeIdentity(value: string, fieldName: string): string {
  const identity = requireNonEmpty(value, fieldName);
  if (scrubMediaProviderText(identity) !== identity) {
    throw new Error(`MediaJobJournal: ${fieldName} must not contain URLs or credentials`);
  }
  return identity;
}

function assertSafeProviderJobId(providerJobId: string): string {
  const trimmed = requireNonEmpty(providerJobId, "providerJobId");
  if (!/^(?:(?:preview|refine|image):)?[A-Za-z0-9_-]{1,200}$/.test(trimmed) || scrubMediaProviderText(trimmed) !== trimmed) {
    throw new Error("MediaJobJournal: providerJobId must not contain URLs or credentials");
  }
  return trimmed;
}

function assertSafeLocalPath(localPath: string): string {
  const trimmed = requireSafeIdentity(localPath, "localPath");
  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error("MediaJobJournal: localPath must be a local path, never a download URL");
  }
  return trimmed;
}

function normalizeOwnerPid(ownerPid: number | undefined): number {
  const pid = ownerPid ?? process.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`MediaJobJournal: ownerPid must be a positive integer (got ${String(pid)})`);
  }
  return pid;
}

function mapJobRow(row: Record<string, unknown>): MediaJobRecord {
  return MediaJobRecordSchema.parse({
    jobId: String(row.job_id),
    projectId: String(row.project_id),
    kind: String(row.kind),
    providerId: String(row.provider_id),
    providerAccountId: String(row.provider_account_id),
    model: String(row.model),
    idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint),
    status: String(row.status),
    providerJobId: row.provider_job_id === null || row.provider_job_id === undefined ? null : String(row.provider_job_id),
    previewProviderJobId: row.preview_provider_job_id ?? null,
    refineProviderJobId: row.refine_provider_job_id ?? null,
    model3dResume: typeof row.model3d_resume === "string" ? JSON.parse(row.model3d_resume) : null,
    collectionOptions: typeof row.collection_options_json === "string" ? JSON.parse(row.collection_options_json) : null,
    checkpoint: typeof row.checkpoint_json === "string" ? JSON.parse(row.checkpoint_json) : null,
    localPath: row.local_path === null || row.local_path === undefined ? null : String(row.local_path),
    contentHash: row.content_hash === null || row.content_hash === undefined ? null : String(row.content_hash),
    mediaType: row.media_type === null || row.media_type === undefined ? null : String(row.media_type),
    costUsd: Number(row.cost_usd ?? 0),
    confirmedNotExecuted: Number(row.confirmed_not_executed ?? 0) !== 0,
    errorMessage: row.error_message === null || row.error_message === undefined ? null : scrubMediaProviderText(String(row.error_message)),
    resultJson: row.result_json === null || row.result_json === undefined ? null : String(row.result_json),
    ownerPid: row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

/**
 * Durable SQLite WAL journal for paid/asynchronous media generation jobs
 * (3D models, audio, SFX, music, images). Guarantees crash-safe idempotency
 * and prevents accidental double-charging across restarts.
 */
export class MediaJobJournal {
  private readonly db: DatabaseSync;
  private readonly isPidAlive: (pid: number) => boolean;
  private closed = false;
  readonly dbPath: string;

  constructor(dbPath: string, opts?: MediaJobJournalOptions) {
    if (dbPath !== ":memory:") {
      assertLocalNonNetworkRoot(dbPath);
      dbPath = path.resolve(dbPath);
      const dbDir = path.dirname(dbPath);
      assertNoSymlinkPathSync(dbDir, { leaf: "directory", allowMissing: true });
      mkdirSync(dbDir, { recursive: true });
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        assertNoSymlinkPathSync(dbPath + suffix, { leaf: "file", allowMissing: true });
      }
    }
    this.dbPath = dbPath;
    this.isPidAlive = opts?.isPidAlive ?? isProcessAlive;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
        | { journal_mode?: unknown }
        | undefined;
      const mode = modeRow?.journal_mode;
      if (dbPath !== ":memory:" && mode !== "wal") {
        throw new Error(`SQLite media job journal requires WAL journal mode (got ${String(mode)}): ${dbPath}`);
      }
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
      `);
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS media_jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_account_id TEXT NOT NULL,
        model TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_job_id TEXT,
        local_path TEXT,
        content_hash TEXT,
        media_type TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        confirmed_not_executed INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        result_json TEXT,
        owner_pid INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, kind, provider_account_id, idempotency_key)
      );

      CREATE INDEX IF NOT EXISTS idx_media_jobs_project_status
        ON media_jobs(project_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_media_jobs_provider_job
        ON media_jobs(provider_id, provider_job_id);
      CREATE INDEX IF NOT EXISTS idx_media_jobs_operation
        ON media_jobs(project_id, kind, idempotency_key);

      CREATE TABLE IF NOT EXISTS paid_media (
        project_id TEXT NOT NULL, creation_id TEXT NOT NULL, slot TEXT NOT NULL,
        intent_version INTEGER NOT NULL, operation_id TEXT UNIQUE NOT NULL,
        media_job_id TEXT UNIQUE NOT NULL REFERENCES media_jobs(job_id),
        reserved INTEGER NOT NULL, budget INTEGER NOT NULL, authorization TEXT NOT NULL,
        quarantined INTEGER NOT NULL DEFAULT 0,
        policy_digest TEXT NOT NULL, cas_version INTEGER NOT NULL, revision INTEGER NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, intake_hash TEXT, adopted_digest TEXT,
        PRIMARY KEY(project_id, creation_id, slot, intent_version)
      );
      CREATE TABLE IF NOT EXISTS stage_models (
        project_id TEXT NOT NULL, creation_id TEXT NOT NULL,
        media_job_id TEXT UNIQUE NOT NULL REFERENCES media_jobs(job_id),
        policy_digest TEXT NOT NULL, cas_version INTEGER NOT NULL, revision INTEGER NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, intake_hash TEXT, adopted_digest TEXT,
        PRIMARY KEY(project_id, creation_id)
      );
    `);
    this.runTransaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(media_jobs)").all();
      if (columns.some((column) => column.name === "model3d_resume")) return;
      this.db.exec(`
        ALTER TABLE media_jobs ADD COLUMN model3d_resume TEXT;
        ALTER TABLE media_jobs ADD COLUMN preview_provider_job_id TEXT;
        ALTER TABLE media_jobs ADD COLUMN refine_provider_job_id TEXT;
        UPDATE media_jobs SET refine_provider_job_id = provider_job_id
          WHERE provider_job_id LIKE 'refine:%';
        UPDATE media_jobs SET preview_provider_job_id = provider_job_id
          WHERE provider_job_id LIKE 'preview:%';
        UPDATE media_jobs SET status = 'unknown_outcome', provider_job_id = NULL,
          owner_pid = NULL, confirmed_not_executed = 0, version = version + 1,
          error_message = 'Legacy Meshy preview requires reconciliation before refine'
          WHERE preview_provider_job_id IS NOT NULL AND status IN ('submitted', 'unknown_outcome');
        UPDATE media_jobs SET status = 'unknown_outcome', confirmed_not_executed = 0, version = version + 1
          WHERE kind = 'model3d' AND status = 'failed' AND confirmed_not_executed = 1
            AND error_message LIKE 'Tripo%HTTP %'
            AND error_message NOT GLOB '*HTTP 40[013][),]*'
            AND error_message NOT GLOB '*HTTP 422[),]*';
      `);
    });
    this.runTransaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(media_jobs)").all();
      if (!columns.some((column) => column.name === "collection_options_json")) {
        this.db.exec(`ALTER TABLE media_jobs ADD COLUMN collection_options_json TEXT;`);
      }
      if (!columns.some((column) => column.name === "checkpoint_json")) {
        this.db.exec(`ALTER TABLE media_jobs ADD COLUMN checkpoint_json TEXT;`);
      }
    });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blender_jobs (
        job_key TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_pid INTEGER,
        output_rel_dir TEXT NOT NULL,
        artifact_hashes_json TEXT NOT NULL,
        receipt_json TEXT,
        error_message TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_blender_jobs_slot_status
        ON blender_jobs(slot_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS blender_job_materializations (
        job_key TEXT NOT NULL,
        output_rel_dir TEXT NOT NULL,
        artifact_hashes_json TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_key, output_rel_dir)
      );
    `);
  }

  private runTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  getJob(jobId: string): MediaJobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM media_jobs WHERE job_id = ?`)
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  getJobByKey(key: MediaJobKeyLookup): MediaJobRecord | null {
    const projectId = requireNonEmpty(key.projectId, "projectId");
    const kind = MediaJobKindSchema.parse(key.kind);
    const providerAccountId = (key.providerAccountId ?? "default").trim() || "default";
    const idempotencyKey = requireNonEmpty(key.idempotencyKey, "idempotencyKey");
    const row = this.db
      .prepare(
        `SELECT * FROM media_jobs
         WHERE project_id = ? AND kind = ? AND provider_account_id = ? AND idempotency_key = ?`,
      )
      .get(projectId, kind, providerAccountId, idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  getJobByOperationId(projectId: string, kind: MediaJobKind, operationId: string): MediaJobRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM media_jobs WHERE project_id = ? AND kind = ? AND idempotency_key = ? LIMIT 2
    `).all(projectId, kind, operationId);
    if (rows.length > 1) {
      throw new MediaJobConflictError("Media operation ID matches more than one legacy provider account");
    }
    return rows[0] ? mapJobRow(rows[0]) : null;
  }

  private reservePaid(job: MediaJobRecord, grant: PaidMediaAuthorization): void {
    const { projectId, kind, collectionOptions: options } = job;
    const stage = options?.stageModel;
    if (projectId !== grant.projectId || kind !== grant.kind ||
        requireSafeIdentity(grant.creationJobId, "creationJobId") !== grant.creationJobId ||
        requireSafeIdentity(grant.slot, "slot") !== grant.slot ||
        !isValidSha256Hex(grant.policyDigest) || grant.providerId !== job.providerId ||
        grant.providerAccountId !== job.providerAccountId || grant.model !== job.model ||
        grant.outputPath !== options?.outputPath || options.expectedOutputBaseHash !== null ||
        ![grant.intentVersion, grant.reserveMicros, grant.budgetMicros].every(n => Number.isSafeInteger(n) && n > 0) ||
        job.idempotencyKey !== paidMediaOperationId(projectId, kind, grant) ||
        (kind === "model3d" && (!stage || stage.slot !== grant.slot || stage.creationJobId !== grant.creationJobId ||
          stage.policyDigest !== grant.policyDigest)) || (kind !== "model3d" && stage)) {
      throw new MediaJobConflictError("Invalid paid operation authorization");
    }
    if (kind === "model3d" && this.db.prepare("SELECT 1 FROM stage_models WHERE project_id=? AND creation_id=?")
        .get(projectId, grant.creationJobId)) throw new MediaJobConflictError("Legacy single-operation grant already used");
    const budget = this.db.prepare(`
      SELECT MIN(budget) AS cap, SUM(MAX(reserved, cost_usd * 1000000)) AS used,
        MAX(CASE WHEN slot=? THEN intent_version ELSE 0 END) AS latest, MAX(cancelled) AS cancelled
      FROM paid_media JOIN media_jobs ON media_jobs.job_id=paid_media.media_job_id
      WHERE paid_media.project_id=? AND creation_id=?
    `).get(grant.slot, projectId, grant.creationJobId)!;
    if (budget.cancelled || Number(budget.latest) >= grant.intentVersion ||
        (budget.cap !== null && budget.cap !== grant.budgetMicros) ||
        Number(budget.used) > grant.budgetMicros - grant.reserveMicros) {
      throw new MediaJobConflictError("Paid budget exceeded, cancelled or stale intent");
    }
    this.db.prepare(`INSERT INTO paid_media(project_id, creation_id, slot, intent_version, operation_id,
      media_job_id, reserved, budget, policy_digest, authorization, cas_version, revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(projectId, grant.creationJobId, grant.slot, grant.intentVersion,
        job.idempotencyKey, job.jobId, grant.reserveMicros, grant.budgetMicros, grant.policyDigest,
        computeCanonicalFingerprint(grant), stage?.casVersion ?? 0, stage?.revision ?? 0);
  }

  quarantinePaidJob(jobId: string): void {
    this.db.prepare("UPDATE paid_media SET quarantined=1 WHERE media_job_id=?").run(jobId);
  }

  /** Recheck before dispatch and again before collection. Superseded jobs remain billable history. */
  assertPaidAuthorization(jobId: string, grant: PaidMediaAuthorization): void {
    const row = this.db.prepare(`SELECT authorization FROM paid_media p WHERE media_job_id=? AND cancelled=0 AND quarantined=0
      AND NOT EXISTS (SELECT 1 FROM paid_media n WHERE n.project_id=p.project_id AND n.creation_id=p.creation_id
        AND n.slot=p.slot AND n.intent_version>p.intent_version)`).get(jobId);
    if (!row || row.authorization !== computeCanonicalFingerprint(grant)) {
      throw new MediaJobConflictError("Expired or mismatched paid authorization");
    }
  }

  /** Legacy callers can see only their single grant. Paid slots require the exact operation. */
  stageModel(projectId: string, scope: StageModelScope, operationId?: string) {
    const row = operationId
      ? this.db.prepare(`SELECT * FROM paid_media p WHERE project_id=? AND creation_id=? AND operation_id=? AND quarantined=0
          AND NOT EXISTS (SELECT 1 FROM paid_media n WHERE n.project_id=p.project_id AND n.creation_id=p.creation_id
            AND n.slot=p.slot AND n.intent_version>p.intent_version)`).get(projectId, scope.creationJobId, operationId)
      : this.db.prepare("SELECT * FROM stage_models WHERE project_id=? AND creation_id=?")
        .get(projectId, scope.creationJobId);
    if (!row) return null;
    if (row.cancelled || row.cas_version !== scope.casVersion || row.revision !== scope.revision ||
        row.policy_digest !== scope.policyDigest || scope.policyVersion !== 1) {
      throw new MediaJobConflictError("Expired or cancelled stage model lease");
    }
    const job = this.getJob(String(row.media_job_id));
    if (!job || job.projectId !== projectId || job.kind !== "model3d" ||
        job.collectionOptions?.stageModel?.creationJobId !== scope.creationJobId ||
        job.collectionOptions.stageModel.policyDigest !== scope.policyDigest || !job.collectionOptions.outputPath) {
      throw new MediaJobConflictError("Invalid creation media identity");
    }
    return { job, target: job.collectionOptions.outputPath, slot: job.collectionOptions.stageModel.slot,
      required: job.collectionOptions.stageModel.required, adoptedDigest: row.adopted_digest as string | null,
      intakeHash: row.intake_hash as string | null };
  }

  recordStageIntake(projectId: string, scope: StageModelScope, operationId: string, hash: string) {
    this.runTransaction(() => {
      const paid = this.stageModel(projectId, scope, operationId);
      const grant = paid ?? this.stageModel(projectId, scope);
      if (!grant || (paid && paid.job.contentHash !== hash) || (grant.intakeHash && grant.intakeHash !== hash) ||
          grant.job.idempotencyKey !== operationId || grant.job.status !== "completed" ||
          !isValidSha256Hex(hash) || grant.adoptedDigest) throw new MediaJobConflictError("Invalid model intake");
      this.db.prepare(paid ? "UPDATE paid_media SET intake_hash=? WHERE media_job_id=?" : "UPDATE stage_models SET intake_hash=? WHERE media_job_id=?").run(hash, grant.job.jobId);
    });
  }

  /** Only a verified Host publication can advance the lease to the next candidate. */
  advanceStageModel(projectId: string, scope: StageModelScope, next: { casVersion: number; revision: number; adoptedDigest?: string }, operationId?: string) {
    this.runTransaction(() => {
      const grant = this.stageModel(projectId, scope, operationId);
      if (operationId && (!grant || grant.adoptedDigest)) throw new MediaJobConflictError("Expired paid stage grant");
      if (!grant) return;
      if (next.casVersion !== scope.casVersion + 1 || next.revision !== scope.revision + 1 ||
          (next.adoptedDigest && (!grant.intakeHash || !isValidSha256Hex(next.adoptedDigest)))) {
        throw new MediaJobConflictError("Unverified model handoff");
      }
      this.db.prepare(operationId ? "UPDATE paid_media SET cas_version=?, revision=?, adopted_digest=? WHERE media_job_id=?" :
        "UPDATE stage_models SET cas_version=?, revision=?, adopted_digest=? WHERE media_job_id=?")
        .run(next.casVersion, next.revision, next.adoptedDigest ?? null, grant.job.jobId);
    });
  }

  cancelStageModel(projectId: string, creationJobId: string) {
    // Revoke local collection, without falsely claiming the remote provider cancelled.
    this.runTransaction(() => {
      this.db.prepare("UPDATE stage_models SET cancelled=1 WHERE project_id=? AND creation_id=?").run(projectId, creationJobId);
      this.db.prepare("UPDATE paid_media SET cancelled=1 WHERE project_id=? AND creation_id=?").run(projectId, creationJobId);
    });
  }

  listJobs(filter?: MediaJobListFilter): MediaJobRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.projectId !== undefined) {
      clauses.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter?.kind !== undefined) {
      clauses.push("kind = ?");
      args.push(MediaJobKindSchema.parse(filter.kind));
    }
    if (filter?.providerId !== undefined) {
      clauses.push("provider_id = ?");
      args.push(filter.providerId);
    }
    if (filter?.status !== undefined) {
      clauses.push("status = ?");
      args.push(MediaJobStatusSchema.parse(filter.status));
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitClause = "";
    if (filter?.limit !== undefined) {
      const limit = Math.max(0, Math.floor(filter.limit));
      limitClause = " LIMIT ?";
      args.push(limit);
    }

    const rows = this.db
      .prepare(`SELECT * FROM media_jobs ${where} ORDER BY updated_at DESC, rowid DESC${limitClause}`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }

  claimSubmission(input: MediaJobClaimInput): MediaJobClaimResult {
    const projectId = requireSafeIdentity(input.projectId, "projectId");
    const kind = MediaJobKindSchema.parse(input.kind);
    const providerId = scrubMediaProviderText(requireNonEmpty(input.providerId, "providerId"));
    const providerAccountId = requireSafeIdentity(input.providerAccountId?.trim() || "default", "providerAccountId");
    const model = scrubMediaProviderText(requireNonEmpty(input.model, "model"));
    const idempotencyKey = requireSafeIdentity(input.idempotencyKey, "idempotencyKey");
    const requestFingerprint = input.requestFingerprint.trim();
    if (!isValidSha256Hex(requestFingerprint)) {
      throw new Error("MediaJobJournal: requestFingerprint must be a 64-char lowercase SHA-256 hex digest");
    }
    const ownerPid = normalizeOwnerPid(input.ownerPid);
    const initialStatus: "claimed" | "queued" = input.initialStatus === "queued" ? "queued" : "claimed";
    const model3dResume = input.model3dResume
      ? Model3dResumeSettingsSchema.parse(sanitizeJsonValue(input.model3dResume))
      : null;
    if (input.collectionOptions?.outputPath !== undefined) {
      assertTrackedSourcePath(requireSafeIdentity(input.collectionOptions.outputPath, "outputPath"));
    }
    const collectionOptions = input.collectionOptions
      ? MediaJobCollectionOptionsSchema.parse(sanitizeJsonValue(input.collectionOptions))
      : null;

    return this.runTransaction(() => {
      const paid = input.paidAuthorization;
      const reservation = this.db.prepare("SELECT media_job_id FROM paid_media WHERE operation_id=?").get(idempotencyKey);
      if (reservation && !paid) throw new MediaJobConflictError("Paid authorization required");
      const existing = paid || input.operationScoped
        ? this.getJobByOperationId(projectId, kind, idempotencyKey)
        : this.getJobByKey({ projectId, kind, providerAccountId, idempotencyKey });
      const now = new Date().toISOString();

      if (!existing) {
        const created = MediaJobRecordSchema.parse({
          jobId: randomUUID(),
          projectId,
          kind,
          providerId,
          providerAccountId,
          model,
          idempotencyKey,
          requestFingerprint,
          status: initialStatus,
          providerJobId: null,
          previewProviderJobId: null,
          refineProviderJobId: null,
          model3dResume,
          collectionOptions,
          checkpoint: null,
          localPath: null,
          contentHash: null,
          mediaType: null,
          costUsd: 0,
          confirmedNotExecuted: false,
          errorMessage: null,
          resultJson: null,
          ownerPid,
          version: 1,
          createdAt: now,
          updatedAt: now,
        });
        this.db
          .prepare(
            `INSERT INTO media_jobs (
              job_id, project_id, kind, provider_id, provider_account_id, model,
              idempotency_key, request_fingerprint, status, provider_job_id,
              local_path, content_hash, media_type, cost_usd, confirmed_not_executed,
              error_message, result_json, owner_pid, version, created_at, updated_at,
              model3d_resume, collection_options_json, checkpoint_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            created.jobId,
            created.projectId,
            created.kind,
            created.providerId,
            created.providerAccountId,
            created.model,
            created.idempotencyKey,
            created.requestFingerprint,
            created.status,
            created.ownerPid,
            created.version,
            created.createdAt,
            created.updatedAt,
            model3dResume ? JSON.stringify(model3dResume) : null,
            collectionOptions ? JSON.stringify(collectionOptions) : null,
          );
        const scope = collectionOptions?.stageModel;
        if (paid) {
          this.reservePaid(created, paid);
        } else if (scope) {
          if (this.db.prepare("SELECT 1 FROM paid_media p JOIN media_jobs m ON m.job_id=p.media_job_id WHERE p.project_id=? AND creation_id=? AND m.kind='model3d'").get(projectId, scope.creationJobId)) {
            throw new MediaJobConflictError("Creation already has explicit paid slots");
          }
          if (kind !== "model3d" || !collectionOptions?.outputPath || collectionOptions.expectedOutputBaseHash !== null ||
              this.stageModel(projectId, scope)) throw new MediaJobConflictError("Use the original stage model operation");
          this.db.prepare("INSERT INTO stage_models(project_id,creation_id,media_job_id,policy_digest,cas_version,revision) VALUES (?,?,?,?,?,?)")
            .run(projectId, scope.creationJobId, created.jobId, scope.policyDigest, scope.casVersion, scope.revision);
        }
        return { action: "submit", job: created };
      }

      if (paid) {
        this.assertPaidAuthorization(existing.jobId, paid);
        if (existing.requestFingerprint !== requestFingerprint || existing.providerAccountId !== providerAccountId ||
            existing.providerId !== providerId || existing.model !== model ||
            computeCanonicalFingerprint(existing.collectionOptions) !== computeCanonicalFingerprint(collectionOptions)) {
          throw new MediaJobFingerprintMismatchError(idempotencyKey);
        }
        if (collectionOptions?.stageModel && !this.stageModel(projectId, collectionOptions.stageModel, idempotencyKey)) {
          throw new MediaJobConflictError("Expired paid model grant");
        }
        return this.resolveExistingClaim(existing, now);
      }

      const compatibleLegacyRow = !existing.model3dResume && existing.requestFingerprint === input.legacyRequestFingerprint;
      if ((!compatibleLegacyRow && existing.requestFingerprint !== requestFingerprint) || existing.providerAccountId !== providerAccountId) {
        throw new MediaJobFingerprintMismatchError(idempotencyKey);
      }

      if (existing.collectionOptions?.stageModel || collectionOptions?.stageModel) {
        const grant = collectionOptions?.stageModel && this.stageModel(projectId, collectionOptions.stageModel);
        if (!grant || grant.job.jobId !== existing.jobId || grant.target !== collectionOptions?.outputPath ||
            grant.slot !== collectionOptions.stageModel!.slot) throw new MediaJobConflictError("Mismatched stage model operation");
        // Observation cannot reclaim a failed job, even when the provider marked it retryable.
        return this.resolveExistingClaim(existing, now);
      }

      return this.resolveExistingClaim(
        existing,
        now,
        ownerPid,
        model3dResume,
        requestFingerprint,
        initialStatus,
        collectionOptions,
      );
    });
  }

  /** Durably queue a media operation before issuing any remote provider request. */
  enqueueSubmission(input: Omit<MediaJobClaimInput, "initialStatus">): MediaJobClaimResult {
    return this.claimSubmission({ ...input, initialStatus: "queued" });
  }

  /** Atomically mark a queued job as actively dispatching right before calling the remote provider. */
  transitionQueuedToClaimed(
    jobId: string,
    params: { expectedVersion: number; ownerPid?: number },
  ): { claimed: boolean; job: MediaJobRecord } {
    const ownerPid = normalizeOwnerPid(params.ownerPid);
    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId);
      if (this.db.prepare(`SELECT 1 FROM paid_media p WHERE media_job_id=? AND (cancelled=1 OR quarantined=1 OR EXISTS
          (SELECT 1 FROM paid_media n WHERE n.project_id=p.project_id AND n.creation_id=p.creation_id AND n.slot=p.slot
           AND n.intent_version>p.intent_version))`).get(jobId) ||
          existing.status !== "queued" || existing.version !== params.expectedVersion) {
        return { claimed: false, job: existing };
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'claimed',
               owner_pid = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'queued'`,
        )
        .run(ownerPid, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        return { claimed: false, job: this.getJob(jobId) ?? existing };
      }
      return {
        claimed: true,
        job: MediaJobRecordSchema.parse({
          ...existing,
          status: "claimed",
          ownerPid,
          version: nextVersion,
          updatedAt: now,
        }),
      };
    });
  }

  /** Persist an intermediate provider checkpoint (such as a Voxa3D export handle) with optimistic CAS. */
  recordCheckpoint(jobId: string, params: RecordCheckpointInput): MediaJobRecord {
    const parsedPatch = MediaJobCheckpointSchema.parse(sanitizeJsonValue(params.checkpoint));
    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (!canRecordProviderProgress(existing.status)) {
        throw new MediaJobConflictError(`Cannot checkpoint media job "${jobId}" from ${existing.status}`);
      }
      const merged = MediaJobCheckpointSchema.parse({
        ...(existing.checkpoint ?? {}),
        ...parsedPatch,
      });
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET checkpoint_json = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(JSON.stringify(merged), nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        checkpoint: merged,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  /** Observe/recover an operation without ever reclaiming a failed submission. */
  resumeJob(jobId: string): MediaJobClaimResult {
    return this.runTransaction(() => this.resolveExistingClaim(
      this.requireExistingJob(jobId),
      new Date().toISOString(),
    ));
  }

  private resolveExistingClaim(
    existing: MediaJobRecord, now: string, ownerPid?: number,
    model3dResume?: Model3dResumeSettings | null, requestFingerprint = existing.requestFingerprint,
    initialStatus: "claimed" | "queued" = "claimed",
    collectionOptions?: MediaJobCollectionOptions | null,
  ): MediaJobClaimResult {
    if (existing.status === "completed") {
      return { action: "reuse_completed", job: existing };
    }

    if (existing.status === "submitted") {
      return { action: existing.ownerPid !== null && this.isPidAlive(existing.ownerPid) ? "in_progress" : "poll_remote", job: existing };
    }

    if (existing.status === "unknown_outcome") {
      if (existing.providerJobId) {
        return { action: existing.ownerPid !== null && this.isPidAlive(existing.ownerPid) ? "in_progress" : "poll_remote", job: existing };
      }
      return { action: "failed_terminal", job: existing };
    }

    if (existing.status === "queued") {
      if (existing.ownerPid !== null && this.isPidAlive(existing.ownerPid)) {
        return { action: "in_progress", job: existing };
      }
      if (ownerPid === undefined) {
        this.db.prepare(`
          UPDATE media_jobs SET status = 'failed', confirmed_not_executed = 1,
            error_message = ?, owner_pid = NULL, version = version + 1, updated_at = ?
          WHERE job_id = ? AND version = ? AND status = 'queued'
        `).run("Previous owner exited before dispatch; retry generation with the same operation ID and inputs", now, existing.jobId, existing.version);
        return { action: "failed_terminal", job: this.requireExistingJob(existing.jobId) };
      }
      const nextVersion = existing.version + 1;
      const nextCollectionOptions = existing.collectionOptions ?? collectionOptions ?? null;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = ?,
               owner_pid = ?,
               model3d_resume = COALESCE(?, model3d_resume),
               collection_options_json = ?,
               request_fingerprint = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'queued'`,
        )
        .run(
          initialStatus,
          ownerPid,
          model3dResume ? JSON.stringify(model3dResume) : null,
          nextCollectionOptions ? JSON.stringify(nextCollectionOptions) : null,
          requestFingerprint,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        const latest = this.getJob(existing.jobId) ?? existing;
        return { action: "in_progress", job: latest };
      }
      const reclaimed = MediaJobRecordSchema.parse({
        ...existing,
        status: initialStatus,
        ownerPid,
        model3dResume: model3dResume ?? existing.model3dResume ?? null,
        collectionOptions: nextCollectionOptions,
        requestFingerprint,
        version: nextVersion,
        updatedAt: now,
      });
      return { action: "submit", job: reclaimed };
    }

    if (existing.status === "claimed") {
      if (existing.ownerPid !== null && this.isPidAlive(existing.ownerPid)) {
        return { action: "in_progress", job: existing };
      }
      const nextVersion = existing.version + 1;
      const errorMessage = existing.model3dResume?.rigAttemptStarted
        ? "Previous owner exited during cloud rigging; the base GLB can be recovered"
        : "Previous owner process exited before recording provider job ID";
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'unknown_outcome',
               error_message = ?,
               owner_pid = NULL,
               confirmed_not_executed = 0,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'claimed'`,
        )
        .run(errorMessage, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        const latest = this.getJob(existing.jobId) ?? existing;
        return { action: "in_progress", job: latest };
      }
      const updated = MediaJobRecordSchema.parse({
        ...existing,
        status: "unknown_outcome",
        errorMessage,
        ownerPid: null,
        confirmedNotExecuted: false,
        version: nextVersion,
        updatedAt: now,
      });
      return { action: updated.providerJobId && updated.model3dResume?.rigAttemptStarted ? "poll_remote" : "failed_terminal", job: updated };
    }

    // status === "failed"
    if (ownerPid !== undefined && existing.confirmedNotExecuted === true) {
      const nextVersion = existing.version + 1;
      const nextCollectionOptions = existing.collectionOptions ?? collectionOptions ?? null;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = ?,
               owner_pid = ?,
               confirmed_not_executed = 0,
               error_message = NULL,
               provider_job_id = NULL,
               model3d_resume = ?,
               collection_options_json = ?,
               checkpoint_json = NULL,
               request_fingerprint = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'failed' AND confirmed_not_executed = 1`,
        )
        .run(
          initialStatus,
          ownerPid,
          model3dResume ? JSON.stringify(model3dResume) : null,
          nextCollectionOptions ? JSON.stringify(nextCollectionOptions) : null,
          requestFingerprint,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        const latest = this.getJob(existing.jobId) ?? existing;
        return { action: "in_progress", job: latest };
      }
      const reclaimed = MediaJobRecordSchema.parse({
        ...existing,
        status: initialStatus,
        ownerPid,
        providerJobId: null,
        model3dResume: model3dResume ?? null,
        collectionOptions: nextCollectionOptions,
        checkpoint: null,
        requestFingerprint,
        confirmedNotExecuted: false,
        errorMessage: null,
        version: nextVersion,
        updatedAt: now,
      });
      return { action: "submit", job: reclaimed };
    }

    return { action: "failed_terminal", job: existing };
  }

  /** One live process may poll a remote task and perform its follow-up stages. */
  claimRemoteProcessing(jobId: string, expectedVersion: number, ownerPid?: number): { claimed: boolean; job: MediaJobRecord } {
    return this.runTransaction(() => {
      const job = this.requireExistingJob(jobId);
      if (job.version !== expectedVersion || !job.providerJobId ||
          (job.status !== "submitted" && job.status !== "unknown_outcome") ||
          (job.ownerPid !== null && this.isPidAlive(job.ownerPid))) {
        return { claimed: false, job };
      }
      this.db.prepare(`
        UPDATE media_jobs SET status = 'submitted', owner_pid = ?, error_message = NULL,
          version = version + 1, updated_at = ? WHERE job_id = ? AND version = ?
      `).run(normalizeOwnerPid(ownerPid), new Date().toISOString(), jobId, expectedVersion);
      return { claimed: true, job: this.requireExistingJob(jobId) };
    });
  }

  /** Release live polling ownership while keeping a remote job durably resumable in `submitted` (pending) state. */
  releaseRemoteProcessing(jobId: string, expectedVersion: number): MediaJobRecord {
    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, expectedVersion);
      if (existing.status !== "submitted") {
        return existing;
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ? AND status = 'submitted'`,
        )
        .run(nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  /** Claim the paid transition before making the refine POST. A crash leaves only the preview ID. */
  claimMeshyRefine(
    jobId: string,
    params: { previewProviderJobId: string; expectedVersion: number; ownerPid?: number },
  ): { claimed: boolean; job: MediaJobRecord } {
    const previewId = assertSafeProviderJobId(params.previewProviderJobId);
    const ownerPid = normalizeOwnerPid(params.ownerPid);
    return this.runTransaction(() => {
      const job = this.requireExistingJob(jobId);
      if (job.version !== params.expectedVersion || !previewId.startsWith("preview:") ||
        job.providerJobId !== previewId || job.refineProviderJobId ||
        (job.status !== "submitted" && job.status !== "unknown_outcome")) {
        return { claimed: false, job };
      }
      this.db.prepare(`
        UPDATE media_jobs SET status = 'claimed', provider_job_id = NULL,
          preview_provider_job_id = ?, owner_pid = ?, confirmed_not_executed = 0,
          error_message = NULL, version = version + 1, updated_at = ?
        WHERE job_id = ? AND version = ?
      `).run(previewId, ownerPid, new Date().toISOString(), jobId, job.version);
      return { claimed: true, job: this.requireExistingJob(jobId) };
    });
  }

  /** Claim the paid rigging workflow once while retaining the completed generation task for recovery. */
  claimModel3dRig(jobId: string, expectedVersion: number, ownerPid?: number): { claimed: boolean; job: MediaJobRecord } {
    return this.runTransaction(() => {
      const job = this.requireExistingJob(jobId);
      const settings = job.model3dResume;
      if (job.version !== expectedVersion || !settings?.rig || settings.rigAttemptStarted ||
        !job.providerJobId || (job.status !== "submitted" && job.status !== "unknown_outcome")) {
        return { claimed: false, job };
      }
      this.db.prepare(`
        UPDATE media_jobs SET status = 'claimed', owner_pid = ?, model3d_resume = ?,
          error_message = NULL, version = version + 1, updated_at = ?
        WHERE job_id = ? AND version = ?
      `).run(normalizeOwnerPid(ownerPid), JSON.stringify({ ...settings, rigAttemptStarted: true }),
        new Date().toISOString(), jobId, job.version);
      return { claimed: true, job: this.requireExistingJob(jobId) };
    });
  }

  recordRemoteSubmitted(jobId: string, params: RecordRemoteSubmittedInput): MediaJobRecord {
    const providerJobId = assertSafeProviderJobId(params.providerJobId);
    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (existing.status === "submitted" && existing.providerJobId === providerJobId) return existing;
      if (existing.status !== "claimed") {
        throw new MediaJobConflictError(
          `Cannot transition media job "${jobId}" from ${existing.status} to submitted`,
        );
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const previewProviderJobId = providerJobId.startsWith("preview:") ? providerJobId : existing.previewProviderJobId ?? null;
      const refineProviderJobId = providerJobId.startsWith("refine:") ? providerJobId : existing.refineProviderJobId ?? null;
      const checkpointPatch = params.checkpoint && MediaJobCheckpointSchema.parse(sanitizeJsonValue(params.checkpoint));
      const checkpoint = checkpointPatch ? { ...existing.checkpoint, ...checkpointPatch } : existing.checkpoint ?? null;
      const ownerPid = params.keepOwner ? existing.ownerPid : null;
      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'submitted',
               provider_job_id = ?,
               preview_provider_job_id = ?,
               refine_provider_job_id = ?,
               error_message = NULL,
               confirmed_not_executed = 0,
               owner_pid = ?,
               checkpoint_json = ?,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(providerJobId, previewProviderJobId, refineProviderJobId, ownerPid,
          checkpoint ? JSON.stringify(checkpoint) : null, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "submitted",
        providerJobId,
        previewProviderJobId,
        refineProviderJobId,
        errorMessage: null,
        confirmedNotExecuted: false,
        ownerPid,
        checkpoint,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordCompleted(jobId: string, params: RecordCompletedInput): MediaJobRecord {
    const contentHash = params.contentHash.trim();
    if (!isValidSha256Hex(contentHash)) {
      throw new Error("MediaJobJournal: contentHash must be a 64-char lowercase SHA-256 hex digest");
    }
    const mediaType = requireSafeIdentity(params.mediaType, "mediaType");
    const localPath =
      params.localPath !== undefined ? assertSafeLocalPath(params.localPath) : undefined;
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;
    const resultJson =
      params.resultJson !== undefined ? sanitizeResultJson(params.resultJson) : undefined;
    if (
      params.costUsd !== undefined &&
      (!Number.isFinite(params.costUsd) || params.costUsd < 0)
    ) {
      throw new Error("MediaJobJournal: costUsd must be a finite non-negative number");
    }

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (existing.status === "completed" &&
          (existing.contentHash !== contentHash || existing.mediaType !== mediaType)) {
        throw new MediaJobConflictError(`Cannot replace the artifact of completed media job "${jobId}"`);
      }
      if (existing.status !== "completed" && !canRecordProviderProgress(existing.status)) {
        throw new MediaJobConflictError(`Cannot complete media job "${jobId}" from ${existing.status}`);
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextLocalPath = localPath ?? existing.localPath;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;
      const nextCostUsd = Math.max(params.costUsd ?? 0, existing.costUsd);
      // Retain evidence of a charge even if it exceeded the host reservation.
      // Such a result may not be promoted into a live slot.
      this.db.prepare("UPDATE paid_media SET quarantined=1 WHERE media_job_id=? AND reserved < ?")
        .run(jobId, nextCostUsd * 1_000_000);
      const nextResultJson = resultJson ?? existing.resultJson;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'completed',
               local_path = ?,
               content_hash = ?,
               media_type = ?,
               cost_usd = ?,
               provider_job_id = ?,
               result_json = ?,
               confirmed_not_executed = 0,
               error_message = NULL,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(
          nextLocalPath,
          contentHash,
          mediaType,
          nextCostUsd,
          nextProviderJobId,
          nextResultJson,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "completed",
        localPath: nextLocalPath,
        contentHash,
        mediaType,
        costUsd: nextCostUsd,
        providerJobId: nextProviderJobId,
        resultJson: nextResultJson,
        confirmedNotExecuted: false,
        errorMessage: null,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordUnknownOutcome(jobId: string, params: RecordUnknownOutcomeInput): MediaJobRecord {
    const safeError = scrubMediaProviderText(requireNonEmpty(params.errorMessage, "errorMessage"));
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (!canRecordProviderProgress(existing.status)) {
        throw new MediaJobConflictError(
          `Cannot transition media job "${jobId}" from ${existing.status} to unknown_outcome`,
        );
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'unknown_outcome',
               error_message = ?,
               provider_job_id = ?,
               confirmed_not_executed = 0,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(safeError, nextProviderJobId, nextVersion, now, existing.jobId, existing.version);
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "unknown_outcome",
        errorMessage: safeError,
        providerJobId: nextProviderJobId,
        confirmedNotExecuted: false,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  recordFailed(jobId: string, params: RecordFailedInput): MediaJobRecord {
    const safeError = scrubMediaProviderText(requireNonEmpty(params.errorMessage, "errorMessage"));
    const confirmedNotExecuted = Boolean(params.confirmedNotExecuted);
    const providerJobId =
      params.providerJobId !== undefined
        ? assertSafeProviderJobId(params.providerJobId)
        : undefined;

    return this.runTransaction(() => {
      const existing = this.requireExistingJob(jobId, params.expectedVersion);
      if (!canRecordProviderProgress(existing.status) && !(existing.status === "queued" && confirmedNotExecuted)) {
        throw new MediaJobConflictError(
          `Cannot transition media job "${jobId}" from ${existing.status} to failed`,
        );
      }
      if (confirmedNotExecuted && (providerJobId || existing.providerJobId || existing.previewProviderJobId || existing.refineProviderJobId)) {
        throw new MediaJobConflictError(`Cannot mark submitted media job "${jobId}" as never executed`);
      }
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const nextProviderJobId = providerJobId ?? existing.providerJobId;

      const res = this.db
        .prepare(
          `UPDATE media_jobs
           SET status = 'failed',
               error_message = ?,
               confirmed_not_executed = ?,
               provider_job_id = ?,
               owner_pid = NULL,
               version = ?,
               updated_at = ?
           WHERE job_id = ? AND version = ?`,
        )
        .run(
          safeError,
          confirmedNotExecuted ? 1 : 0,
          nextProviderJobId,
          nextVersion,
          now,
          existing.jobId,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on media job "${jobId}"`);
      }
      return MediaJobRecordSchema.parse({
        ...existing,
        status: "failed",
        errorMessage: safeError,
        confirmedNotExecuted,
        providerJobId: nextProviderJobId,
        ownerPid: null,
        version: nextVersion,
        updatedAt: now,
      });
    });
  }

  private requireExistingJob(jobId: string, expectedVersion?: number): MediaJobRecord {
    const existing = this.getJob(jobId);
    if (!existing) {
      throw new MediaJobConflictError(`Media job not found: ${jobId}`);
    }
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new MediaJobConflictError(
        `Media job "${jobId}" version conflict: expected ${expectedVersion}, actual ${existing.version}`,
      );
    }
    return existing;
  }

  getBlenderJob(jobKey: string): BlenderJournalJobRecord | null {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const row = this.db
      .prepare(`SELECT * FROM blender_jobs WHERE job_key = ?`)
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapBlenderJobRow(row) : null;
  }

  listBlenderJobs(filter?: BlenderJobListFilter): BlenderJournalJobRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.slotId !== undefined) {
      clauses.push("slot_id = ?");
      args.push(requireSafeIdentity(filter.slotId, "slotId"));
    }
    if (filter?.status !== undefined) {
      if (filter.status !== "running") BlenderAssetJobStatusSchema.parse(filter.status);
      clauses.push("status = ?");
      args.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitClause = "";
    if (filter?.limit !== undefined) {
      limitClause = " LIMIT ?";
      args.push(Math.max(0, Math.floor(filter.limit)));
    }
    const rows = this.db
      .prepare(`SELECT * FROM blender_jobs ${where} ORDER BY updated_at DESC, rowid DESC${limitClause}`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapBlenderJobRow);
  }

  /**
   * Durably claims a deterministic Blender asset job by `jobKey`:
   * - If already `completed` with a valid receipt, returns `reuse_completed` so callers verify
   *   on-disk SHA-256 hashes and skip re-running Blender.
   * - If previously `running` under a dead PID (crash recovery), atomically reclaims ownership.
   */
  claimBlenderJob(input: ClaimBlenderJobInput): ClaimBlenderJobResult {
    const jobKey = requireSafeIdentity(input.jobKey, "jobKey");
    const jobId = requireSafeIdentity(input.jobId, "jobId");
    const slotId = requireSafeIdentity(input.slotId, "slotId");
    const outputRelDir = assertSafeLocalPath(input.outputRelDir);
    const ownerPid = normalizeOwnerPid(input.ownerPid);

    return this.runTransaction(() => {
      const existing = this.getBlenderJob(jobKey);
      const now = new Date().toISOString();
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO blender_jobs (
              job_key, job_id, slot_id, status, owner_pid, output_rel_dir,
              artifact_hashes_json, receipt_json, error_message, version, created_at, updated_at
            ) VALUES (?, ?, ?, 'running', ?, ?, '{}', NULL, NULL, 1, ?, ?)`,
          )
          .run(jobKey, jobId, slotId, ownerPid, outputRelDir, now, now);
        return { action: "execute", record: this.requireExistingBlenderJob(jobKey) };
      }

      if (existing.status === "completed" && existing.receipt !== null) {
        return { action: "reuse_completed", record: existing };
      }

      if (existing.status === "running" && existing.ownerPid !== null && this.isPidAlive(existing.ownerPid)) {
        return { action: "in_progress", record: existing };
      }

      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE blender_jobs
           SET job_id = ?,
               slot_id = ?,
               status = 'running',
               owner_pid = ?,
               output_rel_dir = ?,
               error_message = NULL,
               version = ?,
               updated_at = ?
           WHERE job_key = ? AND version = ?`,
        )
        .run(jobId, slotId, ownerPid, outputRelDir, nextVersion, now, jobKey, existing.version);
      if (res.changes !== 1) {
        return { action: "in_progress", record: this.requireExistingBlenderJob(jobKey) };
      }
      return { action: "execute", record: this.requireExistingBlenderJob(jobKey) };
    });
  }

  recordBlenderJobCompleted(
    jobKey: string,
    params: RecordBlenderJobCompletedInput,
  ): BlenderJournalJobRecord {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const receipt = BlenderAssetJobReceiptSchema.parse(params.receipt);
    const normalizedHashes: Record<string, string> = {};
    for (const [relPath, hash] of Object.entries(params.artifactHashes)) {
      const cleanRel = assertSafeLocalPath(relPath);
      const cleanHash = hash.trim().toLowerCase();
      if (!isValidSha256Hex(cleanHash)) {
        throw new Error(`MediaJobJournal: invalid SHA-256 hash for Blender artifact "${cleanRel}"`);
      }
      normalizedHashes[cleanRel] = cleanHash;
    }

    return this.runTransaction(() => {
      const existing = this.requireExistingBlenderJob(key, params.expectedVersion);
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE blender_jobs
           SET job_id = ?,
               slot_id = ?,
               status = 'completed',
               owner_pid = NULL,
               artifact_hashes_json = ?,
               receipt_json = ?,
               error_message = NULL,
               version = ?,
               updated_at = ?
           WHERE job_key = ? AND version = ?`,
        )
        .run(
          receipt.jobId,
          receipt.slotId,
          JSON.stringify(normalizedHashes),
          JSON.stringify(receipt),
          nextVersion,
          now,
          key,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on Blender job "${key}"`);
      }
      this.db
        .prepare(
          `INSERT INTO blender_job_materializations (
             job_key, output_rel_dir, artifact_hashes_json, receipt_json, updated_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(job_key, output_rel_dir) DO UPDATE SET
             artifact_hashes_json = excluded.artifact_hashes_json,
             receipt_json = excluded.receipt_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          key,
          existing.outputRelDir,
          JSON.stringify(normalizedHashes),
          JSON.stringify(receipt),
          now,
        );
      return this.requireExistingBlenderJob(key);
    });
  }

  getBlenderMaterialization(
    jobKey: string,
    outputRelDir: string,
  ): BlenderMaterializationRecord | null {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const cleanDir = assertSafeLocalPath(outputRelDir);
    const row = this.db
      .prepare(
        `SELECT * FROM blender_job_materializations WHERE job_key = ? AND output_rel_dir = ?`,
      )
      .get(key, cleanDir) as Record<string, unknown> | undefined;
    return row ? mapBlenderMaterializationRow(row) : null;
  }

  listBlenderMaterializations(jobKey: string): BlenderMaterializationRecord[] {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const rows = this.db
      .prepare(
        `SELECT * FROM blender_job_materializations WHERE job_key = ? ORDER BY updated_at DESC`,
      )
      .all(key) as Array<Record<string, unknown>>;
    return rows.map(mapBlenderMaterializationRow);
  }

  recordBlenderMaterialization(
    jobKey: string,
    outputRelDir: string,
    params: { receipt: BlenderAssetJobReceipt; artifactHashes: Record<string, string> },
  ): BlenderMaterializationRecord {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const cleanDir = assertSafeLocalPath(outputRelDir);
    const receipt = BlenderAssetJobReceiptSchema.parse(params.receipt);
    const normalizedHashes: Record<string, string> = {};
    for (const [relPath, hash] of Object.entries(params.artifactHashes)) {
      const cleanRel = assertSafeLocalPath(relPath);
      const cleanHash = hash.trim().toLowerCase();
      if (!isValidSha256Hex(cleanHash)) {
        throw new Error(`MediaJobJournal: invalid SHA-256 hash for Blender artifact "${cleanRel}"`);
      }
      normalizedHashes[cleanRel] = cleanHash;
    }
    const now = new Date().toISOString();
    return this.runTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO blender_job_materializations (
             job_key, output_rel_dir, artifact_hashes_json, receipt_json, updated_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(job_key, output_rel_dir) DO UPDATE SET
             artifact_hashes_json = excluded.artifact_hashes_json,
             receipt_json = excluded.receipt_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          key,
          cleanDir,
          JSON.stringify(normalizedHashes),
          JSON.stringify(receipt),
          now,
        );
      return {
        jobKey: key,
        outputRelDir: cleanDir,
        artifactHashes: normalizedHashes,
        receipt,
        updatedAt: now,
      };
    });
  }

  invalidateBlenderMaterialization(jobKey: string, outputRelDir: string): boolean {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const cleanDir = assertSafeLocalPath(outputRelDir);
    return this.runTransaction(() => {
      const res = this.db
        .prepare(`DELETE FROM blender_job_materializations WHERE job_key = ? AND output_rel_dir = ?`)
        .run(key, cleanDir);
      return res.changes > 0;
    });
  }

  recordBlenderJobOutcome(
    jobKey: string,
    params: RecordBlenderJobOutcomeInput,
  ): BlenderJournalJobRecord {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const status = BlenderAssetJobStatusSchema.parse(params.status);
    if (status === "completed") {
      throw new Error("Use recordBlenderJobCompleted for completed Blender jobs");
    }
    const receipt = params.receipt ? BlenderAssetJobReceiptSchema.parse(params.receipt) : null;
    const safeError = params.errorMessage
      ? scrubMediaProviderText(params.errorMessage.trim())
      : receipt?.errorMessage ?? null;

    return this.runTransaction(() => {
      const existing = this.requireExistingBlenderJob(key, params.expectedVersion);
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const res = this.db
        .prepare(
          `UPDATE blender_jobs
           SET status = ?,
               owner_pid = NULL,
               receipt_json = ?,
               error_message = ?,
               version = ?,
               updated_at = ?
           WHERE job_key = ? AND version = ?`,
        )
        .run(
          status,
          receipt ? JSON.stringify(receipt) : null,
          safeError,
          nextVersion,
          now,
          key,
          existing.version,
        );
      if (res.changes !== 1) {
        throw new MediaJobConflictError(`Concurrent modification on Blender job "${key}"`);
      }
      return this.requireExistingBlenderJob(key);
    });
  }

  invalidateBlenderJobCache(jobKey: string, reason = "On-disk artifact hash check failed"): boolean {
    const key = requireSafeIdentity(jobKey, "jobKey");
    const safeReason = scrubMediaProviderText(reason);
    return this.runTransaction(() => {
      const existing = this.getBlenderJob(key);
      if (!existing) return false;
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE blender_jobs
           SET status = 'failed',
               owner_pid = NULL,
               receipt_json = NULL,
               artifact_hashes_json = '{}',
               error_message = ?,
               version = version + 1,
               updated_at = ?
           WHERE job_key = ? AND version = ?`,
        )
        .run(safeReason, now, key, existing.version);
      this.db
        .prepare(`DELETE FROM blender_job_materializations WHERE job_key = ?`)
        .run(key);
      return res.changes === 1;
    });
  }

  private requireExistingBlenderJob(jobKey: string, expectedVersion?: number): BlenderJournalJobRecord {
    const existing = this.getBlenderJob(jobKey);
    if (!existing) {
      throw new MediaJobConflictError(`Blender job not found: ${jobKey}`);
    }
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new MediaJobConflictError(
        `Blender job "${jobKey}" version conflict: expected ${expectedVersion}, actual ${existing.version}`,
      );
    }
    return existing;
  }
}

function mapBlenderJobRow(row: Record<string, unknown>): BlenderJournalJobRecord {
  const statusRaw = String(row.status);
  const status: BlenderJournalJobStatus =
    statusRaw === "running" ? "running" : BlenderAssetJobStatusSchema.parse(statusRaw);
  const parsedHashes =
    typeof row.artifact_hashes_json === "string"
      ? (JSON.parse(row.artifact_hashes_json) as Record<string, string>)
      : {};
  const receipt =
    typeof row.receipt_json === "string"
      ? BlenderAssetJobReceiptSchema.parse(JSON.parse(row.receipt_json))
      : null;
  return {
    jobKey: String(row.job_key),
    jobId: String(row.job_id),
    slotId: String(row.slot_id),
    status,
    ownerPid: row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid),
    outputRelDir: String(row.output_rel_dir),
    artifactHashes: parsedHashes,
    receipt,
    errorMessage:
      row.error_message === null || row.error_message === undefined
        ? null
        : scrubMediaProviderText(String(row.error_message)),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapBlenderMaterializationRow(row: Record<string, unknown>): BlenderMaterializationRecord {
  return {
    jobKey: String(row.job_key),
    outputRelDir: String(row.output_rel_dir),
    artifactHashes:
      typeof row.artifact_hashes_json === "string"
        ? (JSON.parse(row.artifact_hashes_json) as Record<string, string>)
        : {},
    receipt: BlenderAssetJobReceiptSchema.parse(JSON.parse(String(row.receipt_json))),
    updatedAt: String(row.updated_at),
  };
}

function canRecordProviderProgress(status: MediaJobStatus): boolean {
  return status === "claimed" || status === "submitted" || status === "unknown_outcome";
}
