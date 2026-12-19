import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  assertLocalNonNetworkRootAsync, assertNoSymlinkPath, createRestrictedWorkspaceOps,
  isOutsideRoot, loadProjectDependencyOptions, readRegularFileBounded,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  ReviewedDependencyCatalog, ReviewedModuleSchema, digestReviewedModule,
  type EngineAdapter, type ProjectMeta, type ReviewedModule,
} from "@pressmake/protocol";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const grantsSchema = z.object({
  version: z.literal(1),
  identity: hex,
  digests: z.array(hex),
}).strict();
const maxBytes = 32 * 1024 * 1024;
type Options = Awaited<ReturnType<typeof loadProjectDependencyOptions>>;
type Factory = (options: Options) => EngineAdapter;

export async function readModuleReview(file: string, signal: AbortSignal) {
  const raw = await readRegularFileBounded(file, maxBytes, signal);
  const { modules } = z.object({
    version: z.literal(1),
    modules: z.array(z.object({ digest: hex, module: ReviewedModuleSchema }).strict()).min(1),
  }).strict().parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  const names = new Set<string>();
  for (const item of modules) {
    if (digestReviewedModule(item.module, sha256Hex) !== item.digest) throw new Error("离线模块内容或来源与摘要不符");
    if (names.has(item.module.name)) throw new Error("同一次审批中不能包含同名模块的不同版本");
    names.add(item.module.name);
  }
  return { fileHash: sha256Hex(raw), modules };
}

async function projectIdentity(workspace: string, project: ProjectMeta) {
  await assertNoSymlinkPath(workspace, { leaf: "directory" });
  const st = await lstat(workspace, { bigint: true });
  return sha256Hex(JSON.stringify([workspace, String(st.dev), String(st.ino), project.projectId, project.engineId, project.createdAt]));
}

export interface ProjectExtensionAccess {
  readonly pluginRoot: string;
  readonly storeRoot: string;
  readonly engine: EngineAdapter;
  readonly revision: string | null;
  readonly approved: readonly ReviewedModule[];
  readonly unavailable: boolean;
  readonly signal: AbortSignal;
  checkCurrent(): Promise<void>;
  change(modules: Awaited<ReturnType<typeof readModuleReview>>["modules"] | null, signal: AbortSignal): Promise<ProjectExtensionAccess>;
  revoke(): void;
}

/** The grant index and blobs live in the host profile. An authored project can
 * request imports but cannot supply a cache path, permissions or grant index. */
export async function openProjectExtensions(
  storeDir: string, workspace: string, project: ProjectMeta, create: Factory, driveHelperPath?: string,
): Promise<ProjectExtensionAccess> {
  // A bundled worker has no core/dist/bin. Only the host knows the installed helper path.
  const driveOptions = driveHelperPath ? { driveHelperPath } : undefined;
  const requested = await assertLocalNonNetworkRootAsync(storeDir, driveOptions);
  await assertNoSymlinkPath(path.dirname(requested), { leaf: "directory" });
  const storeRoot = path.join(await realpath(path.dirname(requested)), path.basename(requested));
  const pluginRoot = path.join(path.dirname(storeRoot), "plugins");
  if (!isOutsideRoot(path.relative(workspace, storeRoot)) || !isOutsideRoot(path.relative(storeRoot, workspace)) ||
      !isOutsideRoot(path.relative(workspace, pluginRoot)) || !isOutsideRoot(path.relative(pluginRoot, workspace))) {
    throw new Error("扩展目录与工程目录必须隔离");
  }
  await assertNoSymlinkPath(storeRoot, { leaf: "directory", allowMissing: true });
  const identity = await projectIdentity(workspace, project);
  const filename = identity + ".json";
  const cacheDir = path.join(storeRoot, "modules");
  const projectId = project.projectId;
  const checkOwner = async () => {
    await assertNoSymlinkPath(storeRoot, { leaf: "directory" });
    const owned = await lstat(storeRoot);
    if (process.getuid && (owned.uid !== process.getuid() || (owned.mode & 0o022))) throw new Error("扩展目录可被其他用户改写");
  };
  const readIndex = async () => {
    try {
      await checkOwner();
      const raw = await readRegularFileBounded(path.join(storeRoot, filename), 1024 * 1024);
      const index = grantsSchema.parse(JSON.parse(raw.toString("utf8")));
      if (index.identity !== identity) throw new Error("离线授权记录与工程不符");
      return { revision: sha256Hex(raw), digests: index.digests };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { revision: null, digests: [] };
    }
  };

  async function load(index: Awaited<ReturnType<typeof readIndex>>, signal?: AbortSignal): Promise<ProjectExtensionAccess> {
    const controller = new AbortController();
    const revoked = controller.signal;
    let approved: readonly ReviewedModule[] = [];
    let unavailable = false;
    try {
      const options = await loadProjectDependencyOptions({
        cacheDir, projectId, approval: { projectId, digests: index.digests, revoked }, ...driveOptions, ...(signal ? { signal } : {}),
      });
      approved = options.approvedDependencies;
    } catch (error) {
      if (signal) throw error;
      // A damaged cache must never authorize a different source. Allow the
      // project to reopen without those modules so the user can revoke.
      unavailable = true;
    }
    const checkCurrent = async () => {
      if (await projectIdentity(workspace, project) !== identity || (await readIndex()).revision !== index.revision) {
        controller.abort();
        throw new Error("工程或授权已变化，请重新打开工程");
      }
    };
    return {
      storeRoot, pluginRoot, approved, unavailable, checkCurrent, revision: index.revision,
      engine: create({ approvedDependencies: approved, dependencyRevocation: revoked }),
      signal: revoked,
      revoke: () => controller.abort(),
      async change(modules, operation) {
        operation.throwIfAborted();
        await checkCurrent();
        if (modules && (revoked.aborted || unavailable)) throw new Error("请先撤回失效的离线模块授权");
        const byName = new Map(approved.map(item => [item.name, item]));
        if (!modules) byName.clear();
        for (const { module } of modules ?? []) {
          if (byName.has(module.name) && digestReviewedModule(byName.get(module.name)!, sha256Hex) !== digestReviewedModule(module, sha256Hex)) {
            throw new Error("请先撤回旧版本，再批准新的来源或版本");
          }
          byName.set(module.name, module);
        }
        const pins = Object.fromEntries([...byName].map(([name, item]) => [name, digestReviewedModule(item, sha256Hex)]));
        new ReviewedDependencyCatalog([...byName.values()], sha256Hex).resolve({ dependencies: pins, dependencyRequests: {} });
        await assertNoSymlinkPath(storeRoot, { leaf: "directory", allowMissing: true });
        await mkdir(storeRoot, { recursive: true, mode: 0o700 });
        await checkOwner();
        const ops = createRestrictedWorkspaceOps(await realpath(storeRoot));
        for (const { module, digest } of modules ?? []) {
          await ops.writeBytes("modules/" + digest + ".json", Buffer.from(JSON.stringify(module)), {
            maxFileBytes: maxBytes, signal: operation, expectedBaseHash: null, claimCreation: true,
          });
        }
        const digests = Object.values(pins).sort();
        const payload = Buffer.from(JSON.stringify({ version: 1, identity, digests }));
        const next = await load({ revision: sha256Hex(payload), digests }, operation);
        await checkCurrent();
        operation.throwIfAborted();
        await ops.writeBytes(filename, payload, { expectedBaseHash: index.revision, signal: operation, maxFileBytes: 1024 * 1024 });
        controller.abort();
        return next;
      },
    };
  }
  return load(await readIndex());
}
