import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlatformExportRequest } from "@pressmake/protocol";
import { IPC_CHANNELS, type PlatformPublishResult } from "../../shared/ipc-contract.js";
import { registerPlatformPublishIpc } from "./register.js";
import { detectTools, runTool } from "./tools.js";

const native = vi.hoisted(() => ({
  showOpenDialog: vi.fn(), showMessageBox: vi.fn(), openExternal: vi.fn(), showItemInFolder: vi.fn(),
}));
vi.mock("electron", () => ({ dialog: native, shell: native }));
vi.mock("./tools.js", async importOriginal => ({
  ...await importOriginal<typeof import("./tools.js")>(), detectTools: vi.fn(), runTool: vi.fn(),
}));

const hash = "a".repeat(64);
const base = { projectId: "p", projectSessionId: "s", target: "douyin-minigame", revision: 1, casVersion: 1, artifactDigestHex: hash };
const appId = "tt1234567890123456";
let root: string;
let workspace: string;
let session: string;
let invoke: (raw: unknown) => Promise<PlatformPublishResult>;
const request = (action: string, fields = {}) => invoke({ ...base, action, idempotencyKey: randomUUID(), ...fields });
const worker = vi.fn(async (_method: string, req: PlatformExportRequest) => {
  const { target, action } = req;
  const plan = { ...base, target, kind: "platform-v1", planId: hash, policyVersion: "1", adapterVersion: "1",
    filesHash: hash, configHash: hash, readiness: "exportable", canUpload: false, canHandoff: false,
    deviceVerified: false, issues: [], budgets: [] };
  if (req.action === "export") await mkdir(path.join(req.authorizedExportRoot, "release/project"), { recursive: true });
  return { kind: "platform-v1", ok: true, action, plan, ...(action === "export" ? {
    folderName: "release", bytes: 100, filesHash: hash, zipSha256Hex: hash, fileCount: 10,
  } : {}) };
});

function register() {
  registerPlatformPublishIpc({
    userDataDir: path.join(root, "settings"), mainWindow: { isDestroyed: () => false } as never,
    worker: { call: worker } as never,
    getProject: () => ({ workspaceDir: workspace, project: { skeletonId: "fixture" }, pointers: { casVersion: 1 }, revisions: [{ revision: 1, artifactDigestHex: hash }] }) as never,
    currentSessionFor(req) {
      if (req.projectSessionId !== session || req.projectId !== base.projectId) throw new Error("stale");
      return session;
    },
    handle(channel, fn) {
      expect(channel).toBe(IPC_CHANNELS.platformPublish);
      invoke = raw => fn({} as never, raw) as Promise<PlatformPublishResult>;
    },
  });
}
beforeEach(async () => {
  vi.clearAllMocks();
  root = await realpath(await mkdtemp(path.join(tmpdir(), "platform main ")));
  workspace = path.join(root, "workspace");
  await mkdir(workspace);
  session = base.projectSessionId;
  native.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [root] });
  native.showMessageBox.mockResolvedValue({ response: 1 });
  vi.mocked(detectTools).mockResolvedValue({ tmg: { file: "/test", args: [], version: "2.1.2" } });
  vi.mocked(runTool).mockImplementation(async (_, args) =>
    ({ code: 0, output: args.includes("--help") ? "upload -v -c" : '{"version_id": 123}' }));
  register();
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });
async function release() {
  expect((await request("saveConfig", { config: { appId } })).ok).toBe(true);
  const result = await request("export", { planId: hash });
  if (!result.ok || result.action !== "export") throw new Error(JSON.stringify(result));
  return { receiptId: result.receiptId };
}

it.each([
  ["export", { planId: hash, authorizedExportRoot: "/tmp" }], ["inspect", { path: "/tmp" }],
  ["portal", { page: "developer", url: "https://example.com" }], ["openTool", { receiptId: randomUUID(), argv: [] }],
  ["upload", { receiptId: randomUUID(), token: "private" }], ["saveConfig", { config: { token: "private" } }],
  ["saveConfig", { config: { appId: "wx0000000000000000" } }], ["saveConfig", { config: { appId: "../../dir" } }],
  ["saveConfig", { config: { devId: "123" } }], ["preview", { receiptId: randomUUID(), confirmed: true }],
] as const)("rejects unexpected input on %s", async (action, fields) => {
  expect(await request(action, fields)).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
  expect(worker).not.toHaveBeenCalled();
  expect(native.showOpenDialog).not.toHaveBeenCalled();
  expect(native.openExternal).not.toHaveBeenCalled();
  expect(runTool).not.toHaveBeenCalled();
});

it("inspects locally with no writes, tool launches, credentials or remote calls", async () => {
  expect(await request("inspect")).toMatchObject({ ok: true, config: {}, capabilities: { folder: true, portal: true } });
  expect(worker.mock.calls[0]).toEqual(["platformExport", { ...base, kind: "platform-v1", action: "inspect", config: {} }, 180_000]);
  expect(await readdir(root)).toEqual(["workspace"]);
  expect(runTool).not.toHaveBeenCalled();
  expect(native.openExternal).not.toHaveBeenCalled();
  expect(native.showMessageBox).not.toHaveBeenCalled();
});

it("persists only validated public settings scoped to project and platform across registrations", async () => {
  const config = { appId, orientation: "portrait" };
  await request("saveConfig", { config });
  register();
  expect(await request("inspect")).toMatchObject({ config });
  expect(await request("inspect", { target: "wechat-minigame" })).toMatchObject({ config: {} });
  const dir = path.join(root, "settings/platform-publish");
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  expect(JSON.parse(await readFile(path.join(dir, files[0]!), "utf8"))).toEqual(config);
  expect(await readdir(workspace)).toEqual([]);
});

it("consumes a native grant once and only reveals a receipt-bound project", async () => {
  const args = { planId: hash, idempotencyKey: randomUUID() };
  const result = await request("export", args);
  expect(result).not.toHaveProperty("folder");
  expect(JSON.stringify(result)).not.toContain(root);
  expect(await request("export", args)).toMatchObject({ code: "DUPLICATE" });
  expect(native.showOpenDialog).toHaveBeenCalledOnce();
  if (!result.ok || result.action !== "export") throw new Error("missing receipt");
  expect(await request("reveal", { receiptId: randomUUID() })).toMatchObject({ code: "STALE_TARGET" });
  await request("reveal", { receiptId: result.receiptId });
  expect(native.showItemInFolder).toHaveBeenCalledWith(path.join(root, "release/project"));
});

it("fences a project switch while the picker is open", async () => {
  native.showOpenDialog.mockImplementationOnce(async () => { session = "other"; return { filePaths: [root] }; });
  expect(await request("export", { planId: hash })).toMatchObject({ code: "STALE_TARGET" });
  expect(worker).not.toHaveBeenCalled();
});

it("cancels a pending choice without exporting or replaying", async () => {
  const idempotencyKey = randomUUID();
  native.showOpenDialog.mockImplementationOnce(async () => {
    await request("cancel", { idempotencyKey });
    return { filePaths: [root] };
  });
  expect(await request("export", { planId: hash, idempotencyKey })).toMatchObject({ code: "CANCELLED" });
  expect(worker).not.toHaveBeenCalled();
});

it("prevents writing inside the current project", async () => {
  native.showOpenDialog.mockResolvedValueOnce({ filePaths: [workspace] });
  expect(await request("export", { planId: hash })).toMatchObject({ code: "SECURITY_ERROR" });
  expect(worker).not.toHaveBeenCalled();
});

it("requires native consent before preview or upload, even with a valid receipt", async () => {
  const receipt = await release();
  native.showMessageBox.mockResolvedValue({ response: 0 });
  for (const action of ["preview", "upload"]) expect(await request(action, receipt)).toMatchObject({ code: "CANCELLED" });
  expect(runTool).not.toHaveBeenCalled();
  expect(worker).toHaveBeenCalledTimes(2);
});

it("uploads once from a freshly verified private export, then blocks both key and package replay", async () => {
  const receipt = await release();
  const args = { ...receipt, idempotencyKey: randomUUID() };
  expect(await request("upload", args)).toEqual({ ok: true, action: "upload", remoteId: "123" });
  expect(await request("upload", args)).toMatchObject({ code: "DUPLICATE" });
  expect(await request("upload", receipt)).toMatchObject({ code: "DUPLICATE" });
  const uploads = vi.mocked(runTool).mock.calls.filter(([, argv]) => !argv.includes("--help"));
  expect(uploads).toHaveLength(1);
  const privateRoot = uploads[0]![2];
  expect(privateRoot).not.toEqual(root);
  expect(uploads[0]![1].at(-1)).toEqual(path.join(privateRoot, "release/project"));
  await expect(readdir(privateRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("allows only fixed developer and download pages", async () => {
  await request("portal", { page: "developer" });
  expect(native.openExternal).toHaveBeenCalledWith("https://developer.open-douyin.com/console");
});
