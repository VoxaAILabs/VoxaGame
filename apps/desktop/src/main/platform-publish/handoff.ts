import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkPathSync } from "@pressmake/core";
import { canonicalJson, type PlatformPlan, type PublishTarget } from "@pressmake/protocol";
import type { PublishCapabilities, PublishSettings } from "../../shared/ipc-contract.js";
import { douyin } from "./douyin.js";
import { taptap } from "./taptap.js";
import { wechat } from "./wechat.js";
import { runTool, ToolError, verifyApp, type Inventory, type Tool } from "./tools.js";

type Action = "openTool" | "preview" | "upload";
export interface Context {
  action: Action;
  config: PublishSettings;
  cwd: string;
  project: string;
  zip: string;
  qr: string;
  version: string;
  notes: string;
  run(args: string[]): Promise<string>;
}

export interface PublishTransport {
  portal: string;
  download: string;
  detect(tools: Inventory, action: Action): Tool | undefined;
  capabilities(tools: Inventory): Omit<PublishCapabilities, "folder" | "portal">;
  prepare(ctx: Context): Promise<void>;
  open?(ctx: Context): Promise<string>;
  preview?(ctx: Context): Promise<string>;
  upload(ctx: Context): Promise<string>;
  status?(ctx: Context, remoteId: string): Promise<boolean>;
}

export const transports: Record<PublishTarget, PublishTransport> = {
  "wechat-minigame": wechat, "douyin-minigame": douyin, "taptap-h5": taptap,
};

export function capabilities(plan: PlatformPlan, tools: Inventory, config: PublishSettings): PublishCapabilities {
  const caps = transports[plan.target].capabilities(tools);
  const eligible = plan.readiness === "exportable" && !!config.appId && (plan.target !== "taptap-h5" || !!config.devId);
  return {
    ...caps, folder: true, portal: true,
    preview: caps.preview && eligible && !plan.issues.some(issue => issue.blocks.includes("preview")),
    upload: caps.upload && eligible && !plan.issues.some(issue => issue.blocks.includes("upload")),
  };
}

// DevTools opens the creator's folder. Check it against the Worker receipt before passing it to an IDE.
export async function verifyFolder(folder: string, receipt: { filesHash: string; bytes: number; fileCount: number }, signal: AbortSignal) {
  const entries: { path: string; bytes: number; sha256: string }[] = [];
  let remaining = receipt.bytes;
  async function visit(dir: string, prefix: string) {
    assertNoSymlinkPathSync(dir, { leaf: "directory" });
    const names = await readdir(dir);
    if (!names.length || names.length > receipt.fileCount) throw new ToolError("SECURITY_ERROR");
    for (const name of names) {
      signal.throwIfAborted();
      const file = path.join(dir, name);
      const stat = await lstat(file);
      const relative = prefix + name.normalize("NFC");
      if (stat.isDirectory() && relative.length <= 1024) {
        await visit(file, relative + "/");
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining || entries.length >= receipt.fileCount) {
        throw new ToolError("SECURITY_ERROR");
      }
      assertNoSymlinkPathSync(file, { leaf: "file" });
      const contents = await readFile(file, { signal });
      remaining -= contents.length;
      entries.push({ path: relative, bytes: contents.length, sha256: createHash("sha256").update(contents).digest("hex") });
    }
  }
  await visit(folder, "");
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (remaining || entries.length !== receipt.fileCount ||
      createHash("sha256").update(canonicalJson(entries)).digest("hex") !== receipt.filesHash) {
    throw new ToolError("VERIFICATION_FAILED");
  }
}

interface Handoff {
  action: Action;
  tools: Inventory;
  plan: PlatformPlan;
  config: PublishSettings;
  folder: string;
  cwd: string;
  signal: AbortSignal;
  current(): void;
  commit(): Promise<void>;
  showPreview(file: string): Promise<void>;
}

export async function handoff(opts: Handoff) {
  const { plan, action, tools, cwd, signal, config } = opts;
  const transport = transports[plan.target];
  const tool = transport.detect(tools, action);
  if (!tool || !capabilities(plan, tools, config)[action]) throw new ToolError("NO_TOOL");
  await verifyApp(tool, cwd, signal);
  const ctx: Context = {
    action, config, cwd, project: path.join(opts.folder, "project"), zip: path.join(opts.folder, "game.zip"),
    qr: path.join(cwd, "preview.png"), version: "1.0." + plan.revision, notes: "Revision " + plan.revision,
    async run(args) {
      opts.current();
      const { code, output } = await runTool(tool, args, cwd, signal);
      opts.current();
      if (/ECONNREFUSED|service port.*(?:closed|disabled)|port.*not enabled/i.test(output)) throw new ToolError("PORT_CLOSED");
      if (/not logged in|unauthenticated|login required|auth.*expired/i.test(output)) throw new ToolError("SIGN_IN");
      if (/ENETUNREACH|ENOTFOUND|ECONNRESET/i.test(output)) throw new ToolError("NETWORK");
      if (code !== 0 || /"(?:ok|success)"\s*:\s*false/i.test(output)) throw new ToolError("TOOL_FAILED");
      return output;
    },
  };
  await transport.prepare(ctx);
  if (action === "openTool") {
    if (!transport.open) throw new ToolError("NO_TOOL");
    await transport.open(ctx);
    return;
  }
  await opts.commit();
  if (action === "preview") {
    if (!transport.preview) throw new ToolError("NO_TOOL");
    await transport.preview(ctx);
    const info = await lstat(ctx.qr);
    if (!info.isFile() || info.nlink !== 1 || info.size > 2 ** 20 ||
        (await readFile(ctx.qr)).subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new ToolError("UNCONFIRMED");
    opts.current();
    await opts.showPreview(ctx.qr);
    return;
  }
  let output = await transport.upload(ctx);
  if (plan.target === "wechat-minigame") {
    const file = path.join(cwd, "receipt.json");
    const info = await lstat(file).catch(() => null);
    if (info?.isFile() && info.size < 16384) output = await readFile(file, "utf8");
  }
  // A zero exit code alone is not a platform receipt. Never return arbitrary tool output.
  const remoteId = /"(?:version_id|versionId|upload_id|uploadId)"\s*:\s*"?(\d{1,32})(?="|,|\s|})/.exec(output)?.[1];
  if (!remoteId || (transport.status && !await transport.status(ctx, remoteId))) throw new ToolError("UNCONFIRMED");
  return remoteId;
}
