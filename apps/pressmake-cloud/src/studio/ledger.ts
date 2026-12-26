import {
  StudioAccountSchema, StudioLedgerEntrySchema, StudioOperationSchema, isValidSha256Hex,
  type StudioAccount, type StudioLedgerEntry, type StudioOperation,
} from "@pressmake/cloud-contract";
import { generateOpaqueId } from "../auth/pkce.js";
import type { D1PreparedStatement } from "../cf-types.js";
import { atomic, event, id, parse, record, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { activeLease, leasedJob, leaseArgs, type StudioLease } from "./leases.js";

export async function account(ctx: StudioContext, accountId: string) {
  const row = await sql(ctx, "SELECT * FROM studio_accounts WHERE tenant_id=? AND account_id=?",
    ctx.ownerId, accountId).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return StudioAccountSchema.parse(record(row));
}

// Provisioning is a server operation. Repeating it cannot top up an account.
export async function openAccount(ctx: StudioContext, unit: string, available: number) {
  const a = parse(StudioAccountSchema, {accountId: generateOpaqueId("account"),
    tenantId: ctx.ownerId, unit, available, reserved: 0, version: 0});
  await sql(ctx, `INSERT INTO studio_accounts(account_id,tenant_id,unit,available,reserved)
    SELECT ?,id,?,?,0 FROM users WHERE id=? AND suspended_at IS NULL
    ON CONFLICT(tenant_id,unit) DO NOTHING`, a.accountId, unit, available, ctx.ownerId).run();
  const row = await sql(ctx, "SELECT * FROM studio_accounts WHERE tenant_id=? AND unit=?", ctx.ownerId, unit).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return StudioAccountSchema.parse(record(row));
}

export async function ledger(ctx: StudioContext, accountId: string) {
  await account(ctx, accountId);
  const rows = await sql(ctx, `SELECT l.* FROM studio_ledger l JOIN studio_accounts a USING(account_id)
    WHERE a.tenant_id=? AND l.account_id=? ORDER BY l.created_at DESC,l.event_key DESC LIMIT 100`,
    ctx.ownerId, accountId).all();
  return rows.results.map(r => StudioLedgerEntrySchema.parse(record(r)));
}

async function lookup(ctx: StudioContext, operationId: string) {
  const row = await sql(ctx, `SELECT o.* FROM studio_operations o JOIN studio_accounts a USING(account_id)
    JOIN studio_jobs j ON j.job_id=o.job_id AND j.user_id=a.tenant_id WHERE o.operation_id=? AND a.tenant_id=?`,
    id(operationId), ctx.ownerId).first();
  return row ? StudioOperationSchema.parse(record(row)) : null;
}

export async function operation(ctx: StudioContext, operationId: string) {
  const row = await lookup(ctx, operationId);
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return row;
}

function entries(ctx: StudioContext, a: StudioAccount, o: StudioOperation, kind: StudioLedgerEntry["kind"],
  amount: number) {
  const reserve = kind === "reserve";
  const available = reserve ? -o.reserved : o.reserved - amount;
  const frozen = reserve ? o.reserved : -o.reserved;
  // Account mutation is conditional even after a successful operation insert.
  // A concurrent insufficient balance must roll back the entire batch.
  return [
    sql(ctx, `UPDATE studio_accounts SET available=available+?,reserved=reserved+?,version=version+1
      WHERE account_id=? AND tenant_id=? AND available+? BETWEEN 0 AND 9007199254740991
      AND reserved+? BETWEEN 0 AND 9007199254740991`,
      available, frozen, a.accountId, ctx.ownerId, available, frozen),
    sql(ctx, `INSERT INTO studio_ledger(event_key,account_id,operation_id,kind,available_delta,reserved_delta,created_at)
      SELECT ?,account_id,?,?,?,?,? FROM studio_accounts WHERE account_id=? AND tenant_id=?`,
      generateOpaqueId("entry"), o.operationId, kind, available, frozen, ctx.now().toISOString(), a.accountId, ctx.ownerId),
    event(ctx, o.jobId, reserve ? "usage" : "settlement", {
      operationId: o.operationId, ...reserve ? {} : {usage: {unit: a.unit, amount}},
    }),
  ];
}

type Reservation = Pick<StudioOperation, "operationId" | "accountId" | "provider" | "model" | "effort"
  | "requestDigest" | "reserved">;

type Submission = { text: boolean; checkpoint: D1PreparedStatement[] };

export async function reserve(ctx: StudioContext, lease: StudioLease, request: Reservation, submission?: Submission) {
  const o = parse(StudioOperationSchema, {...request, jobId: lease.jobId, externalJobId: null,
    status: "reserved", actual: null, receiptDigest: null});
  async function replay(prior: StudioOperation) {
    requireStudio(prior.jobId === o.jobId && prior.accountId === o.accountId && prior.provider === o.provider
      && prior.model === o.model && prior.effort === o.effort && prior.requestDigest === o.requestDigest
      && prior.reserved === o.reserved, "OPERATION_CONFLICT", 409);
    // Never turn a replay of a successful authorization into a second send.
    if (submission) {
      await beginSubmission(ctx, lease, o.operationId, submission);
      return { ...prior, status: "submitted" as const };
    }
    return prior;
  }
  const prior = await lookup(ctx, o.operationId);
  if (prior) return replay(prior);
  await leasedJob(ctx, lease);
  const a = await account(ctx, o.accountId);
  try {
    await atomic(ctx, "BUDGET_EXCEEDED",
      sql(ctx, `INSERT INTO studio_operations(operation_id,account_id,job_id,provider,model,effort,
        request_digest,reserved,status) SELECT ?,?,job_id,?,?,?,?,?,'reserved' FROM studio_jobs WHERE ` + activeLease,
        o.operationId, o.accountId, o.provider, o.model, o.effort, o.requestDigest, o.reserved, ...leaseArgs(ctx, lease)),
      ...entries(ctx, a, o, "reserve", o.reserved),
      ...authorization(ctx, lease, o.operationId, submission));
    return submission ? { ...o, status: "submitted" as const } : o;
  } catch (error) {
    const existing = await lookup(ctx, o.operationId);
    if (existing) return replay(existing);
    await leasedJob(ctx, lease);
    if (error instanceof StudioError && (await account(ctx, o.accountId)).available >= o.reserved)
      throw new StudioError("OPERATION_CONFLICT");
    throw error;
  }
}

// Exactly one transition authorizes an upstream send. A timeout after this
// point can only lead to lookup/reconciliation, never a second send.
function authorization(ctx: StudioContext, lease: StudioLease, operationId: string, submission?: Submission) {
  if (!submission) return [];
  return [
    sql(ctx, `UPDATE studio_operations SET status='submitted' WHERE operation_id=? AND status='reserved'
      AND account_id IN (SELECT account_id FROM studio_accounts WHERE tenant_id=?)
      AND job_id IN (SELECT job_id FROM studio_jobs WHERE ${activeLease})`,
      operationId, ctx.ownerId, ...leaseArgs(ctx, lease)),
    ...(submission.text ? [sql(ctx, "INSERT INTO studio_text_receipts(operation_id) VALUES (?)", operationId)] : []),
    ...submission.checkpoint,
  ];
}

export async function beginSubmission(ctx: StudioContext, lease: StudioLease, operationId: string,
  submission: Submission = { text: false, checkpoint: [] }) {
  const o = await operation(ctx, operationId);
  requireStudio(o.jobId === lease.jobId, "OPERATION_CONFLICT", 409);
  await atomic(ctx, "RECONCILIATION_REQUIRED", ...authorization(ctx, lease, operationId, submission));
}

export async function pendingReconciliation(ctx: StudioContext, operationId: string, externalJobId?: string,
  checkpoint: D1PreparedStatement[] = []) {
  const o = await operation(ctx, operationId);
  const external = externalJobId === undefined ? o.externalJobId : id(externalJobId);
  if (o.status === "reconciling" && external === o.externalJobId) {
    if (checkpoint.length) await atomic(ctx, "STALE_LEASE", ...checkpoint);
    return o;
  }
  await atomic(ctx, "OPERATION_CONFLICT",
    sql(ctx, `UPDATE studio_operations SET status='reconciling',external_job_id=?
      WHERE operation_id=? AND status IN ('reserved','submitted','reconciling')
        AND (external_job_id IS NULL OR external_job_id=?)
        AND account_id IN (SELECT account_id FROM studio_accounts WHERE tenant_id=?)`,
      external, operationId, external, ctx.ownerId),
    event(ctx, o.jobId, "usage", {operationId, errorCode: "RECONCILIATION_REQUIRED"}), ...checkpoint);
  return operation(ctx, operationId);
}

type Outcome = {actual: number; receiptDigest: string} | {refund: true; receiptDigest: string};

// A trusted provider lookup may finish after expiry or cancellation. Keep this
// transaction independent of lease ownership and all revision pointers.
export async function reconcile(ctx: StudioContext, operationId: string, outcome: Outcome) {
  const o = await operation(ctx, operationId);
  return commitSettlement(ctx, o, outcome, [], "usage");
}

// The runner must persist the reply and the charge in the same transaction.
// Without the checkpoint a reclaimed lease would only see the submission,
// but the already settled operation could never enter reconciliation.
export async function commitSettlement(ctx: StudioContext, o: StudioOperation, outcome: Outcome,
  checkpoint: D1PreparedStatement[], evidence?: "usage" | "reply", textSubmission?: string) {
  const {operationId} = o;
  const refund = "refund" in outcome;
  const actual = refund ? 0 : outcome.actual;
  const status = refund ? "refunded" : "settled";
  requireStudio(Number.isSafeInteger(actual) && actual >= 0 && isValidSha256Hex(outcome.receiptDigest));
  // Only text operations authorized with a binding can accept a second kind
  // of proof. Keep media, refunds and closed legacy operations on exact replay.
  const column = evidence === "reply" ? "reply_digest" : "usage_digest";
  const binding = !refund && evidence && await sql(ctx,
    `SELECT ${column} AS recorded FROM studio_text_receipts WHERE operation_id=?`, operationId).first();
  if (binding) requireStudio(binding.recorded === null || binding.recorded === outcome.receiptDigest,
    "OPERATION_CONFLICT", 409);
  const proof = binding && binding.recorded === null ? [sql(ctx, `UPDATE studio_text_receipts SET ${column}=?
    WHERE operation_id=? AND (${column} IS NULL OR ${column}=?)`,
    outcome.receiptDigest, operationId, outcome.receiptDigest)] : [];
  if (o.status === "settled" || o.status === "refunded") {
    requireStudio(o.status === status && o.actual === actual &&
      (binding || o.receiptDigest === outcome.receiptDigest), "OPERATION_CONFLICT", 409);
    if (proof.length || checkpoint.length)
      await atomic(ctx, checkpoint.length ? "STALE_LEASE" : "OPERATION_CONFLICT", ...proof, ...checkpoint);
    return o;
  }
  // An in-flight 0011 text submission has no row yet. Only its first
  // settlement may create one, under the same verified checkpoint and writer.
  const upgrade = !binding && !refund && evidence && textSubmission &&
    (o.status === "submitted" || o.status === "reconciling");
  if (upgrade) proof.push(sql(ctx, `INSERT INTO studio_text_receipts(operation_id,${column})
    SELECT ?,? FROM studio_jobs j JOIN studio_projects p USING(project_id)
    WHERE j.job_id=? AND j.user_id=? AND j.kind='author' AND j.checkpoint_digest=?
      AND j.cancelled_at IS NULL AND j.status IN ('queued','running','waiting')
      AND p.writer_job_id=j.job_id AND p.archived_at IS NULL`,
    operationId, outcome.receiptDigest, o.jobId, ctx.ownerId, textSubmission));
  const a = await account(ctx, o.accountId);
  try {
    await atomic(ctx, checkpoint.length || upgrade ? "STALE_LEASE" : "BUDGET_EXCEEDED",
      sql(ctx, `UPDATE studio_operations SET actual=?,receipt_digest=?,status=?
        WHERE operation_id=? AND status IN ('reserved','submitted','reconciling')
        AND account_id IN (SELECT account_id FROM studio_accounts WHERE tenant_id=?)`,
        actual, outcome.receiptDigest, status, operationId, ctx.ownerId),
      ...entries(ctx, a, o, refund ? "refund" : "settle", actual), ...proof, ...checkpoint);
  } catch (error) {
    const previous = await operation(ctx, operationId);
    // The winner may have created an upgrade binding. Read its proof before replay.
    if (previous.status === "settled" || previous.status === "refunded")
      return commitSettlement(ctx, previous, outcome, checkpoint, evidence);
    if ((checkpoint.length || upgrade) && error instanceof StudioError &&
        actual > o.reserved + (await account(ctx, o.accountId)).available)
      throw new StudioError("BUDGET_EXCEEDED");
    throw error;
  }
  return operation(ctx, operationId);
}

export const settle = (ctx: StudioContext, operationId: string, actual: number, receiptDigest: string) =>
  reconcile(ctx, operationId, {actual, receiptDigest});
export const refund = (ctx: StudioContext, operationId: string, receiptDigest: string) =>
  reconcile(ctx, operationId, {refund: true, receiptDigest});
