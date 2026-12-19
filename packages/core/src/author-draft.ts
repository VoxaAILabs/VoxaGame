import { watch, type FSWatcher } from "node:fs";
import type { RuntimeEvent } from "@pressmake/protocol";
import type { AuthorWrite, LocalLedger } from "./ledger.js";
import type { LocalCasStore } from "./store.js";

/**
 * Observe the isolated author tree only. Notifications are invalidation hints,
 * never file names to read or evidence of a successful build. Tool barriers
 * cover multi-file writes, including shells and providers without fs events.
 */
export class AuthorDraft {
  private readonly pending = new Set<string>();
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private watch?: FSWatcher;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;
  private generation = 0;
  private saved: string;
  private preview: string | undefined;

  constructor(
    private readonly ledger: LocalLedger,
    private readonly store: LocalCasStore,
    private readonly writer: AuthorWrite,
    private readonly workspace: string,
    private readonly baseline: string,
    private readonly prepared: string,
    signal?: AbortSignal,
  ) {
    this.saved = prepared;
    this.signal = signal ? AbortSignal.any([signal, this.stop.signal]) : this.stop.signal;
    try {
      this.watch = watch(workspace, { recursive: true, persistent: false, signal: this.signal }, () => this.change());
      this.watch.on("error", () => this.watch?.close());
    } catch {
      // Some filesystems don't support recursive watches. Provider receipts,
      // live candidates and the orchestrator's final snapshot still work.
    }
  }

  observe(event: RuntimeEvent): void {
    if (event.attemptId !== this.writer.lease.attemptId) return;
    if (event.type === "tool_started") {
      this.pending.add(event.callId);
      this.generation++;
    } else if (event.type === "tool_finished") {
      this.pending.delete(event.callId);
      this.change();
    } else if (event.type === "asset_generated") {
      this.change();
    }
  }

  candidate(sourceRev?: string): void {
    this.preview = sourceRev;
    this.change(true);
  }

  private change(immediate = false): void {
    if (this.signal.aborted) return;
    this.generation++;
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending.size) return;
    // Coalesce write bursts. A retained preview already passed the host's
    // stability check, so it can request a snapshot immediately.
    if (immediate) this.flush();
    else this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 250).unref();
  }

  private flush(): void {
    if (this.running || !this.dirty || this.pending.size || this.signal.aborted) return;
    this.dirty = false;
    this.running = this.persist(this.generation).catch(() => {
      // A race, inaccessible file or full disk must leave the previous
      // committed pointer intact. Subsequent real changes retry independently.
    }).finally(() => {
      this.running = undefined;
      if (!this.timer) this.flush();
    });
  }

  private async persist(generation: number): Promise<void> {
    this.ledger.assertAuthor(this.writer);
    const rev = await this.store.computeSourceDigest(this.workspace, this.signal);
    if (this.signal.aborted || this.generation !== generation || rev === this.prepared || rev === this.baseline) return;
    if (rev === this.saved && rev !== this.preview) return;
    const sealed = await this.store.snapshotSource(this.workspace, this.signal);
    if (sealed.sourceRev !== rev || this.generation !== generation) return;
    await this.store.verifyWorkspaceMatchesSourceRev(this.workspace, rev);
    if (this.signal.aborted || this.generation !== generation) return;
    this.ledger.recordPrivateDraft(this.writer, this.baseline, rev, rev === this.preview);
    this.saved = rev;
    this.preview = undefined;
  }

  async close(): Promise<void> {
    this.stop.abort();
    clearTimeout(this.timer);
    this.watch?.close();
    await this.running;
  }
}
