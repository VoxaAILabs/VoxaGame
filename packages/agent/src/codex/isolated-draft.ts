import { lstat, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { authorDraftInbox, copyTrackedWorkspace, hashRegularFileStreamingNoFollow, resolveWorkspacePath } from "@pressmake/core";
import type { RuntimeEvent } from "@pressmake/protocol";
import { listTrackedSourceFiles } from "@pressmake/protocol/node";

async function treeVersion(root: string, signal: AbortSignal) {
  const files = [];
  for (const name of await listTrackedSourceFiles(root, signal)) {
    signal.throwIfAborted();
    const stat = await lstat(await resolveWorkspacePath(root, name), { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Untrusted draft file");
    files.push([name, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]);
  }
  return JSON.stringify(files);
}

/** Coalesce completed tool batches, never poll or expose the live sandbox.
 * Only the Host can seal the resulting private copy under its author lease. */
export class IsolatedDraft {
  private readonly active = new Set<string>();
  private batchFailed = false;
  private generation = 0;
  private timer?: NodeJS.Timeout;
  private transfer = Promise.resolve();
  private version?: string;
  latest: string | undefined;

  constructor(private readonly source: string, private readonly staging: string,
    private readonly inbox: string, private readonly signal: AbortSignal) {}

  observe(event: RuntimeEvent) {
    if (event.type === "tool_started") {
      if (!this.active.size) this.batchFailed = false;
      this.active.add(event.callId);
      this.generation++;
      clearTimeout(this.timer);
    } else if (event.type === "tool_finished") {
      if (!this.active.delete(event.callId)) return;
      // A later successful tool in the same group cannot certify partial writes.
      if (!event.ok) this.batchFailed = true;
      const generation = ++this.generation;
      clearTimeout(this.timer);
      if (this.active.size || this.batchFailed || this.signal.aborted) return;
      this.timer = setTimeout(() => {
        this.transfer = this.transfer.then(() => this.capture(generation)).catch(() => {
          // A racing writer, invalid file or full disk leaves the previous batch intact.
        });
      }, 250).unref();
    }
  }

  private async capture(generation: number) {
    const current = () => !this.signal.aborted && generation === this.generation &&
      authorDraftInbox(this.staging) === this.inbox;
    if (!current()) return;
    const before = await treeVersion(this.source, this.signal);
    if (before === this.version || !current()) return;
    const temp = await mkdtemp(path.join(path.dirname(this.inbox), ".pm-copy-"));
    try {
      await copyTrackedWorkspace(this.source, temp, this.signal);
      // Metadata alone cannot attest to bytes copied while an ancestor was replaced.
      const originals = await listTrackedSourceFiles(this.source, this.signal);
      if (JSON.stringify(originals) !== JSON.stringify(await listTrackedSourceFiles(temp, this.signal))) return;
      for (const name of originals) {
        if (generation !== this.generation) return;
        const hash = async (root: string) => hashRegularFileStreamingNoFollow(
          await resolveWorkspacePath(root, name), this.signal, { useStatCache: true });
        const [source, copy] = await Promise.all([hash(this.source), hash(temp)]);
        if (source.sha256Hex !== copy.sha256Hex) return;
      }
      if (before !== await treeVersion(this.source, this.signal) || !current()) return;
      const batch = path.join(this.inbox, "batch-" + String(generation).padStart(12, "0"));
      await rename(temp, batch);
      const prior = this.latest;
      this.latest = batch;
      this.version = before;
      if (prior) await rm(prior, { recursive: true, force: true });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  async close() {
    clearTimeout(this.timer);
    this.generation++;
    await this.transfer;
  }
}
