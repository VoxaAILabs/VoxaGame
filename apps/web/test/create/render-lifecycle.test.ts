import { expect, it, vi } from "vitest";
import {
  createCloudStudioTransport,
  createStudioRuntime,
  type StudioRuntimeSnapshot,
} from "@pressmake/studio-ui/runtime";
import { createCreateTranslator } from "../../src/create/i18n.js";
import { mountCreateWorkbench } from "../../src/create/workbench-view.js";
import { createMockDomEnvironment, MockElement } from "./dom-harness.js";

it("keeps Stop in view when a job attaches after hydration without pulling readers down", () => {
  const env = createMockDomEnvironment();
  const runtime = createStudioRuntime({ transport: createCloudStudioTransport() });
  const view = mountCreateWorkbench({ root: env.asRoot, runtime });
  const cancel = env.root.querySelector(".vs-stop")!;
  const stream = Object.assign(env.root.querySelector(".vs-stream")!, { scrollTop: 600, clientHeight: 400 });
  Object.defineProperty(stream, "scrollHeight", { get: () => cancel.hasAttribute("hidden") ? 1000 : 1080 });
  const internals = runtime as unknown as { update(patch: Partial<StudioRuntimeSnapshot>): void };
  const job = { status: "running", stage: "build" } as StudioRuntimeSnapshot["activeJob"];
  internals.update({ activeJob: job });
  expect(stream.scrollTop).toBe(1080);
  stream.scrollTop = 320;
  internals.update({ activeJob: null });
  internals.update({ activeJob: job });
  expect(stream.scrollTop).toBe(320);
  expect(env.root.querySelector(".vs-latest")!.hasAttribute("hidden")).toBe(false);
  view.dispose();
});

it("keeps all 200 messages, cancel focus, draft title and exact iframe across 100 progress ticks", () => {
  const env = createMockDomEnvironment(),
    transport = createCloudStudioTransport();
  const runtime = createStudioRuntime({ transport });
  const revoke = vi.spyOn(transport, "revoke").mockResolvedValue();
  const messages = Object.freeze(
    Array.from({ length: 200 }, (_, i) =>
      Object.freeze({
        id: String(i + 1),
        messageId: i + 1,
        role: "assistant" as const,
        text: "Update " + i,
        createdAt: "2026-12-20T12:00:00Z",
      }),
    ),
  );
  const identity = { buildId: "build_1", mountId: "mount_1", generation: 1, artifactDigest: "d".repeat(64) };
  const snap = {
    ...runtime.getSnapshot(),
    projectId: "project",
    title: "Saved",
    messages,
    technicalLogs: [{ detail: "test" }],
    activeJob: { jobId: "job", status: "running", stage: "build", lastSeq: 1 },
    activePreview: {
      build: { ...identity, projectId: "project" },
      revision: 1,
      mount: { identity },
      url: "https://preview.example/index.html",
    },
    activePreviewBuildId: "build_1",
  } as unknown as StudioRuntimeSnapshot;
  let state = snap;
  const internals = runtime as unknown as {
    state: StudioRuntimeSnapshot;
    update(patch: Partial<StudioRuntimeSnapshot>): void;
  };
  internals.state = state;
  const handle = mountCreateWorkbench({ root: env.asRoot, document: env.asDocument, runtime });
  const find = (id: string) => env.root.querySelector('[data-testid="' + id + '"]')!;
  const nodes = env.root.querySelectorAll('[data-testid="msg-assistant"]');
  expect(nodes).toHaveLength(200);
  const cancel = find("cancel-job-btn"),
    frame = find("stage-iframe"),
    input = find("studio-title-input");
  const focus = Object.assign(env.doc, { activeElement: cancel });
  const imeDraft = createCreateTranslator("zh-CN").t("title.placeholder");
  input.value = imeDraft;
  input.dispatchEvent("compositionstart");
  input.dispatchEvent("input");
  const logs = vi.spyOn(snap.technicalLogs, "map");
  const remove = vi.spyOn(MockElement.prototype, "removeChild");
  const writes = vi.spyOn(frame, "setAttribute");
  const create = vi.spyOn(env.doc, "createElement");
  try {
    for (let seq = 2; seq <= 101; seq++) {
      state = { ...state, activeJob: { ...state.activeJob!, lastSeq: seq } };
      internals.update({ activeJob: state.activeJob });
      expect(find("cancel-job-btn")).toBe(focus.activeElement);
      expect(input.value).toBe(imeDraft);
    }
    expect(create).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    const after = env.root.querySelectorAll('[data-testid="msg-assistant"]');
    expect(after.every((n, i) => n === nodes[i])).toBe(true);
    handle.setLocale("zh-CN");
    expect(find("stage-iframe")).toBe(frame);
    expect(writes.mock.calls.filter(([key]) => key === "src")).toHaveLength(0);
    expect(input.value).toBe(imeDraft);
    handle.dispose();
    expect(frame.parentNode).toBeNull();
    expect(frame.hasAttribute("src")).toBe(false);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("mount_1", 1);
    expect(env.root.childNodes.length).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
});
