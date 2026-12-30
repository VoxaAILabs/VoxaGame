import { expect, it, vi } from "vitest";
import type { PlatformPlan } from "@pressmake/protocol";
import type { CloudPublishTargetInfo } from "../cloud-publish/cloud-publish-panel.js";
import type { PlatformPublishRequest, PlatformPublishResult, PublishSettings } from "../types.js";
import { PublishState } from "./state.js";

const digest = "a".repeat(64);
function fixture(config: PublishSettings = {}) {
  const target: CloudPublishTargetInfo = { projectId: "a", projectSessionId: "s", revision: 1, casVersion: 4,
    artifactDigestHex: digest, projectName: "game", engineId: "phaser-2d", abSide: "A" };
  let source: CloudPublishTargetInfo | null = target;
  const capabilities = { folder: true, portal: true, preview: true, upload: true, openTool: true, tool: "available" } as const;
  const plan: PlatformPlan = { projectId: "a", projectSessionId: "s", revision: 1, casVersion: 4, artifactDigestHex: digest,
    kind: "platform-v1", planId: digest, readiness: "exportable", deviceVerified: false, canHandoff: false, canUpload: false,
    issues: [], budgets: [], filesHash: digest, policyVersion: "1", adapterVersion: "1", configHash: digest, target: "taptap-h5" };
  const checked = { ok: true, action: "inspect", capabilities, config, plan } as const;
  const saved = { ok: true, action: "export", capabilities, receiptId: "receipt", bytes: 12, fileCount: 1, plan } as const;
  const send = vi.fn(async (req: PlatformPublishRequest): Promise<PlatformPublishResult> => {
    const current = { ...plan, target: req.target, projectId: req.projectId, projectSessionId: req.projectSessionId };
    if (req.action === "inspect") return { ...checked, plan: current };
    if (req.action === "saveConfig") return { ...checked, action: req.action, plan: current, config: req.config };
    if (req.action === "export") return { ...saved, plan: current };
    return { ok: true, action: req.action };
  });
  const state = new PublishState(() => source, send, vi.fn());
  return { state, send, saved, checked, change(patch: Partial<CloudPublishTargetInfo> | null) {
    source = patch ? { ...target, ...patch } : null;
  } };
}

it.each(["douyin-minigame", "wechat-minigame"] as const)("guards every %s receipt action until a clean save", async target => {
  const config = { appId: (target === "douyin-minigame" ? "tt" : "wx") + "1234567890123456" };
  const { state, send } = fixture(config);
  await state.select(target);
  await state.run("export");
  expect(state.receipt?.receiptId).toBe("receipt");
  state.draft = { appId: "bad-id" };
  await state.run("upload");
  send.mockResolvedValueOnce({ ok: false, code: "INVALID_REQUEST" });
  await state.run("saveConfig", state.draft);
  expect(state.error).toBe("INVALID_REQUEST");
  expect(state.config).toEqual(config);
  expect(state.draft.appId).toBe("bad-id");
  for (const action of ["upload", "preview", "openTool", "reveal"] as const) await state.run(action);
  await state.run("openTool", undefined, "pick");
  await state.run("portal");
  state.draft = { ...config };
  await state.run("upload");
  expect(send.mock.calls.map(([req]) => req.action)).toEqual(["inspect", "export", "saveConfig", "portal"]);
  await state.run("saveConfig", state.draft);
  await state.run("upload");
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ action: "upload", target, receiptId: "receipt" }));
  expect(state.message).toBe("upload");
});

it.each([{ appId: "123" }, { devId: "456" }, { orientation: "portrait" }] as const)(
  "blocks unsaved %j and requires a fresh receipt even if the plan ID stays the same", async settings => {
    const { state, send, saved } = fixture();
    await state.select("taptap-h5");
    state.draft = settings;
    await state.run("export");
    expect(send).toHaveBeenCalledTimes(1);
    state.draft = {};
    await state.run("export");
    state.draft = settings;
    await state.run("upload");
    await state.run("saveConfig", settings);
    expect(state.receipt).toBeUndefined();
    await state.run("upload");
    expect(send.mock.calls.map(([req]) => req.action)).toEqual(["inspect", "export", "saveConfig"]);
    send.mockResolvedValueOnce({ ...saved, receiptId: "fresh" });
    await state.run("export");
    await state.run("upload");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ action: "upload", receiptId: "fresh" }));
  },
);

it("discards settings, failures and receipts when changing platform or project", async () => {
  const { state, send, change } = fixture();
  for (const switchProject of [false, true]) {
    await state.select("douyin-minigame");
    await state.run("saveConfig", { appId: "tt1234567890123456" });
    await state.run("export");
    expect(state.receipt).toBeDefined();
    send.mockResolvedValueOnce({ ok: false, code: "TOOL_FAILED" });
    await state.run("saveConfig", { orientation: "portrait" });
    expect(state.needsSave).toBe(true);
    if (switchProject) {
      change({ projectId: "b", projectSessionId: "next" });
      state.sync();
      expect(state.receipt).toBeUndefined();
    }
    await state.select(switchProject ? "douyin-minigame" : "wechat-minigame");
    expect(state.plan?.projectId).toBe(switchProject ? "b" : "a");
    expect(state.config).toEqual({});
    expect(state.draft).toEqual({});
    expect(state.error).toBeUndefined();
    expect(state.needsSave).toBe(false);
    expect(state.receipt).toBeUndefined();
    await state.run("upload");
    await state.run("openTool");
    expect(send.mock.calls.at(-1)?.[0].action).toBe("inspect");
  }
});

it.each([{ projectId: "b" }, { projectSessionId: "new" }, { revision: 2 }, { casVersion: 6 },
  { artifactDigestHex: "c".repeat(64) }, { abSide: "B" } as const, null])("retires a receipt after %j", async patch => {
  const { state, send, saved, change } = fixture();
  await state.select("taptap-h5");
  let finish!: (value: PlatformPublishResult) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const action = state.run("export");
  change(patch);
  finish(saved);
  await action;
  expect(state.error).toBe("STALE_TARGET");
  expect(state.receipt).toBeUndefined();
  await state.run("upload");
  expect(send.mock.calls.map(([request]) => request.action)).not.toContain("upload");
});

it("ignores late checks after platform selection and close", async () => {
  const { state, send, checked } = fixture();
  let finish!: (value: PlatformPublishResult) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = state.select("taptap-h5");
  await state.select("wechat-minigame");
  finish(checked);
  await pending;
  expect(state.plan?.target).toBe("wechat-minigame");
  const next = state.select("douyin-minigame");
  state.close();
  await next;
  expect(state.plan).toBeUndefined();
});

it("requires a sealed target", async () => {
  const { state, send, change } = fixture();
  change({ artifactDigestHex: "" });
  await state.select("taptap-h5");
  expect(send).not.toHaveBeenCalled();
  expect(state.error).toBe("SEAL_REQUIRED");
});

it("never replays a cancelled upload and cancels by its original key", async () => {
  const { state, send } = fixture();
  await state.select("taptap-h5");
  await state.run("export");
  const action = state.run("upload");
  await state.run("upload");
  state.cancel();
  await action;
  const requests = send.mock.calls.map(([request]) => request);
  expect(requests.map(req => req.action)).toEqual(["inspect", "export", "upload", "cancel"]);
  expect(requests[2]!.idempotencyKey).toBe(requests[3]!.idempotencyKey);
  expect(state.message).toBeUndefined();
});
