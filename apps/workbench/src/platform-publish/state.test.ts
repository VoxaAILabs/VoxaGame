import { expect, it, vi } from "vitest";
import type { PlatformPlan } from "@pressmake/protocol";
import type { CloudPublishTargetInfo } from "../cloud-publish/cloud-publish-panel.js";
import type { PlatformPublishRequest, PlatformPublishResult } from "../types.js";
import { PublishState } from "./state.js";

const digest = "a".repeat(64);
function fixture() {
  const target: CloudPublishTargetInfo = { projectId: "a", projectSessionId: "s", revision: 1, casVersion: 4,
    artifactDigestHex: digest, projectName: "game", engineId: "phaser-2d", abSide: "A" };
  let source: CloudPublishTargetInfo | null = target;
  const capabilities = { folder: true, portal: true, preview: true, upload: true, openTool: true, tool: "available" } as const;
  const plan: PlatformPlan = { projectId: "a", projectSessionId: "s", revision: 1, casVersion: 4, artifactDigestHex: digest,
    kind: "platform-v1", planId: digest, readiness: "exportable", deviceVerified: false, canHandoff: false, canUpload: false,
    issues: [], budgets: [], filesHash: digest, policyVersion: "1", adapterVersion: "1", configHash: digest, target: "taptap-h5" };
  const checked = { ok: true, action: "inspect", capabilities, config: {}, plan } as const;
  const saved = { ok: true, action: "export", capabilities, receiptId: "receipt", bytes: 12, fileCount: 1, plan } as const;
  const send = vi.fn(async (req: PlatformPublishRequest): Promise<PlatformPublishResult> =>
    req.action === "inspect" ? { ...checked, plan: { ...plan, target: req.target } } :
    req.action === "export" ? saved : { ok: true, action: "cancel" });
  const state = new PublishState(() => source, send, vi.fn());
  return { state, send, saved, checked, change(patch: Partial<CloudPublishTargetInfo> | null) {
    source = patch ? { ...target, ...patch } : null;
  } };
}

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
