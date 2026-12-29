import type { Page, Summary, Workspace, Rev, Message } from "@pressmake/cloud-contract";
import { StudioTransportError, type CloudStudioTransport } from "./cloud-transport.js";
import type { StudioRuntimeSnapshot, StudioRevisionRecord, StudioChatMessage } from "./studio-runtime.js";

export interface WorkspaceCursor {
  beforeMessageId?: string;
  beforeRevision?: string;
}
export interface CoverTarget {
  revision: number;
  buildId: string;
  mountId?: string;
  generation?: number;
}

// Renames use a version counter independent of the timestamp for other project updates.
function preserveTitle<T extends Summary>(latest: T, other: Summary): T {
  return other.metadataVersion > latest.metadataVersion
    ? { ...latest, title: other.title, metadataVersion: other.metadataVersion }
    : latest;
}

export function mergeProjects(old: readonly Summary[], page: Page<Summary>): Page<Summary> {
  const byId = new Map(old.map((p) => [p.projectId, p]));
  for (const item of page.items) {
    const prev = byId.get(item.projectId);
    if (!prev) byId.set(item.projectId, item);
    else if (item.updatedAt >= prev.updatedAt) byId.set(item.projectId, preserveTitle(item, prev));
    else byId.set(item.projectId, preserveTitle(prev, item));
  }
  return {
    ...page,
    items: [...byId.values()].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.projectId.localeCompare(b.projectId),
    ),
  };
}

export function mergeMessages(old: readonly Message[], fresh: readonly Message[]): Message[] {
  const all = new Map(old.map((m) => [m.messageId, m]));
  for (const m of fresh) if (!all.has(m.messageId)) all.set(m.messageId, m);
  return [...all.values()].sort((a, b) => a.messageId - b.messageId);
}

function mergeWorkspace(old: Workspace | null, page: Workspace, cursors: WorkspaceCursor): Workspace {
  if (!old || old.project.projectId !== page.project.projectId) return page;
  const revisions = new Map([...old.revisions.items, ...page.revisions.items].map((r) => [r.revision, r]));
  return {
    ...page,
    project: preserveTitle(page.project, old.project),
    messages: {
      items: mergeMessages(old.messages.items, page.messages.items),
      nextCursor: cursors.beforeMessageId ? page.messages.nextCursor : old.messages.nextCursor,
    },
    revisions: {
      items: [...revisions.values()].sort((a, b) => b.revision - a.revision),
      nextCursor: cursors.beforeRevision ? page.revisions.nextCursor : old.revisions.nextCursor,
    },
  };
}

// A navigation epoch owns every request spawned by a workspace, including pagination.
// Cancellation is local only. It must never dispatch a server-side cancel command.
export class WorkspaceSession {
  private request = 0;
  private abort = new AbortController();
  private snapshot: Workspace | null = null;
  constructor(readonly transport: CloudStudioTransport) {}
  get signal() {
    return this.abort.signal;
  }
  get current() {
    return this.snapshot;
  }
  dispose() {
    this.request++;
    this.abort.abort();
    this.snapshot = null;
  }
  async navigate(projectId: string) {
    this.dispose();
    this.abort = new AbortController();
    return this.loadWorkspace(projectId);
  }
  async loadWorkspace(projectId: string, cursors: WorkspaceCursor = {}, guard?: AbortSignal) {
    const epoch = ++this.request;
    const signal = guard ? AbortSignal.any([guard, this.signal]) : this.signal;
    let page: Workspace;
    try {
      page = await this.transport.loadWorkspace(projectId, signal, cursors);
    } catch (error) {
      if (signal.aborted || epoch !== this.request) return null;
      throw error;
    }
    if (signal.aborted || epoch !== this.request) return null;
    if (page.project.projectId !== projectId) throw Error("Workspace identity mismatch");
    this.snapshot = mergeWorkspace(this.snapshot, page, cursors);
    return this.snapshot;
  }
  async renameProject(title: string, ifMetadataVersion: number) {
    const project = this.snapshot?.project;
    if (!project) throw Error("Missing project");
    const signal = this.signal;
    const next = await this.transport.renameProject(project.projectId, title, ifMetadataVersion, signal);
    if (signal.aborted || !this.snapshot || next.projectId !== project.projectId) return null;
    if (next.metadataVersion < this.snapshot.project.metadataVersion)
      throw new StudioTransportError("Newer title already loaded", { code: "METADATA_CONFLICT", status: 409 });
    this.snapshot = { ...this.snapshot, project: { ...this.snapshot.project, ...next } };
    return next;
  }
}

export function workspacePatch(data: Workspace, prev: StudioRuntimeSnapshot): Partial<StudioRuntimeSnapshot> {
  const { project, best, published } = data;
  const revisions: Record<number, StudioRevisionRecord> = { ...prev.revisions };
  const record = (r: Rev) => {
    const prior = revisions[r.revision];
    const { buildId, ...base } = r;
    revisions[r.revision] = {
      ...base,
      summary: r.summary ?? "",
      ...(r.buildId ? { buildId: r.buildId } : {}),
      ...(prior?.buildId === r.buildId && prior?.artifactDigest ? { artifactDigest: prior.artifactDigest } : {}),
    };
  };
  if (best) record(best);
  data.revisions.items.forEach(record);
  const ref = data.preview;
  if (ref && revisions[ref.revision]?.buildId === ref.buildId)
    revisions[ref.revision] = { ...revisions[ref.revision]!, artifactDigest: ref.artifactDigest };
  const known = new Map(prev.messages.map((m) => [m.id, m]));
  const messages = data.messages.items.map(
    (m): StudioChatMessage =>
      known.get(String(m.messageId)) ?? {
        id: String(m.messageId),
        messageId: m.messageId,
        role: m.kind === "user" ? "user" : "assistant",
        text: m.body,
        meta: m.meta,
        createdAt: m.createdAt,
        ...(m.revision ? { revision: m.revision } : {}),
        ...(m.jobId ? { jobId: m.jobId } : {}),
      },
  );
  return {
    workspace: data,
    projectId: project.projectId,
    title: project.title,
    titleSource: "manual",
    engine: project.engine,
    draftRevision: project.currentRevision,
    originalRevision: project.revisionCount ? 1 : null,
    bestRevisionId: project.bestRevision,
    publishedReleaseId: published?.releaseId ?? null,
    publishedRevision: published?.revision ?? null,
    publishedShareUrl: published?.shareUrl ?? null,
    revisions,
    messages,
  };
}

export function publicationTarget(state: StudioRuntimeSnapshot) {
  const preview = state.activePreview;
  if (
    !preview ||
    !state.projectId ||
    preview.build.projectId !== state.projectId ||
    preview.build.buildId !== state.activePreviewBuildId ||
    preview.build.status === "rejected" ||
    preview.build.revision !== preview.revision ||
    preview.build.kind !== "formal"
  )
    return null;
  const record = state.revisions[preview.revision];
  const identity = preview.mount.identity;
  if (
    !record ||
    record.buildId !== preview.build.buildId ||
    record.artifactDigest !== preview.build.artifactDigest ||
    !("buildId" in identity) ||
    identity.buildId !== record.buildId ||
    identity.artifactDigest !== record.artifactDigest
  )
    return null;
  return {
    projectId: state.projectId,
    revision: preview.revision,
    buildId: record.buildId,
    artifactDigest: record.artifactDigest,
  };
}
