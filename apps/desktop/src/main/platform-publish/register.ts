import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { assertNoSymlinkPathSync } from "@pressmake/core";
import { findStudioTemplate, PlatformExportResultSchema, type PlatformExportRequest, type PlatformExportResult } from "@pressmake/protocol";
import type { StudioProjectSnapshot } from "@pressmake/studio-host/main";
import {
  IPC_CHANNELS, PlatformPublishRequestSchema, type PlatformPublishRequest, type PlatformPublishResult,
  type PublishSettings,
} from "../../shared/ipc-contract.js";
import type { StudioWorkerBridge } from "../worker-bridge.js";
import { capabilities, handoff, transports, verifyFolder } from "./handoff.js";
import { PublishSettingsStore } from "./settings.js";
import { detectTools, inside, ToolError } from "./tools.js";

type Exported = Extract<PlatformExportResult, { action: "export" }>;
type Receipt = { folder: string; result: Exported; config: PublishSettings };
interface Options {
  handle(channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>): void;
  worker: Pick<StudioWorkerBridge, "call">;
  userDataDir: string;
  mainWindow: BrowserWindow;
  currentSessionFor(req: PlatformPublishRequest): string;
  getProject(): StudioProjectSnapshot | null;
}
const names = { "wechat-minigame": "WeChat", "douyin-minigame": "Douyin", "taptap-h5": "TapTap" };

function binding(req: PlatformPublishRequest | Exported["plan"]) {
  const { projectId, projectSessionId, target, revision, casVersion, artifactDigestHex } = req;
  return { projectId, projectSessionId, revision, casVersion, artifactDigestHex, target };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function registerPlatformPublishIpc(opts: Options) {
  const { mainWindow, worker } = opts;
  const settings = new PublishSettingsStore(opts.userDataDir);
  const receipts = new Map<string, Receipt>();
  const pending = new Map<string, { controller: AbortController; req: PlatformPublishRequest }>();
  const used = new Set<string>();

  async function execute(req: PlatformPublishRequest, signal: AbortSignal): Promise<PlatformPublishResult> {
    function current() {
      if (signal.aborted || mainWindow.isDestroyed()) throw new ToolError("CANCELLED");
      try { opts.currentSessionFor(req); } catch { throw new ToolError("STALE_TARGET"); }
      const project = opts.getProject();
      if (!project || project.pointers.casVersion !== req.casVersion ||
          project.revisions.find(r => r.revision === req.revision)?.artifactDigestHex !== req.artifactDigestHex) {
        throw new ToolError("STALE_TARGET");
      }
      return project.workspaceDir;
    }
    const workspace = current();
    const { action, target } = req;
    if (action === "cancel") return { ok: true, action };
    if (action === "portal") {
      const transport = transports[target];
      await shell.openExternal(req.page === "download" ? transport.download : transport.portal);
      return { ok: true, action };
    }

    const config = action === "saveConfig" ? req.config : await settings.load(req);
    const { devId, ...publicConfig } = config;
    const aspect = findStudioTemplate(opts.getProject()?.project.skeletonId)?.aspect;
    if (aspect && !publicConfig.orientation) publicConfig.orientation = aspect === "9:16" ? "portrait" : "landscape";
    const base = { ...binding(req), kind: "platform-v1" as const, config: publicConfig };
    async function dispatch(request: PlatformExportRequest) {
      current();
      const result = PlatformExportResultSchema.parse(await worker.call("platformExport", request, 180_000));
      current();
      if (result.ok && (!same(binding(req), binding(result.plan)) || result.action !== request.action ||
          (request.action === "export" && request.planId !== result.plan.planId))) throw new ToolError("STALE_TARGET");
      return result;
    }
    if (action === "inspect" || action === "saveConfig") {
      const result = await dispatch({ ...base, action: "inspect" });
      if (!result.ok) return result;
      if (action === "saveConfig") await settings.save(req, config, current);
      const tools = await detectTools(workspace).catch(() => ({}));
      current();
      return { ok: true, action, plan: result.plan, config, capabilities: capabilities(result.plan, tools, config) };
    }
    if (action === "export") {
      current();
      const choice = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory", "createDirectory"] });
      if (choice.canceled || choice.filePaths.length !== 1) throw new ToolError("CANCELLED");
      const root = choice.filePaths[0]!;
      assertNoSymlinkPathSync(root, { leaf: "directory" });
      // The grant lives for this call only. The host checks the root again under its lease.
      const authorizedExportRoot = await realpath(root);
      if (inside(await realpath(workspace), authorizedExportRoot) || /[\x00-\x1f]/.test(authorizedExportRoot)) {
        throw new ToolError("SECURITY_ERROR");
      }
      const result = await dispatch({ ...base, action, authorizedExportRoot, planId: req.planId });
      if (!result.ok) return result;
      if (result.action !== action || /^\.+$/.test(result.folderName)) throw new ToolError("VERIFICATION_FAILED");
      const receiptId = randomUUID();
      const tools = await detectTools(workspace).catch(() => ({}));
      current();
      if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!);
      receipts.set(receiptId, { folder: path.join(authorizedExportRoot, result.folderName), result, config });
      return { ok: true, action, plan: result.plan, fileCount: result.fileCount, bytes: result.bytes, receiptId,
        capabilities: capabilities(result.plan, tools, config) };
    }

    const saved = receipts.get(req.receiptId);
    if (!saved || !same(binding(req), binding(saved.result.plan)) || !same(saved.config, config)) throw new ToolError("STALE_TARGET");
    const { result, folder } = saved;
    const { plan } = result;
    current();
    if (action === "reveal" || action === "openTool") {
      const item = path.join(folder, target === "taptap-h5" ? "game.zip" : "project");
      assertNoSymlinkPathSync(item, { leaf: target === "taptap-h5" ? "file" : "directory" });
      if (action === "reveal") {
        shell.showItemInFolder(item);
        return { ok: true, action };
      }
    }
    const tools = await detectTools(workspace);
    current();
    if (action === "openTool" && req.pick && process.platform === "darwin" && target !== "taptap-h5") {
      const choice = await dialog.showOpenDialog(mainWindow, { properties: ["openFile"], filters: [{ name: "DevTools", extensions: ["app"] }] });
      if (choice.canceled || choice.filePaths.length !== 1) throw new ToolError("CANCELLED");
      const app = await realpath(choice.filePaths[0]!);
      if (!app.endsWith(".app") || inside(await realpath(workspace), app)) throw new ToolError("NO_TOOL");
      if (target === "wechat-minigame") {
        const file = path.join(app, "Contents/MacOS/cli");
        assertNoSymlinkPathSync(file, { leaf: "file" });
        tools.wechat = { file, args: [], signature: "wechat", version: "signed" };
      } else {
        tools.douyin = { file: "/usr/bin/open", args: ["-a", app], signature: "douyin", version: "signed" };
      }
    }
    if (!capabilities(plan, tools, config)[action]) throw new ToolError("NO_TOOL");
    const remote = action !== "openTool";
    if (!remote && target === "wechat-minigame") await verifyFolder(folder, result, signal);
    const confirm = async (dryRun: boolean) => {
      current();
      const verb = dryRun ? "Check package" : action === "upload" ? "Upload" : "Preview";
      const answer = await dialog.showMessageBox(mainWindow, {
        type: "question", buttons: ["Cancel", verb], defaultId: 0, cancelId: 0, noLink: true,
        message: verb + " with " + names[target] + "?",
        detail: "Revision " + req.revision + " · App ID " + config.appId + (devId ? " · Developer " + devId : "") +
          "\nSHA-256 " + result.zipSha256Hex + "\n" +
          (dryRun ? "Check your account and package type online, then run a dry run." :
            "This sends your game to the platform using the account in its developer tool."),
      });
      if (answer.response !== 1) throw new ToolError("CANCELLED");
      current();
    };
    if (remote) await confirm(target === "taptap-h5");
    const cwd = await mkdtemp(path.join(await realpath(os.tmpdir()), "voxa-publish-"));
    try {
      let prepared = folder;
      if (remote) {
        // Never upload the mutable folder opened in an IDE. Re-run the host's seal and distribution gates.
        const fresh = await dispatch({ ...base, action: "export", planId: plan.planId, authorizedExportRoot: cwd });
        if (!fresh.ok) return fresh;
        if (fresh.action !== "export" || fresh.filesHash !== result.filesHash || fresh.zipSha256Hex !== result.zipSha256Hex ||
            fresh.folderName !== result.folderName || !capabilities(fresh.plan, tools, config)[action]) throw new ToolError("VERIFICATION_FAILED");
        prepared = path.join(cwd, fresh.folderName);
      }
      const remoteId = await handoff({
        action, tools, plan, config, folder: prepared, cwd, signal, current,
        async commit() {
          if (target === "taptap-h5") await confirm(false);
          if (!same(config, await settings.load(req))) throw new ToolError("STALE_TARGET");
          current();
          if (!await settings.claim(req.idempotencyKey)) throw new ToolError("DUPLICATE");
          if (action === "upload" && !await settings.claim(JSON.stringify([target, devId, config.appId, result.zipSha256Hex]))) {
            throw new ToolError("DUPLICATE");
          }
          current();
        },
        async showPreview(file) {
          await dialog.showMessageBox(mainWindow, { icon: file, message: "Scan with " + names[target], buttons: ["Done"] });
        },
      });
      return { ok: true, action, ...(remoteId ? { remoteId } : {}) };
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  }

  opts.handle(IPC_CHANNELS.platformPublish, async (_event, raw, ...extra): Promise<PlatformPublishResult> => {
    const parsed = PlatformPublishRequestSchema.safeParse(raw);
    if (!parsed.success || extra.length) return { ok: false, code: "INVALID_REQUEST" };
    const req = parsed.data;
    const key = req.idempotencyKey;
    if (req.action === "cancel") {
      try { opts.currentSessionFor(req); } catch { return { ok: false, code: "STALE_TARGET" }; }
      const active = pending.get(key);
      if (active && same(binding(req), binding(active.req))) active.controller.abort();
      return { ok: true, action: "cancel" };
    }
    if (pending.has(key) || used.has(key)) return { ok: false, code: "DUPLICATE" };
    if (req.action !== "inspect") used.add(key);
    const controller = new AbortController();
    // A window can close or change projects while a tool has the foreground.
    const watch = ["openTool", "preview", "upload"].includes(req.action) ? setInterval(() => {
      try {
        opts.currentSessionFor(req);
        if (mainWindow.isDestroyed() || opts.getProject()?.pointers.casVersion !== req.casVersion) controller.abort();
      } catch { controller.abort(); }
    }, 250) : undefined;
    pending.set(key, { controller, req });
    try {
      return await execute(req, controller.signal);
    } catch (error) {
      return { ok: false, code: error instanceof ToolError ? error.code : "TOOL_FAILED" };
    } finally {
      if (watch) clearInterval(watch);
      pending.delete(key);
    }
  });
}
