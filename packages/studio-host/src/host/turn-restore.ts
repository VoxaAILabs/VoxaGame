import { randomUUID } from "node:crypto";
import { listChangedSourceEntries, openSourceSnapshotForCommit } from "@pressmake/core";
import type { RevisionRecord } from "@pressmake/protocol";
import { computeCanonicalFingerprint } from "@pressmake/protocol/node";
import {
  PreviewTurnRestoreRequestSchema, SubmitTurnRestoreRequestSchema,
  type PreviewTurnRestoreRequest, type SubmitTurnRestoreRequest,
  type TurnRestoreOutcome, type TurnRestoreReview,
} from "../rpc.js";
import { revisionOrigin, revisionTurnStart } from "./revision-origin.js";
import { applyInverseFiles, blocked, planInverseFiles } from "./turn-restore-files.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

type Request = PreviewTurnRestoreRequest;
type Host = StudioHostOpsContext;

function checkHead(host: Host, ctx: OpenProjectSession, req: Request, owner?: AbortController) {
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const sync = ctx.ledger.getProjectSyncState(req.projectId);
  const head = ctx.ledger.getRevision(req.projectId, req.expectedRevision);
  if (host.getActiveProject() !== ctx || !sync || sync.previewRev !== req.expectedRevision ||
      sync.casVersion !== req.expectedCasVersion || !head || head.sourceRev !== req.expectedSourceRev) return blocked("stale");
  if (ctx.needsRepair || ctx.draftPreview || host.refreshBusyFlag(ctx) || host.getActiveTurnCtx() ||
      sync.activeAttemptId || sync.pendingSyncSourceRev || sync.syncedCasVersion !== sync.casVersion ||
      [...host.pendingWrites].some(w => w.ctx === ctx && w.writesProject && w.abortController !== owner)) return blocked("busy");
  const editor = host.getCreatorSession?.();
  const draft = editor?.getSnapshot();
  if (!editor || editor.isClosed() || !draft || draft.projectId !== req.projectId ||
      draft.projectSessionId !== req.projectSessionId || draft.dirty || Object.keys(draft.entityPatchOverlay ?? {}).length ||
      editor.getBaseSourceRev() !== head.sourceRev || editor.getBaseCasVersion() !== sync.casVersion) return blocked("workspace");
  return { status: "current" as const, head, workerEpoch: sync.workerEpoch };
}

function lineage(ctx: OpenProjectSession, req: Request, head: RevisionRecord) {
  const { ledger } = ctx;
  const get = (rev: number) => ledger.getRevision(req.projectId, rev);
  const origin = (rev: RevisionRecord) => revisionOrigin(ledger, rev);
  const selected = get(req.revision);
  if (!selected || selected.sourceRev !== req.sourceRev) return;
  // Only the immediately active local undo may be redone. Its parent is
  // the exact pre-operation result, including the intervening edits.
  const marker = /^studio-turn-undo-v([1-9]\d*)-[0-9a-f-]{36}$/.exec(head.commandId);
  const redo = !!marker && (selected.revision === head.revision || Number(marker[1]) === selected.revision);
  if (redo) {
    const undo = origin(head);
    if (!head.parentRevision || undo?.kind !== "edit" || undo.baseCasVersion !== req.expectedCasVersion - 1) return;
  }
  const tip = redo ? get(Number(marker[1])) : selected;
  const prior = redo ? get(head.parentRevision!) : head;
  if (!tip || !prior || prior.revision === tip.revision) return;
  const start = revisionTurnStart(ledger, tip);
  const first = start && get(start);
  if (!first || !first.parentRevision) return;
  const base = get(first.parentRevision);
  if (!base || base.revision >= first.revision || !origin(base)) return;

  const later: RevisionRecord[] = [];
  let child = prior;
  let upperCas = req.expectedCasVersion - (redo ? 1 : 0);
  while (child.revision !== tip.revision) {
    const info = origin(child);
    if (!info || info.baseCasVersion >= upperCas || !child.parentRevision || child.parentRevision >= child.revision ||
        child.parentRevision < tip.revision || info.turnStartRevision === start ||
        (!info.turnStartRevision && child.commandId.startsWith("studio-refine-"))) return;
    later.push(child);
    upperCas = info.baseCasVersion;
    const parent = get(child.parentRevision);
    if (!parent) return;
    child = parent;
  }
  // Bind every author/refinement receipt, not just the two end points.
  const revisions = [...later];
  for (let rev = tip; ; ) {
    const receipt = origin(rev);
    if (!receipt || receipt.turnStartRevision !== start || receipt.baseCasVersion >= upperCas) return;
    revisions.push(rev);
    if (rev.revision === start) break;
    upperCas = receipt.baseCasVersion;
    const parent = rev.parentRevision && get(rev.parentRevision);
    if (!parent || parent.revision >= rev.revision) return;
    rev = parent;
  }
  const identity = computeCanonicalFingerprint([base, ...revisions, ...(redo ? [head] : [])].map(r =>
    [r.revision, r.parentRevision, r.commandId, r.sourceRev, r.artifactDigestHex, r.evidenceId]));
  return { base, tip, prior, later: later.reverse(), identity, direction: redo ? "redo" as const : "undo" as const };
}

async function prepare(host: Host, ctx: OpenProjectSession, req: Request, owner?: AbortController) {
  const signal = owner?.signal;
  await host.getCreatorSession?.()?.drain();
  signal?.throwIfAborted();
  const current = checkHead(host, ctx, req, owner);
  if (current.status === "blocked") return current;
  const { head, workerEpoch } = current;
  const chain = lineage(ctx, req, head);
  if (!chain) return blocked("lineage");
  const { base, tip, prior, later, direction } = chain;
  const { store } = ctx;
  const live = await store.getWorkspaceSourceChanges(ctx.canonicalWorkspaceDir, head.sourceRev, signal);
  if (live) return blocked("workspace", live.changedFiles);

  const open = (revision: RevisionRecord) => store.openSourceSnapshot(revision.sourceRev);
  const sources = [base, tip, prior, head];
  for (const sourceRev of new Set(sources.map(revision => revision.sourceRev))) {
    try {
      await store.verifySealedSource(sourceRev, signal);
    } catch {
      signal?.throwIfAborted();
      const affected = sources.filter(r => r.sourceRev === sourceRev).map(r => r.revision);
      return { ...blocked("snapshot"), revisions: [...new Set(affected)] };
    }
  }
  const [before, adopted, original] = await Promise.all([open(base), open(tip), open(prior)]);
  const changed = new Set<string>();
  let previous = adopted;
  for (const revision of later) {
    signal?.throwIfAborted();
    const next = revision === prior ? original : await open(revision).catch(() => null);
    if (!next) return { ...blocked("snapshot"), revisions: [revision.revision] };
    for (const path of listChangedSourceEntries(previous.files, next.files)) changed.add(path);
    previous = next;
  }
  const inverse = await planInverseFiles(before, adopted, original, changed);
  if (inverse.status === "blocked") return inverse;
  const active = direction === "redo" ? await open(head) : original;
  if (direction === "redo" && listChangedSourceEntries(inverse.candidate, active.files).length) return blocked("stale");
  const expected = direction === "redo" ? original.files : inverse.candidate;
  const desired = direction === "redo" ? original : before;
  const { paths } = inverse;
  const existing = new Set(active.files.map(file => file.path));
  const projected = new Set(expected.map(file => file.path));
  const files = paths.map(path => ({
    path, action: !projected.has(path) ? "remove" as const : existing.has(path) ? "replace" as const : "add" as const,
  }));
  const reviewDigest = computeCanonicalFingerprint({
    projectId: req.projectId, session: req.projectSessionId, revision: req.revision,
    cas: req.expectedCasVersion, workerEpoch, direction, identity: chain.identity, files,
  });
  const check = checkHead(host, ctx, req, owner);
  if (check.status === "blocked") return check;
  if (check.workerEpoch !== workerEpoch || lineage(ctx, req, check.head)?.identity !== chain.identity) return blocked("stale");
  return {
    status: "prepared" as const, workerEpoch,
    review: { status: "ready" as const, direction, turnRevision: tip.revision, baseRevision: base.revision, files, reviewDigest },
    restoreTurn: (workspace: string, abort: AbortSignal) => applyInverseFiles(workspace, paths, active, desired, abort),
    verify(sourceRev: string) {
      const reviewed = ctx.ledger.getRevision(req.projectId, head.revision);
      if (!reviewed || lineage(ctx, req, reviewed)?.identity !== chain.identity ||
          (direction === "redo" && sourceRev !== prior.sourceRev) ||
          listChangedSourceEntries(expected, openSourceSnapshotForCommit(store.storeRoot, sourceRev).files).length) {
        throw new Error("The candidate no longer matches the reviewed file set");
      }
    },
  };
}

export async function previewTurnRestoreOp(host: Host, raw: Request): Promise<TurnRestoreReview> {
  const req = PreviewTurnRestoreRequestSchema.parse(raw);
  const ctx = host.requireProject();
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const plan = await prepare(host, ctx, req).catch(() => blocked("snapshot"));
  return plan.status === "prepared" ? plan.review : plan;
}

export async function submitTurnRestoreOp(host: Host, raw: SubmitTurnRestoreRequest): Promise<TurnRestoreOutcome> {
  const req = SubmitTurnRestoreRequestSchema.parse(raw);
  const ctx = host.requireProject();
  const status = checkHead(host, ctx, req);
  if (status.status === "blocked") return status;
  return host.trackProjectWrite<TurnRestoreOutcome>(ctx, req.turnToken, async controller => {
    const plan = await prepare(host, ctx, req, controller).catch(() => {
      controller.signal.throwIfAborted();
      return blocked("snapshot");
    });
    if (plan.status !== "prepared") return plan;
    if (req.reviewDigest !== plan.review.reviewDigest) return blocked("stale");
    const { direction, turnRevision } = plan.review;
    const result = await host.runOrchestratedTurn({
      ctx, kind: "edit", turnToken: req.turnToken, abortController: controller,
      verificationTrack: "full_gate", maxAiRepairRounds: 0,
      restoreTurn: plan.restoreTurn, verifyCandidateArtifact: (_, sourceRev) => plan.verify(sourceRev),
      command: {
        commandId: `studio-turn-${direction}-v${turnRevision}-${randomUUID()}`,
        projectId: req.projectId, workerEpoch: plan.workerEpoch, kind: "edit",
        expectedRevision: req.expectedRevision, expectedCasVersion: req.expectedCasVersion,
        prompt: `${direction === "undo" ? "Undo" : "Redo"} creation turn v${turnRevision}`,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
    return { status: "executed", result };
  });
}
