import { mkdir, readdir, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { cleanVoxaRuntimeMetadata, DEFAULT_VOXA_MCP_URL, type Model3dProviderConfig, type VoxaStaticMaster } from "@pressmake/agent";
import { CLOUD_LIMITS, CLOUD_REMIX_LIMITS } from "@pressmake/cloud-contract";
import {
  assertNoSymlinkPath, assessGlbRuntimeIntakeAsync, createRestrictedWorkspaceOps,
  optimizeGlbZeroBlender, resolveActorPipelineBudget, syncDir, withExclusiveWorkspaceLock,
} from "@pressmake/core";
import {
  GLB_RUNTIME_PROFILES, MAX_MODEL3D_FILE_BYTES, MODEL3D_TARGET_TEXTURE_SIZE,
  type MediaJobRecord, type Model3dAssetTier,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.object({
  accountScope: digest,
  projectId: z.string().min(1).max(128).regex(/^[^?#]+$/),
  jobId: z.string().regex(/^[\w-]{1,128}$/),
});
const saved = binding.extend({
  status: z.literal("saved"),
  sourceKind: z.literal("voxa3d-original-static"),
  voxaModelId: z.string().regex(/^[\w-]{1,128}$/),
  masterSha256: digest,
  byteLength: z.number().int().positive().max(MAX_MODEL3D_FILE_BYTES),
  derivationParams: z.object({
    profile: z.enum(GLB_RUNTIME_PROFILES),
    targetPolycount: z.number().int().positive().max(300_000),
    maxTextureDimension: z.literal(MODEL3D_TARGET_TEXTURE_SIZE),
    maxGameTriangles: z.number().int().min(100).max(300_000).optional(),
  }).strict(),
}).strict();
const record = z.union([saved, binding.extend({
  status: z.enum(["pending", "unverified", "save-failed", "quota"]),
}).strict()]);
type Binding = z.infer<typeof binding>;
type Entry = z.infer<typeof record>;
type Failure = Exclude<Entry["status"], "pending" | "saved">;
type Job = Pick<MediaJobRecord, "jobId" | "projectId" | "createdAt" | "status">;
type Ops = ReturnType<typeof createRestrictedWorkspaceOps>;

export type MasterAction =
  | { action: "list" }
  | { action: "delete"; id: string }
  | { action: "derive"; id: string; tier: Model3dAssetTier };

export type MasterResult =
  | { status: "listed"; entries: { id: string; createdAt: string; status: "saved" | Failure }[] }
  | { status: "candidate"; bytes: Buffer }
  | { status: "deleted" | "unavailable" | "corrupt" | "over-budget" | "failed" };

// Provider IDs alone are shared across accounts. Bind at submission, before any
// remote work, and require the original local credential even for an offline read.
export function masterAccountScope(config: Model3dProviderConfig, desktopAccount: string | null = null): string | undefined {
  const endpoint = (config.baseUrl ?? DEFAULT_VOXA_MCP_URL).replace(/\/+$/, "");
  if (config.protocol !== "voxa-3d-mcp" || !config.apiKey || config.providerId !== "voxa3d" ||
      endpoint !== DEFAULT_VOXA_MCP_URL) return;
  return sha256Hex(JSON.stringify(["voxa-private-v1", desktopAccount, config.providerId, endpoint, config.apiKey]));
}

function keyOf({ accountScope, projectId, jobId }: Binding) {
  return sha256Hex(JSON.stringify([accountScope, projectId, jobId]));
}

export class VoxaMasterStore {
  // If even a failure receipt cannot be written, retain a scoped session warning.
  private readonly warnings = new Map<string, Failure>();

  constructor(private readonly root: string, private readonly quotaBytes = 2 * 1024 ** 3) {}

  private async locked<T>(work: (ops: Ops) => Promise<T>) {
    await assertNoSymlinkPath(this.root, { leaf: "directory", allowMissing: true });
    if (await mkdir(this.root, { recursive: true, mode: 0o700 })) await syncDir(path.dirname(this.root));
    await assertNoSymlinkPath(this.root, { leaf: "directory" });
    return withExclusiveWorkspaceLock(this.root, this.root, () => work(createRestrictedWorkspaceOps(this.root)));
  }

  private async read(ops: Ops, id: string): Promise<Entry | undefined> {
    if (!digest.safeParse(id).success) return;
    const data = await ops.readBytes(id + ".json", { maxFileBytes: 4096 }).catch(err => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!data) return;
    const entry = record.parse(JSON.parse(data.toString("utf8")));
    if (keyOf(entry) !== id) throw new Error("Invalid binding");
    return entry;
  }

  private async write(ops: Ops, entry: Entry) {
    // Restricted writes use an exclusive temp file, fsync and atomic rename.
    await ops.writeBytes(keyOf(entry) + ".json", Buffer.from(JSON.stringify(record.parse(entry))));
    await syncDir(this.root);
  }

  async bind(scope: Binding) {
    await this.locked(async ops => {
      if (!await this.read(ops, keyOf(scope))) await this.write(ops, { ...scope, status: "pending" });
    });
  }

  async isBound(scope: Binding) {
    return this.locked(async ops => Boolean(await this.read(ops, keyOf(scope))));
  }

  async failure(scope: Binding, reason: Failure) {
    const id = keyOf(scope);
    if (this.warnings.get(id) === "quota") return;
    this.warnings.set(id, reason);
    await this.locked(async ops => {
      const prior = await this.read(ops, id);
      if (prior && prior.status !== "saved") await this.write(ops, { ...scope, status: reason });
    }).catch(() => {});
  }

  async save(scope: Binding, master: VoxaStaticMaster) {
    const { bytes, ...metadata } = master;
    const entry = saved.parse({ ...metadata, accountScope: scope.accountScope, status: "saved" });
    const id = keyOf(scope);
    if (keyOf(entry) !== id || entry.byteLength !== bytes.byteLength || entry.masterSha256 !== sha256Hex(bytes)) {
      throw new Error("Unverified original");
    }
    await this.locked(async ops => {
      const prior = await this.read(ops, id);
      if (!prior) throw new Error("No submission binding");
      if (prior.status === "saved") {
        if (prior.masterSha256 !== entry.masterSha256 || prior.voxaModelId !== entry.voxaModelId) {
          throw new Error("Conflicting original");
        }
        await this.verifiedBytes(ops, prior);
        return;
      }
      let used = 0;
      for (const name of await readdir(this.root)) {
        if (/^[a-f0-9]{64}\.glb$/.test(name)) used += (await ops.statFile(name)).bytes;
      }
      const disk = await statfs(this.root);
      // Reserve enough space for the normal runtime write even if retention succeeds.
      if (used + bytes.byteLength > this.quotaBytes || disk.bavail * disk.bsize < bytes.byteLength + MAX_MODEL3D_FILE_BYTES) {
        this.warnings.set(id, "quota");
        await this.write(ops, { ...scope, status: "quota" });
        throw new Error("Storage limit");
      }
      await ops.writeBytes(id + ".glb", bytes, { maxFileBytes: MAX_MODEL3D_FILE_BYTES });
      try {
        await syncDir(this.root);
        await this.verifiedBytes(ops, entry);
        await this.write(ops, entry);
        this.warnings.delete(id);
      } catch (err) {
        await rm(path.join(this.root, id + ".glb"), { force: true });
        throw err;
      }
    });
  }

  private async verifiedBytes(ops: Ops, entry: z.infer<typeof saved>) {
    const bytes = await ops.readBytes(keyOf(entry) + ".glb", { maxFileBytes: entry.byteLength });
    if (bytes.byteLength !== entry.byteLength || sha256Hex(bytes) !== entry.masterSha256) {
      throw new Error("Original failed verification");
    }
    return bytes;
  }

  private async remove(id: string) {
    for (const suffix of [".glb", ".json"]) await rm(path.join(this.root, id + suffix), { force: true });
    this.warnings.delete(id);
    await syncDir(this.root);
  }

  // The lock excludes concurrent saves. Only remove our own staging files,
  // uncommitted blobs, and records with no corresponding journal operation.
  async cleanup(lookup: (jobId: string) => Job | null) {
    await this.locked(async ops => {
      const names = new Set(await readdir(this.root));
      const ids = new Set<string>();
      for (const name of names) {
        if (/^\.pm-tmp-[a-f0-9-]{36}$/.test(name)) await rm(path.join(this.root, name), { force: true });
        if (/^[a-f0-9]{64}\.(json|glb)$/.test(name)) ids.add(name.slice(0, 64));
      }
      for (const id of ids) {
        const entry = await this.read(ops, id).catch(() => null);
        if (entry === null) continue;
        if (entry && !lookup(entry.jobId)) await this.remove(id);
        else if (names.has(id + ".glb") && entry?.status !== "saved") await rm(path.join(this.root, id + ".glb"), { force: true });
      }
      await syncDir(this.root);
    });
  }

  async run(accountScope: string, jobs: Job[], action: MasterAction): Promise<MasterResult> {
    const authorized = new Map(jobs.filter(j => j.status === "completed").map(job => [
      keyOf({ accountScope, projectId: job.projectId, jobId: job.jobId }), job,
    ]));
    if (action.action === "list") {
      const entries: Extract<MasterResult, { status: "listed" }>["entries"] = [];
      await this.locked(async ops => {
        const names = new Set(await readdir(this.root));
        for (const [id, job] of authorized) {
          const warning = this.warnings.get(id);
          if (!warning && !names.has(id + ".json")) continue;
          const entry = await this.read(ops, id).catch(() => undefined);
          const status = entry?.status === "saved" && names.has(id + ".glb") ? "saved"
            : warning ?? (entry && entry.status !== "pending" && entry.status !== "saved" ? entry.status : "save-failed");
          entries.push({ id, createdAt: job.createdAt, status });
        }
      });
      return { status: "listed", entries };
    }
    const { id } = action;
    if (!authorized.has(id)) return { status: "unavailable" };
    if (action.action === "delete") {
      return this.locked(async () => {
        // The authorized key permits deletion even if the receipt is damaged.
        if (!this.warnings.has(id) && !(await readdir(this.root)).includes(id + ".json")) {
          return { status: "unavailable" } as const;
        }
        await this.remove(id);
        return { status: "deleted" } as const;
      });
    }
    try {
      const source = await this.locked(async ops => {
        const entry = await this.read(ops, id);
        if (entry?.status !== "saved") return;
        return { entry, bytes: await this.verifiedBytes(ops, entry) };
      });
      if (!source) return { status: "unavailable" };
      return await derive(source.bytes, source.entry, action.tier).catch(() => ({ status: "failed" as const }));
    } catch {
      return { status: "corrupt" };
    }
  }
}

async function derive(bytes: Buffer, entry: z.infer<typeof saved>, tier: Model3dAssetTier): Promise<MasterResult> {
  const { profile, maxGameTriangles } = entry.derivationParams;
  const budget = resolveActorPipelineBudget({ assetTier: tier, profile });
  const targetPolycount = Math.min(budget.maxTriangles, maxGameTriangles ?? Infinity);
  const maxBytes = Math.min(budget.maxBytes, CLOUD_LIMITS.maxSingleFileBytes, CLOUD_REMIX_LIMITS.maxSingleFileBytes);
  const result = await optimizeGlbZeroBlender(bytes, {
    targetPolycount, maxTextureDimension: budget.maxTextureDimension, forceSimplify: true,
    draco: budget.draco, textureEncoding: budget.textureEncoding, preserveDeformationGeometry: true,
  });
  const candidate = cleanVoxaRuntimeMetadata(result.bytes, [entry.voxaModelId, entry.jobId, entry.accountScope, entry.masterSha256]);
  if (sha256Hex(candidate) === entry.masterSha256 || candidate.length > maxBytes) return { status: "over-budget" };
  const intake = await assessGlbRuntimeIntakeAsync(candidate, { profile, assetTier: tier, maxBytes, maxTriangles: targetPolycount });
  if (intake.status !== "eligible-for-scene-review") return { status: "over-budget" };
  return { status: "candidate", bytes: candidate };
}
