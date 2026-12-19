import { lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AssetAttributionSchema, MAX_PLUGIN_MANIFEST_BYTES, assertLocalNonNetworkRootAsync, assertNoSymlinkPath,
  createRestrictedWorkspaceOps, isOutsideRoot, loadPluginManifestFromDir, readDesignConstraintsFromSourceRev,
  readRegularFileBounded, useAssetFromLibrary, withApprovedToolOutput, type ToolOutputApproval,
} from "@pressmake/core";
import { MAX_MEDIA_FILE_BYTES, MAX_MODEL3D_FILE_BYTES, digestReviewedModule, projectMediaPolicy, type ReviewedModule } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { readModuleReview, type ProjectExtensionAccess } from "../project-extension-store.js";
import { runVerifiedAssetWriteOp } from "./asset-ops.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

const identity = { projectId: z.string().min(1), projectSessionId: z.string().uuid() };
const source = z.string().min(1).refine(s => path.isAbsolute(s));
const request = z.discriminatedUnion("action", [
  z.object({ ...identity, action: z.literal("approve"), file: source }).strict(),
  z.object({ ...identity, action: z.literal("import"), file: source }).strict(),
  z.object({ ...identity, action: z.literal("revoke") }).strict(),
  z.object({ ...identity, action: z.literal("confirm"), ticket: z.string().uuid() }).strict(),
  z.object({ ...identity, action: z.literal("cancel"), ticket: z.string().uuid() }).strict(),
]);
export type ProjectExtensionRequest = z.infer<typeof request>;
type Inspection = Exclude<ProjectExtensionRequest, { action: "confirm" | "cancel" }>;
const pending = new WeakMap<OpenProjectSession, { ticket: string; inspected: Inspection; hash: string }>();

const generatorId = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const outputRecord = z.object({
  version: z.literal(1), pluginId: generatorId, generatorId,
  outputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.enum(["local", "downloads"]),
  attribution: z.unknown(),
}).strict();

function moduleDetails(module: ReviewedModule) {
  return [`${module.name}@${module.version} (${module.capability})`, `来源声明 ${JSON.stringify(module.origin)}`,
    `许可 ${JSON.stringify(module.license)}`, `SHA-256 ${digestReviewedModule(module, sha256Hex)}`].join("\n");
}

async function readOutput(ctx: OpenProjectSession, access: ProjectExtensionAccess, file: string, signal: AbortSignal) {
  const sidecar = await readRegularFileBounded(file + ".voxa.json", MAX_PLUGIN_MANIFEST_BYTES, signal);
  const record = outputRecord.parse(JSON.parse(sidecar.toString("utf8")));
  const pluginDir = path.join(access.pluginRoot, record.pluginId);
  const plugin = await loadPluginManifestFromDir(pluginDir);
  const entry = plugin.resolvedEntries["assetGenerator:" + record.generatorId];
  const generator = plugin.manifest.contributes.assetGenerators?.find(g => g.id === record.generatorId);
  if (!entry || !generator || record.pluginId !== plugin.manifest.id) throw new Error("没有找到此输出对应的已安装工具");
  const entrySha256 = sha256Hex(await readRegularFileBounded(entry, MAX_PLUGIN_MANIFEST_BYTES, signal));
  const slotId = `tool-${record.outputSha256}`;
  const attribution = AssetAttributionSchema.parse(record.attribution);
  const projectId = ctx.project.projectId;
  const approval: ToolOutputApproval = {
    pluginId: record.pluginId, generatorId: record.generatorId, entrySha256, manifestSha256: plugin.manifestSha256,
    outputSha256: record.outputSha256, projectId, slotId, source: record.source, attribution, revoked: access.signal,
  };
  const sync = ctx.ledger.getProjectSyncState(projectId)!;
  const sourceRev = sync.previewRev === null ? sync.baselineSourceRev : ctx.ledger.getRevision(projectId, sync.previewRev)?.sourceRev;
  if (!sourceRev) throw new Error("工程缺少可校验的源快照");
  const design = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
  const mediaPolicy = projectMediaPolicy(design?.creatorRequest, ctx.ledger.getProject(projectId)?.mediaPolicy);
  const stage = { projectId, slotId, pluginDir, outputDir: path.dirname(file), outputPath: path.basename(file), approval, mediaPolicy };
  // Separate two licensors of identical bytes. A later import cannot replace
  // the earlier source or take its row in CREDITS.md.
  const importId = sha256Hex(JSON.stringify([plugin.manifestSha256, entrySha256, record.outputSha256, record.source, attribution]));
  const targetPath = `assets/tool-imports/${importId}${path.extname(file).toLowerCase()}`;
  const details = [`工具 ${record.pluginId}@${plugin.manifest.version} / ${record.generatorId}`,
    `来源声明 ${record.source} · ${JSON.stringify(attribution)}`, `SHA-256 ${record.outputSha256}`,
    `导入至 ${targetPath}`, "仅导入已生成文件并记录署名，不运行工具或授予插件权限。"].join("\n");
  return { stage, targetPath, details, sidecarHash: sha256Hex(sidecar), kind: generator.kind };
}

async function inspect(ctx: OpenProjectSession, access: ProjectExtensionAccess, req: Inspection, signal: AbortSignal,
  driveOptions?: { driveHelperPath: string }) {
  await access.checkCurrent();
  const pointers = ctx.ledger.getProject(ctx.project.projectId)!.pointers;
  const scope = { revision: pointers.previewRev ?? 0, cas: pointers.casVersion, grants: access.revision,
    name: ctx.project.name, workspace: ctx.canonicalWorkspaceDir };
  const bind = (item: unknown) => sha256Hex(JSON.stringify([scope, item]));
  if (req.action === "revoke") {
    if (!access.approved.length && !access.unavailable) throw new Error("本工程没有已批准的离线模块");
    return { action: req.action, hash: bind("revoke"), details: [
      "撤回本工程全部离线模块授权，终止在途构建并清除构建复用。已保存版本保持不变。",
      ...(access.unavailable ? ["已批准的缓存缺失或损坏。"] : access.approved.map(moduleDetails)),
    ].join("\n\n") };
  }
  access.signal.throwIfAborted();
  const selected = await assertLocalNonNetworkRootAsync(req.file, driveOptions);
  await assertNoSymlinkPath(selected, { leaf: "file" });
  const file = await realpath(selected);
  if ((await lstat(file)).nlink !== 1) throw new Error("请选择独立的普通文件");
  if (!isOutsideRoot(path.relative(ctx.canonicalWorkspaceDir, file)) || !isOutsideRoot(path.relative(access.storeRoot, file))) {
    throw new Error("请选择工程和授权缓存以外的独立文件");
  }
  if (req.action === "approve") {
    const review = await readModuleReview(file, signal);
    return { action: req.action, hash: bind(review.fileHash), review,
      details: ["只批准已审查的浏览器代码。项目锁定后，代码会在游戏中运行。",
        ...review.modules.map(item => moduleDetails(item.module))].join("\n\n") };
  }
  const output = await readOutput(ctx, access, file, signal);
  return { action: req.action, hash: bind(output), output, details: output.details, scope };
}

function assertCurrent(host: StudioHostOpsContext, ctx: OpenProjectSession, access: ProjectExtensionAccess) {
  host.assertNotClosing(ctx);
  if (ctx !== host.getActiveProject() || ctx.extensions !== access) throw new Error("工程或授权已变化");
}

async function changeModules(host: StudioHostOpsContext, ctx: OpenProjectSession, access: ProjectExtensionAccess,
  modules: Awaited<ReturnType<typeof readModuleReview>>["modules"] | null, operation: AbortController) {
  assertCurrent(host, ctx, access);
  const active = host.getActiveTurnCtx();
  if (modules && (active || [...host.pendingWrites].some(w => w.ctx === ctx && w.writesProject))) {
    throw new Error("请等待当前创作结束再批准新的模块");
  }
  if (!modules) {
    access.revoke();
    if (active && !active.state.sqlCommitted) active.abortController.abort();
    ctx.backgroundReview?.controller.abort();
    for (const write of host.pendingWrites) {
      if (write.ctx === ctx && write.writesProject && !(active?.state.sqlCommitted && write.abortController === active.abortController)) {
        write.abortController.abort();
      }
    }
  }
  try {
    const next = await access.change(modules, operation.signal);
    ctx.extensions = next;
    ctx.engine = next.engine;
    return { action: modules ? "approved" : "revoked", count: next.approved.length };
  } finally {
    if (access.signal.aborted) {
      host.pendingPlans.clear();
      if (active?.turnToken) host.discardInteractiveCandidate(active.turnToken);
      await Promise.all([host.compilationCache.dispose(), host.closeAllPlaySessions()]);
    }
  }
}

/** Worker channel only. The renderer never receives a ticket or supplies a path or decision. */
export async function manageProjectExtensionOp(host: StudioHostOpsContext, raw: ProjectExtensionRequest) {
  const req = request.parse(raw);
  const driveOptions = host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : undefined;
  const ctx = host.requireProject();
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const access = ctx.extensions;
  if (!access) throw new Error("此工程没有可用的离线扩展目录");
  return host.trackMaintenanceOp(ctx, async controller => {
    const signal = controller.signal;
    if (req.action !== "confirm" && req.action !== "cancel") {
      pending.delete(ctx);
      const review = await inspect(ctx, access, req, signal, driveOptions);
      if (review.action === "import") {
        // Selection permits inspection only. No staging or project edits until
        // the native confirmation is returned and bound to this exact file.
        const { kind, stage } = review.output;
        const bytes = await readRegularFileBounded(path.join(stage.outputDir, stage.outputPath),
          kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES, signal);
        if (sha256Hex(bytes) !== stage.approval.outputSha256) throw new Error("Tool output digest mismatch");
      }
      assertCurrent(host, ctx, access);
      const ticket = randomUUID();
      pending.set(ctx, { ticket, inspected: req, hash: review.hash });
      return { ticket, details: review.details, project: ctx.project.name, workspace: ctx.canonicalWorkspaceDir };
    }
    const old = pending.get(ctx);
    if (!old || old.ticket !== req.ticket) throw new Error("授权预览已失效");
    pending.delete(ctx);
    if (req.action === "cancel") return { action: "cancelled" };
    const reviewed = await inspect(ctx, access, old.inspected, signal, driveOptions);
    assertCurrent(host, ctx, access);
    signal.throwIfAborted();
    if (reviewed.hash !== old.hash) throw new Error("确认期间文件、授权或工程版本已变化，请重新选择");
    if (reviewed.action !== "import") {
      return changeModules(host, ctx, access, reviewed.action === "revoke" ? null : reviewed.review.modules, controller);
    }

    const { scope, output: { stage, targetPath } } = reviewed;
    const result = await runVerifiedAssetWriteOp(host, {
      projectId: req.projectId, projectSessionId: req.projectSessionId, expectedRevision: scope.revision,
      expectedCasVersion: scope.cas, turnToken: "tool-import-" + req.ticket,
    }, "导入工具输出 " + targetPath, async (workspace, turnSignal) => {
      const combined = AbortSignal.any([signal, turnSignal, access.signal]);
      const current = await inspect(ctx, access, old.inspected, combined, driveOptions);
      if (current.hash !== old.hash) throw new Error("工具输出或授权已变化");
      return withApprovedToolOutput({ ...stage, ...driveOptions, signal: combined }, async ({ libraryDir, asset, receipt }) => {
        assertCurrent(host, ctx, access);
        const ops = createRestrictedWorkspaceOps(workspace);
        const used = await useAssetFromLibrary({
          readBytes: ops.readBytes,
          writeBytes: (rel, data, options) => ops.writeBytes(rel, data, rel === targetPath
            ? { ...options, maxFileBytes: asset.bytes, expectedBaseHash: null, claimCreation: true } : options),
        }, {
          assetId: "lib0:" + asset.id, targetPath, libraryRoots: [libraryDir], writeCredits: true,
        }, combined);
        if (sha256Hex(await ops.readBytes(targetPath, { maxFileBytes: asset.bytes, signal: combined })) !== receipt.outputSha256) {
          throw new Error("工具输出写入后摘要不匹配");
        }
        const recordPath = "art-source/tool-imports/" + sha256Hex(JSON.stringify(receipt)) + ".json";
        await ops.writeBytes(recordPath, Buffer.from(JSON.stringify(receipt)), {
          maxFileBytes: MAX_PLUGIN_MANIFEST_BYTES, signal: combined, claimCreation: true, expectedBaseHash: null,
        });
        return { ...used, recordPath, hash: receipt.outputSha256 };
      });
    }, (item, artifact) => {
      assertCurrent(host, ctx, access);
      access.signal.throwIfAborted();
      if (!artifact.manifest.files.some(f => f.path === targetPath && f.sha256Hex === item.hash)) {
        throw new Error("构建缺少获准的工具输出");
      }
    });
    if (!result.committed) throw new Error(result.errorMessage ?? "导入未通过验证");
    return { action: "imported", ...result.assetResult, revision: result.revision?.revision };
  });
}
