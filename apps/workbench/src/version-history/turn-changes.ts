import type {
  PreviewSessionInfo, PreviewTurnRestoreRequest, PressMakeDesktopBridge, RevisionDiffSummary,
  StudioProjectSnapshot, TurnRestorePlan,
} from "../types.js";

type Revision = RevisionDiffSummary["revision"];
type Snapshot = StudioProjectSnapshot;
type Origin = NonNullable<RevisionDiffSummary["origin"]>;

export function mountedSavedRevision(snap: Snapshot | null, preview: PreviewSessionInfo | null): number | null {
  if (!snap || !preview || preview.projectSessionId !== snap.projectSessionId ||
      (preview.projectId !== undefined && preview.projectId !== snap.project.projectId) ||
      preview.isDraft || preview.candidateId || preview.isPrebuiltSample || !preview.artifactDigestHex) return null;
  return snap.revisions.some(rev => rev.revision === preview.revision && rev.projectId === snap.project.projectId &&
    rev.artifactDigestHex === preview.artifactDigestHex) ? preview.revision : null;
}

function identity(rev: Revision) {
  return [rev.projectId, rev.revision, rev.parentRevision, rev.commandId, rev.sourceRev,
    rev.artifactSourceRev ?? null, rev.artifactDigestHex, rev.evidenceId];
}

export function sameRevision(a: Revision | null | undefined, b: Revision | null | undefined): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(identity(a)) === JSON.stringify(identity(b));
}

export function sameWorkspace(a: Snapshot, b: Snapshot | null): b is Snapshot {
  if (!b || a.projectSessionId !== b.projectSessionId || a.project.projectId !== b.project.projectId ||
      a.pointers.projectId !== b.pointers.projectId || a.syncState.projectId !== b.syncState.projectId ||
      a.workspaceDir !== b.workspaceDir || a.pointers.workerEpoch !== b.pointers.workerEpoch ||
      a.pointers.previewRev !== b.pointers.previewRev || a.pointers.casVersion !== b.pointers.casVersion ||
      a.revisions.length !== b.revisions.length) return false;
  if (a.revisions === b.revisions) return true;
  // Verification can replace evidence without advancing the project CAS.
  const revisions = new Map(b.revisions.map(r => [r.revision, r]));
  return a.revisions.every(r => sameRevision(r, revisions.get(r.revision)));
}

export interface TurnChanges {
  tip: Revision;
  base: Revision | null;
  // Absent for a single-version comparison without a proven creation turn.
  turn?: { revisions: Revision[]; key: string };
  summary: RevisionDiffSummary;
}

export interface TurnRestore {
  direction: "undo" | "redo";
  expected: Snapshot;
  onSynced(after: Snapshot): void;
}

export interface ReviewedInverse {
  request: PreviewTurnRestoreRequest;
  expected: Snapshot;
  plan: TurnRestorePlan;
}

function author(origin: Origin | undefined, start: number, cas: number): origin is Origin {
  return !!origin && (origin.kind === "edit" || origin.kind === "create") &&
    !!origin.attemptId?.trim() && origin.turnStartRevision === start &&
    Number.isSafeInteger(origin.baseCasVersion) && origin.baseCasVersion >= 0 && origin.baseCasVersion < cas;
}

// Resolve only the selected lineage, on demand. The first commit can fork from
// any earlier revision. Inside a turn every edge must be a direct CAS successor.
export async function readTurnChanges(
  snap: Snapshot, revision: number, desktop: Pick<PressMakeDesktopBridge, "getRevisionSummary">,
  current: () => boolean,
): Promise<TurnChanges | null> {
  const projectId = snap.project.projectId;
  const records = new Map(snap.revisions.map(rev => [rev.revision, rev]));
  const tip = records.get(revision);
  if (!tip || records.size !== snap.revisions.length || tip.projectId !== projectId ||
      (snap.pointers.projectId && snap.pointers.projectId !== projectId) ||
      (snap.syncState.projectId && snap.syncState.projectId !== projectId)) return null;

  async function read(rev: Revision, base: Revision | null, includeFileDiff: boolean) {
    if (!current() || rev.projectId !== projectId || (base && base.projectId !== projectId)) return null;
    const summary = await desktop.getRevisionSummary({
      projectId, projectSessionId: snap.projectSessionId, revision: rev.revision,
      ...(base ? { compareToRevision: base.revision } : {}), includeFileDiff,
    });
    return current() && sameRevision(summary.revision, rev) && sameRevision(summary.previousRevision, base)
      ? summary : null;
  }

  const parentOf = (rev: Revision) => rev.parentRevision === null ? null : records.get(rev.parentRevision);
  const parent = parentOf(tip);
  if (parent === undefined) return null;
  const selected = await read(tip, parent, true);
  if (!selected) return null;
  const single = { tip, base: parent, summary: selected };
  const start = selected.origin?.turnStartRevision;
  if (!start || !Number.isSafeInteger(start) || start < 1 || start > revision ||
      snap.pointers.projectId !== projectId || !snap.workspaceDir || !snap.projectSessionId) return single;

  const chain: Revision[] = [];
  const attempts = new Set<string>();
  let nextCas: number | null = null;
  let step = selected;
  while (true) {
    const { revision: rev, origin } = step;
    if (!author(origin, start, snap.pointers.casVersion) || attempts.has(origin.attemptId) ||
        (nextCas !== null && origin.baseCasVersion + 1 !== nextCas) ||
        !rev.sourceRev || !rev.artifactDigestHex || !rev.commandId || !rev.evidenceId ||
        rev.revision < start || (rev.parentRevision !== null && rev.parentRevision >= rev.revision)) return single;
    chain.push(rev);
    attempts.add(origin.attemptId);
    nextCas = origin.baseCasVersion;
    const base = parentOf(rev);
    if (base === undefined) return single;
    if (rev.revision === start) {
      if (base && (!base.commandId || !base.sourceRev || !base.artifactDigestHex || !base.evidenceId)) return single;
      // The host cannot diff against an empty project. Keep the exact
      // previousRevision for display in that case, without inventing a v0.
      const summary = !base || chain.length === 1 ? selected : await read(tip, base, true);
      if (!summary || summary.origin?.attemptId !== selected.origin?.attemptId || summary.origin?.kind !== selected.origin?.kind ||
          summary.origin?.turnStartRevision !== start || summary.origin?.baseCasVersion !== selected.origin?.baseCasVersion) return null;
      const key = JSON.stringify([base && identity(base), chain.map(identity), [...attempts], nextCas]);
      return { tip, base, turn: { revisions: chain.reverse(), key }, summary };
    }
    if (!base || base.revision < start || origin.kind !== "edit") return single;
    const previous = parentOf(base);
    if (previous === undefined) return single;
    const prior = await read(base, previous, false);
    if (!prior) return single;
    step = prior;
  }
}

type Redo = { target: number; key: string };
interface Journal { cas: number; head: number; entries: Redo[] }

// Storage is only a pointer to a possible redo. Re-read the sealed comparison
// and its complete provenance before offering the operation, also after restart.
export function createTurnRedo() {
  const memory = new Map<string, Journal>();
  const name = (snap: Snapshot) => "pressmake.turnRedo.v1." + JSON.stringify([snap.project.projectId, snap.workspaceDir]);
  function entries(snap: Snapshot): Redo[] {
    const id = name(snap);
    let saved = memory.get(id);
    try {
      const raw = window.localStorage.getItem(id);
      if (raw) saved = JSON.parse(raw) as Journal;
    } catch { /* storage can be disabled */ }
    if (!saved || saved.cas !== snap.pointers.casVersion || saved.head !== snap.pointers.previewRev ||
        !Array.isArray(saved.entries) || !saved.entries.every(item => item && Number.isSafeInteger(item.target) &&
          item.target > 0 && typeof item.key === "string")) return [];
    return saved.entries;
  }

  function action(snap: Snapshot, changes: TurnChanges) {
    if (!changes.turn || !changes.base) return null;
    const records = new Map(snap.revisions.map(r => [r.revision, r]));
    if (snap.project.projectId !== changes.tip.projectId ||
        ![changes.base, ...changes.turn.revisions].every(r => sameRevision(r, records.get(r.revision)))) return null;
    if (snap.pointers.previewRev === changes.tip.revision) return "undo";
    const redo = entries(snap).at(-1);
    return changes.base.revision === snap.pointers.previewRev && redo?.target === changes.tip.revision &&
      redo.key === changes.turn.key ? "redo" : null;
  }

  function committed(before: Snapshot, after: Snapshot, changes: TurnChanges) {
    const direction = action(before, changes);
    if (!direction || !changes.turn || !changes.base) return;
    const target = direction === "undo" ? changes.base : changes.tip;
    if (name(before) !== name(after) || before.projectSessionId !== after.projectSessionId ||
        before.pointers.workerEpoch !== after.pointers.workerEpoch || after.needsRepair ||
        after.pointers.casVersion !== before.pointers.casVersion + 1 || after.pointers.previewRev !== target.revision ||
        after.syncState.syncedCasVersion !== after.pointers.casVersion || after.syncState.pendingSyncSourceRev ||
        !sameRevision(after.revisions.find(r => r.revision === target.revision), target)) return;
    const stack = entries(before).slice();
    if (direction === "undo") stack.push({ target: changes.tip.revision, key: changes.turn.key });
    else stack.pop();
    const id = name(after);
    const saved = { cas: after.pointers.casVersion, head: target.revision, entries: stack.slice(-32) };
    memory.set(id, saved);
    try {
      if (stack.length) window.localStorage.setItem(id, JSON.stringify(saved));
      else window.localStorage.removeItem(id);
    } catch { /* Keep the exact session result even without persistent storage. */ }
  }

  return { action, committed, target: (snap: Snapshot) => entries(snap).at(-1)?.target };
}
