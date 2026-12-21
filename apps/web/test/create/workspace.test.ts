import { expect, it, vi } from "vitest";
import {
  createCloudStudioTransport,
  createStudioRuntime,
  mergeProjects,
  publicationTarget,
  WorkspaceSession,
  StudioTransportError,
} from "@pressmake/studio-ui/runtime";
import { type Workspace, type Summary } from "@pressmake/cloud-contract";
import { mountCreateWorkbench, resolveCreateLocale, CREATE_EN_MESSAGES, createCreateTranslator } from "../../src/create/index.js";
import { createMockDomEnvironment } from "./dom-harness.js";

const now = "2026-12-21T00:00:00Z";
const item: Summary = {
  projectId: "draft",
  title: "Untitled",
  engine: "three-3d",
  currentRevision: 3,
  bestRevision: 2,
  coverUrl: null,
  metadataVersion: 1,
  updatedAt: now,
  activeJobStatus: null,
};
function workspace(id: number): Workspace {
  const msg = {
    messageId: id,
    kind: "user" as const,
    body: "Idea " + id,
    meta: { v: 1 as const },
    revision: id,
    jobId: "job",
    createdAt: now,
  };
  return {
    project: { ...item, revisionCount: 3, lastOpenedAt: null },
    messages: { items: [msg], nextCursor: id > 1 ? String(id) : null },
    revisions: {
      items: [
        { revision: id, parentRevision: null, jobId: "job", buildId: "b" + id, summary: null, createdAt: now },
      ],
      nextCursor: id > 1 ? String(id) : null,
    },
    activeJob: null,
    best: null,
    published: null,
    preview: null,
  };
}
it("merges projects by stable ID and pages messages independently from revisions", async () => {
  const transport = createCloudStudioTransport();
  transport.loadWorkspace = vi
    .fn()
    .mockResolvedValueOnce(workspace(3))
    .mockResolvedValueOnce(workspace(2))
    .mockResolvedValueOnce(workspace(1))
    .mockResolvedValueOnce(workspace(3));
  const session = new WorkspaceSession(transport);
  await session.navigate("draft");
  await session.loadWorkspace("draft", { beforeMessageId: "3" });
  expect(session.current?.revisions.nextCursor).toBe("3");
  await session.loadWorkspace("draft", { beforeMessageId: "2", beforeRevision: "3" });
  await session.loadWorkspace("draft");
  expect(session.current?.messages.items.map((m) => m.messageId)).toEqual([1, 2, 3]);
  expect(session.current?.messages.nextCursor).toBeNull();
  expect(
    mergeProjects([item], { items: [item, { ...item, projectId: "other" }], nextCursor: null }).items,
  ).toHaveLength(2);
});
it("retains uncommitted title across metadata conflicts and refreshes the CAS version", async () => {
  const env = createMockDomEnvironment(),
    transport = createCloudStudioTransport();
  transport.fetchMe = vi.fn().mockResolvedValue({ authenticated: true, user: { id: "u" }, balances: [] });
  transport.listProjects = vi.fn().mockResolvedValue({ items: [item], nextCursor: null });
  transport.markOpened = vi.fn().mockResolvedValue(item);
  const updated = workspace(3);
  updated.project.title = "Remote title";
  updated.project.metadataVersion = 2;
  transport.loadWorkspace = vi.fn().mockResolvedValueOnce(workspace(3)).mockResolvedValue(updated);
  transport.renameProject = vi
    .fn()
    .mockRejectedValueOnce(new StudioTransportError("conflict", { code: "METADATA_CONFLICT", status: 409 }))
    .mockResolvedValue({ ...item, title: "Local title", metadataVersion: 3 });
  const runtime = createStudioRuntime({ transport, workspace: true });
  const handle = mountCreateWorkbench({ root: env.asRoot, runtime, projectId: "draft", locale: "zh-CN" });
  const title = env.root.querySelector(".vs-title-input")!;
  await vi.waitFor(() => expect(title.value).toBe(item.title));
  title.value = "Local title";
  title.dispatchEvent("input");
  title.dispatchEvent("keydown", { key: "Enter" });
  await vi.waitFor(() => expect(env.root.textContent).toContain("Remote title"));
  expect(title.value).toBe("Local title");
  title.dispatchEvent("keydown", { key: "Enter" });
  await vi.waitFor(() => expect(runtime.getSnapshot().title).toBe("Local title"));
  expect(transport.renameProject).toHaveBeenLastCalledWith("draft", "Local title", 2, expect.any(AbortSignal));
  handle.dispose();
});
it("refuses a publication if any mounted identity field differs", () => {
  const state = createStudioRuntime({ transport: createCloudStudioTransport() }).getSnapshot();
  const artifactDigest = "a".repeat(64),
    buildId = "build",
    projectId = "draft",
    revision = 3;
  const build = { projectId, revision, buildId, artifactDigest, status: "verified", kind: "formal" };
  const snapshot = {
    ...state,
    projectId,
    activePreviewBuildId: buildId,
    revisions: { 3: { revision, buildId, artifactDigest } },
    activePreview: { build, revision, mount: { identity: { buildId, artifactDigest } } },
  } as unknown as typeof state;
  expect(publicationTarget(snapshot)).toEqual({ projectId, revision, buildId, artifactDigest });
  for (const patch of [
    { revision: 4 },
    { projectId: "other" },
    { buildId: "old" },
    { artifactDigest: "b".repeat(64) },
  ]) {
    expect(
      publicationTarget({
        ...snapshot,
        activePreview: { ...snapshot.activePreview!, build: { ...snapshot.activePreview!.build, ...patch } },
      }),
    ).toBeNull();
  }
});
it("defaults to Chinese independently of browser language but honors URL and saved choices", () => {
  expect(resolveCreateLocale()).toBe("zh-CN");
  expect(resolveCreateLocale({languages: ["en-US"], navigatorLanguage: "en", documentLang: "en"})).toBe("zh-CN");
  expect(resolveCreateLocale({url: new URL("https://example.com/create?lang=en")})).toBe("en-US");
  const opts = { documentLang: "en", languages: ["fr", "zh-Hant"] };
  expect(resolveCreateLocale(opts)).toBe("zh-CN");
  expect(resolveCreateLocale({ ...opts, cookie: "vg_lang=en-US" })).toBe("en-US");
  expect(
    resolveCreateLocale({ ...opts, cookie: "vg_lang=en-US", url: new URL("https://example.com/create?lang=zh") }),
  ).toBe("zh-CN");
});

it("uses creator-facing labels and handles one or many changed files", () => {
  const { t } = createCreateTranslator("en-US");
  expect(t("stage.changed", {count: 1, rev: 2})).toBe("Updated 1 file for v2.");
  expect(t("stage.changed", {count: 4, rev: 2})).toBe("Updated 4 files for v2.");
  expect(t("progress.review")).toBe("Reviewing visuals");
  expect(t("revision.best", {rev: 2})).toBe("Active · v2");
  expect(t("compare.candidate", {rev: 2})).toBe("New version · v2");
  expect(t("compare.keepCandidate", {rev: 2})).toBe("Use v2");
  expect(t("stage.restore", {rev: 1})).toBe("Restore v1");
  for (const locale of ["en-US", "zh-CN"] as const) {
    const translator = createCreateTranslator(locale);
    for (const key of Object.keys(CREATE_EN_MESSAGES) as (keyof typeof CREATE_EN_MESSAGES)[]) {
      const text = translator.t(key).replace(/\{\w+\}/g, "");
      expect(text).not.toMatch(/\b(?:private|best|CAS|reconciliation|digest|lease|device_diagnostic)\b/i);
    }
  }
});

it("resumes only an explicitly confirmed intent, reusing command and cover after a check", async () => {
  const { publishFlow } = await import("../../src/create/publish-flow.js");
  const { createCreateTranslator } = await import("../../src/create/i18n.js");
  const env = createMockDomEnvironment(),
    api = createCloudStudioTransport();
  const runtime = createStudioRuntime({ transport: api, workspace: true });
  const digest = "a".repeat(64);
  const ref = {
    commandId: "cmd1",
    revision: 3,
    buildId: "b3",
    artifactDigest: digest,
    coverId: "f".repeat(64),
    ifMetadataVersion: 1,
    expectedLatestReleaseId: null,
    repairPolicy: "ask",
    allowRemix: false,
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const storage = new Map([["vg-publish:draft", JSON.stringify({ ref, expires: Date.now() + 30000 })]]);
  Object.assign(env.doc, {
    defaultView: {
      navigator: { clipboard: { writeText } },
      sessionStorage: {
        getItem: (k: string) => storage.get(k),
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    },
  });
  const state = {
    ...runtime.getSnapshot(),
    projectId: "draft",
    workspace: workspace(3),
    title: "Private project",
    revisions: { 3: { revision: 3, buildId: "b3", artifactDigest: digest } },
    activePreviewBuildId: "b3",
    activePreview: {
      revision: 3,
      build: {
        projectId: "draft",
        buildId: "b3",
        artifactDigest: digest,
        revision: 3,
        kind: "formal",
        status: "verified",
      },
      mount: { identity: { buildId: "b3", artifactDigest: digest } },
    },
  };
  vi.spyOn(runtime, "getSnapshot").mockReturnValue(state as unknown as ReturnType<typeof runtime.getSnapshot>);
  vi.spyOn(runtime, "refreshWorkspace").mockResolvedValue();
  vi.spyOn(runtime, "attachToJob").mockImplementation(async () => {
    expect(storage.get("vg-publish:draft")).not.toContain("Private project");
    expect(JSON.parse(storage.get("vg-publish:draft")!).jobId).toBe("job1");
  });
  api.job = vi.fn().mockResolvedValue({ jobId: "job1", projectId: "draft" });
  const publish = vi
    .fn()
    .mockResolvedValueOnce({ state: "checking", jobId: "job1", revision: 3 })
    .mockResolvedValueOnce({
      state: "published",
      revision: 3,
      releaseId: "release00001",
      shareUrl: "https://play.bigsmart.cc/g/release00001",
      feed: [],
    });
  api.publishProject = publish;
  const flow = publishFlow(env.asRoot, runtime, () => createCreateTranslator("zh-CN"), vi.fn(), vi.fn(), vi.fn());
  flow.open();
  expect(publish).not.toHaveBeenCalled();
  const confirm = env.root.querySelector('[data-testid="publish-confirm-btn"]')!;
  confirm.click();
  confirm.click();
  await vi.waitFor(() => expect(env.root.textContent).toContain(createCreateTranslator("zh-CN").t("publish.pending")));
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls[0]![1]).toEqual({ ...ref, title: "Private project" });
  expect(publish.mock.calls[1]![1]).toEqual(publish.mock.calls[0]![1]);
  expect(storage.size).toBe(0);
  const copy = env.root.querySelector('[data-testid="published-copy-link"]')!;
  copy.click();
  await vi.waitFor(() => expect(copy.textContent).toBe(createCreateTranslator("zh-CN").t("publish.copied")));
  expect(writeText).toHaveBeenCalledWith("https://play.bigsmart.cc/g/release00001");
  expect(publish).toHaveBeenCalledTimes(2);
  flow.dispose();
  runtime.dispose();
});

it("removes the browser's canvas color profile without accepting animation or trailing data", async () => {
  const { staticCanvasCover } = await import("../../src/create/publish-flow.js");
  const bytes = Buffer.alloc(54);
  bytes.write("RIFF");
  bytes.writeUInt32LE(46, 4);
  bytes.write("WEBPVP8X", 8);
  bytes.writeUInt32LE(10, 16);
  bytes[20] = 0x20;
  bytes.write("ICCP", 30);
  bytes.writeUInt32LE(3, 34);
  bytes.write("rgb", 38);
  bytes.write("VP8 ", 42);
  bytes.writeUInt32LE(4, 46);
  bytes.write("data", 50);
  const encode = (b: Uint8Array) => staticCanvasCover(new Blob([new Uint8Array(b)], { type: "image/webp" }));
  const blob = await encode(bytes);
  const clean = Buffer.from(await blob!.arrayBuffer());
  expect(clean.readUInt32LE(4)).toBe(clean.length - 8);
  expect(clean.subarray(12)).toEqual(bytes.subarray(42));
  expect(await encode(Buffer.concat([bytes, Buffer.of(0)]))).toBeNull();
  bytes[20] = 0x22;
  expect(await encode(bytes)).toBeNull();
});
