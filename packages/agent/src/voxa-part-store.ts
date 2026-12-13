import path from "node:path";
import { readdir, rmdir } from "node:fs/promises";
import { assertNoSymlinkPath, createRestrictedWorkspaceOps, syncDir } from "@pressmake/core";
import { MAX_MODEL3D_FILE_BYTES, VoxaPartReceiptSchema, type MediaJobRecord, type VoxaPartReceipt } from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { Model3dProviderError, type DownloadedModel3dArtifact } from "./model3d-shared.js";

/** One namespace per project and journal job. Only validated digests become filenames. */
const memoryJournals = new WeakMap<object, Map<string, Uint8Array>>();
export interface VoxaPartIdentity {
  taskId: string;
  rigTaskId: string;
  baseModelId: string | null;
  rigIdempotencyKey: string | null;
  sourceModelId: string | null;
  riggedModelId: string | null;
  rigVersionId: string | null;
  animation?: {
    rigHash: string;
    slot: string;
    clipName: string;
    kind: string;
    value: string;
    idempotencyKey: string;
  };
}

export class VoxaPartStore {
  private readonly root: string | undefined;
  private readonly memory: Map<string, Uint8Array> | undefined;
  private readonly directory: string;
  private readonly scope: string;

  constructor(journal: { readonly dbPath?: string }, job: MediaJobRecord,
    private readonly inputGlbHash: string, private readonly actionSetFingerprint: string) {
    this.scope = computeCanonicalFingerprint({
      project: job.projectId, job: job.jobId, request: job.requestFingerprint, model: job.model,
      account: job.providerAccountId, provider: job.providerId, task: job.providerJobId,
    });
    this.directory = "voxa-parts/" + sha256Hex(job.projectId) + "/" + sha256Hex(job.jobId);
    if (journal.dbPath && journal.dbPath !== ":memory:") {
      this.root = path.dirname(path.resolve(journal.dbPath));
    } else {
      this.memory = memoryJournals.get(journal) ?? new Map();
      memoryJournals.set(journal, this.memory);
    }
  }

  private receipt(identity: VoxaPartIdentity, contentHash: string, bytes: number): VoxaPartReceipt {
    const part = { version: 1 as const, taskId: identity.taskId, contentHash, bytes,
      inputGlbHash: this.inputGlbHash, actionSetFingerprint: this.actionSetFingerprint };
    return VoxaPartReceiptSchema.parse({ ...part, bindingFingerprint: computeCanonicalFingerprint({
      scope: this.scope, identity, part,
    }) });
  }

  async read(identity: VoxaPartIdentity, receipt: VoxaPartReceipt | undefined, maxBytes: number,
    signal?: AbortSignal): Promise<DownloadedModel3dArtifact | undefined> {
    signal?.throwIfAborted();
    if (!receipt) return;
    if (receipt.taskId !== identity.taskId || receipt.inputGlbHash !== this.inputGlbHash ||
      receipt.actionSetFingerprint !== this.actionSetFingerprint ||
      receipt.bindingFingerprint !== this.receipt(identity, receipt.contentHash, receipt.bytes).bindingFingerprint) {
      throw new Error("Voxa3D part checkpoint does not belong to the current job, task, rig or action");
    }
    if (receipt.bytes > maxBytes) throw new Error("Voxa3D part exceeds the current size budget");
    const file = this.directory + "/" + receipt.contentHash + ".glb";
    let bytes: Uint8Array | undefined;
    if (this.root) {
      try {
        await assertNoSymlinkPath(this.root, { leaf: "directory" });
        bytes = await createRestrictedWorkspaceOps(this.root).readBytes(file, {
          maxFileBytes: receipt.bytes, ...(signal && { signal }),
        });
      } catch {
        signal?.throwIfAborted();
        return;
      }
    } else bytes = this.memory?.get(file)?.slice();
    if (!bytes || bytes.byteLength !== receipt.bytes || sha256Hex(bytes) !== receipt.contentHash) return;
    return { bytes, contentHash: receipt.contentHash, mediaType: "model/gltf-binary" };
  }

  /** The caller has verified the rig or strictly merged the donor against this rig. */
  async put(identity: VoxaPartIdentity, artifact: DownloadedModel3dArtifact, previous?: VoxaPartReceipt, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { bytes, contentHash } = artifact;
    if (sha256Hex(bytes) !== contentHash || (previous && (previous.contentHash !== contentHash || previous.bytes !== bytes.byteLength))) {
      throw new Error("Voxa3D re-downloaded GLB differs from the verified task output");
    }
    const receipt = this.receipt(identity, contentHash, bytes.byteLength);
    const file = this.directory + "/" + contentHash + ".glb";
    if (this.root) {
      try {
        await assertNoSymlinkPath(this.root, { leaf: "directory" });
        await createRestrictedWorkspaceOps(this.root).writeBytes(file, bytes, {
          maxFileBytes: MAX_MODEL3D_FILE_BYTES, ...(signal && { signal }),
        });
        // The sandbox fsyncs the temporary file before atomic rename. Flush all
        // newly created parents before publishing the journal receipt.
        const dir = path.join(this.root, this.directory);
        for (let parent = dir; parent !== this.root; parent = path.dirname(parent)) await syncDir(parent);
        await syncDir(this.root);
      } catch (cause) {
        signal?.throwIfAborted();
        throw new Model3dProviderError("Could not persist the verified Voxa3D part", {
          category: "protocol", confirmedNotExecuted: false, retryable: true, cause,
        });
      }
    } else this.memory?.set(file, Uint8Array.from(bytes));
    return receipt;
  }

  /** Only after a durable final result. Never remove siblings or follow links. */
  async release() {
    if (!this.root) {
      for (const key of this.memory!.keys()) if (key.startsWith(this.directory + "/")) this.memory!.delete(key);
      return;
    }
    const dir = path.join(this.root, this.directory);
    await assertNoSymlinkPath(dir, { leaf: "directory" });
    const ops = createRestrictedWorkspaceOps(dir);
    for (const name of await readdir(dir)) {
      if (/^[a-f0-9]{64}\.glb$/.test(name)) await ops.deleteFile(name);
    }
    await rmdir(dir);
  }
}
