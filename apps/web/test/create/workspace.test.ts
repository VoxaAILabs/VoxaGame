import { expect, it, vi } from "vitest";
import {
  createCloudStudioTransport,
  createStudioRuntime,
  mergeProjects,
  publicationTarget,
  WorkspaceSession,
  StudioTransportError,
  type StudioRuntimeSnapshot,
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
it("ignores a late failed read and rejects stale title writes after a newer refresh", async () => {
  const transport = createCloudStudioTransport();
  const session = new WorkspaceSession(transport);
  let fail!: () => void;
  const latest = workspace(3);
  latest.project.title = "Newer";
  latest.project.metadataVersion = 3;
  transport.loadWorkspace = vi.fn().mockResolvedValueOnce(workspace(2))
    .mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new StudioTransportError("expired", { status: 403, code: "FORBIDDEN" }));
    })).mockResolvedValueOnce(latest);
  await session.navigate("draft");
  const stale = session.loadWorkspace("draft");
  await session.loadWorkspace("draft");
  fail();
  expect(await stale).toBeNull();
  transport.renameProject = vi.fn().mockResolvedValue({ ...item, title: "Older", metadataVersion: 2 });
  await expect(session.renameProject("Older", 1)).rejects.toMatchObject({ status: 409 });
  expect(session.current?.project.title).toBe("Newer");
  session.dispose();
});

function projectFixture() {
  const env = createMockDomEnvironment();
  const transport = createCloudStudioTransport();
  const user = { id: "owner" };
  transport.fetchMe = vi.fn().mockImplementation(async () => ({ authenticated: true, user: { ...user }, balances: [] }));
  transport.listProjects = vi.fn().mockResolvedValue({ items: [item], nextCursor: null });
  transport.markOpened = vi.fn().mockResolvedValue(item);
  transport.loadWorkspace = vi.fn().mockImplementation(async (projectId) => {
    const page = workspace(3);
    page.project.projectId = projectId;
    return page;
  });
  const mount = (projectId = "draft") => {
    const runtime = createStudioRuntime({ transport, workspace: true });
    return mountCreateWorkbench({ root: env.asRoot, runtime, projectId, locale: "zh-CN" });
  };
  const open = async (id = "draft") => {
    const view = mount(id);
    await vi.waitFor(() => expect(view.runtime.getSnapshot().projectId).toBe(id));
    return view;
  };
  const input = () => env.root.querySelector("textarea")!;
  const type = (text: string) => {
    input().value = text;
    input().dispatchEvent("input");
  };
  const send = () => env.root.querySelector("form")!.dispatchEvent("submit");
  return { env, transport, user, mount, open, input, type, send };
}

it("shows one current question in Chat and Play and only sends a newly typed answer on submit", async () => {
  const { env, transport, open, input, type, send } = projectFixture();
  const decision = { jobId: "job", baseRevision: 3, kind: "author", status: "waiting",
    stage: "waiting_decision", lastSeq: 4, question: "Which city?" } as const;
  const next = { ...decision, lastSeq: 7, question: "Which season?" };
  vi.mocked(transport.loadWorkspace).mockResolvedValueOnce({ ...workspace(3), activeJob: decision })
    .mockResolvedValueOnce({ ...workspace(3), activeJob: next });
  transport.answerDecision = vi.fn().mockResolvedValue({});
  const view = await open();
  const edit = vi.spyOn(view.runtime, "submitPrompt");
  const focus = vi.fn();
  Object.assign(input(), { focus });
  const chat = env.root.querySelector(".vs-question")!;
  const stage = env.root.querySelector(".vs-empty")!;
  const reply = env.root.querySelector('[data-testid="stage-reply"]')!;
  const tabs = env.root.querySelector(".vs-tabs")!.querySelectorAll("button");
  const shell = env.root.querySelector(".vs-shell")!;
  const zh = createCreateTranslator("zh-CN");
  expect(chat.parentNode).toBe(env.root.querySelector(".vs-stream"));
  expect(chat.textContent).toBe(decision.question);
  expect(stage.getAttribute("data-state")).toBe("waiting_decision");
  expect(stage.querySelector(".vs-stage-question")!.textContent).toBe(decision.question);
  expect(input().getAttribute("placeholder")).toBe(zh.t("composer.answer"));
  expect(reply.textContent).toBe(zh.t("stage.reply"));
  type("London");
  tabs[2]!.click();
  view.setLocale("en-US");
  expect(shell.getAttribute("data-tab")).toBe("play");
  expect(reply.textContent).toBe("Reply in chat");
  expect(input().getAttribute("placeholder")).toBe("Type your answer...");
  expect(focus).not.toHaveBeenCalled();
  reply.click();
  expect(focus).toHaveBeenCalledOnce();
  expect(shell.getAttribute("data-tab")).toBe("chat");
  expect(input().value).toBe("London");
  expect(transport.answerDecision).not.toHaveBeenCalled();
  tabs[2]!.click();
  await view.runtime.refreshWorkspace();
  expect(chat.textContent).toBe(next.question);
  expect(stage.querySelector(".vs-stage-question")!.textContent).toBe(next.question);
  expect(focus).toHaveBeenCalledOnce();
  reply.click();
  expect(input().value).toBe("London");
  expect(env.root.querySelector('[data-testid="composer-submit"]')!.disabled).toBe(true);
  send();
  expect(transport.answerDecision).not.toHaveBeenCalled();
  type("Autumn");
  send();
  await vi.waitFor(() => expect(input().value).toBe(""));
  expect(transport.answerDecision).toHaveBeenCalledExactlyOnceWith("job", "Autumn",
    expect.any(String), expect.any(AbortSignal), next.lastSeq);
  expect(edit).not.toHaveBeenCalled();
  expect(stage.getAttribute("data-state")).toBe("idle_no_preview");
  expect(reply.hasAttribute("hidden")).toBe(true);
  view.dispose();
});

it("drops stale questions when live progress advances ahead of the workspace and keeps the draft", async () => {
  const { env, transport, open, input, type, send } = projectFixture();
  const decision = { jobId: "job", baseRevision: 3, kind: "author", status: "waiting",
    stage: "waiting_decision", lastSeq: 4, question: "Which city?" } as const;
  vi.mocked(transport.loadWorkspace).mockResolvedValueOnce({ ...workspace(3), activeJob: decision });
  transport.answerDecision = vi.fn();
  const view = await open();
  view.setLocale("en-US");
  const runtime = view.runtime as unknown as { update(patch: Partial<StudioRuntimeSnapshot>): void };
  const stage = env.root.querySelector(".vs-empty")!;
  const reply = env.root.querySelector('[data-testid="stage-reply"]')!;
  const waiting = view.runtime.getSnapshot().activeJob!;
  type("London");
  expect(stage.getAttribute("data-state")).toBe("waiting_decision");
  runtime.update({ activeJob: { ...waiting, lastSeq: 5 } });
  expect(reply.hasAttribute("hidden")).toBe(true);
  expect(stage.textContent).not.toContain(decision.question);
  send();
  const building = { ...waiting, lastSeq: 6, status: "running", stage: "build", streamMode: "sse" } as const;
  runtime.update({ activeJob: building });
  expect(stage.getAttribute("data-state")).toBe("building");
  expect(stage.querySelector("p")!.textContent).toBe("Building your game");
  expect(env.root.querySelector(".vs-question")!.textContent).toBe("");
  expect(input().getAttribute("placeholder")).toBe(CREATE_EN_MESSAGES["composer.placeholder"]);
  runtime.update({ activeJob: { ...building, streamMode: "reconnecting" } });
  expect(stage.getAttribute("data-state")).toBe("reconnecting");
  expect(stage.querySelector("p")!.textContent).toBe(CREATE_EN_MESSAGES["progress.reconnecting"]);
  expect(env.root.querySelector('[data-testid="progress-stage"]')!.textContent).toBe(stage.querySelector("p")!.textContent);
  send();
  runtime.update({ activeJob: { ...building, status: "succeeded" } });
  send();
  expect(input().value).toBe("London");
  expect(transport.answerDecision).not.toHaveBeenCalled();
  view.dispose();
});

it("translates thinking depth without changing the pinned model or enabling unavailable choices", () => {
  const env = createMockDomEnvironment();
  const runtime = createStudioRuntime({ transport: createCloudStudioTransport(), permittedProviders: ["codex"] });
  const view = mountCreateWorkbench({ root: env.asRoot, runtime, locale: "en-US" });
  const field = (id: string) => env.root.querySelector('[data-testid="' + id + '"]')!;
  const trigger = field("model-selector-btn");
  trigger.click();
  expect(field("model-option-claude").disabled).toBe(true);
  field("model-option-codex").click();
  trigger.click();
  expect(field("model-popover").querySelector("h2")!.textContent).toBe("Thinking depth");
  expect(field("model-effort-xhigh").textContent).toBe("Extra high");
  field("model-effort-xhigh").click();
  expect(trigger.textContent).toContain("Extra high");
  trigger.click();
  view.setLocale("zh-CN");
  expect(field("model-popover").querySelector("h2")!.textContent).toBe(createCreateTranslator("zh-CN").t("model.effortLabel"));
  expect(field("model-effort-xhigh").getAttribute("aria-pressed")).toBe("true");
  expect(trigger.textContent + field("model-popover").textContent).not.toContain("xhigh");
  field("model-option-codex").click();
  view.setLocale("en-US");
  expect(runtime.getSnapshot().modelChoice).toEqual({
    mode: "explicit", provider: "codex", model: "gpt-6.2-sol", effort: "xhigh",
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  view.dispose();
});

it("isolates in-memory drafts across navigation and account changes and clears a successful edit", async () => {
  const { env, open, input, type, send, user } = projectFixture();
  let view = await open();
  type("Unsent A");
  view.dispose();
  view = await open("other");
  expect(input().value).toBe("");
  type("Unsent B");
  view.dispose();
  view = await open();
  expect(input().value).toBe("Unsent A");
  const edit = vi.spyOn(view.runtime, "submitPrompt").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({} as never);
  send();
  await vi.waitFor(() => expect(env.root.querySelector(".vs-notice")!.textContent).toContain("重试"));
  expect(edit).toHaveBeenCalledOnce();
  expect(input().value).toBe("Unsent A");
  send();
  await vi.waitFor(() => expect(input().value).toBe(""));
  view.dispose();
  view = await open();
  expect(input().value).toBe("");
  view.dispose();
  user.id = "different-owner";
  view = await open("other");
  expect(input().value).toBe("");
  view.dispose();
});

it("preserves retyped text and ignores a late completion after switching projects", async () => {
  const { open, input, type, send } = projectFixture();
  const view = await open();
  let finish!: () => void;
  vi.spyOn(view.runtime, "submitPrompt").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({} as never);
  }));
  type("Same idea");
  send();
  type("");
  type("Same idea");
  finish();
  await vi.waitFor(() => expect(input().ownerDocument.body.querySelector('[data-testid="composer-submit"]')!.disabled).toBe(false));
  expect(input().value).toBe("Same idea");
  send();
  view.dispose();
  const other = await open("other");
  type("Same idea");
  finish();
  await Promise.resolve();
  expect(input().value).toBe("Same idea");
  other.dispose();
});

it("retries a failed initial load in the chat without discarding typing or issuing writes", async () => {
  const { env, transport, mount, input, type } = projectFixture();
  vi.mocked(transport.loadWorkspace).mockRejectedValueOnce(new Error("offline"));
  const view = mount();
  type("Draft during load");
  const retry = () => env.root.querySelector(".vs-notice")!.querySelector("button");
  await vi.waitFor(() => expect(retry()).toBeTruthy());
  retry()!.click();
  await vi.waitFor(() => expect(view.runtime.getSnapshot().projectId).toBe("draft"));
  expect(input().value).toBe("Draft during load");
  expect(transport.loadWorkspace).toHaveBeenCalledTimes(2);
  expect(retry()).toBeNull();
  view.dispose();
});

it("serializes a second confirmed rename with the first response's metadata version", async () => {
  const { env, transport, open } = projectFixture();
  let finish!: () => void;
  transport.renameProject = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ...item, title: "First", metadataVersion: 2 });
  })).mockResolvedValue({ ...item, title: "Last", metadataVersion: 3 });
  const view = await open();
  const title = env.root.querySelector(".vs-title-input")!;
  title.value = "First";
  title.dispatchEvent("input");
  title.dispatchEvent("keydown", { key: "Enter" });
  title.value = "Last";
  title.dispatchEvent("input");
  title.dispatchEvent("blur");
  expect(transport.renameProject).toHaveBeenCalledOnce();
  finish();
  await vi.waitFor(() => expect(view.runtime.getSnapshot().title).toBe("Last"));
  expect(transport.renameProject).toHaveBeenLastCalledWith("draft", "Last", 2, expect.any(AbortSignal));
  view.dispose();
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
it("keeps the shell language in Create and honors URL and saved choices", () => {
  expect(resolveCreateLocale()).toBe("en-US");
  expect(resolveCreateLocale({languages: ["en-US"], navigatorLanguage: "en", documentLang: "en"})).toBe("en-US");
  expect(resolveCreateLocale({languages: ["fr", "zh-Hant"]})).toBe("zh-CN");
  expect(resolveCreateLocale({url: new URL("https://example.com/create?lang=en")})).toBe("en-US");
  const opts = { documentLang: "en", languages: ["fr", "zh-Hant"] };
  expect(resolveCreateLocale(opts)).toBe("en-US");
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
    expect(translator.t("stage.wait")).toBe(locale === "en-US" ? "Still opening" : "还没打开");
    for (const key of Object.keys(CREATE_EN_MESSAGES) as (keyof typeof CREATE_EN_MESSAGES)[]) {
      const text = translator.t(key).replace(/\{\w+\}/g, "");
      expect(text).not.toMatch(/首帧|first frame/i);
      expect(text).not.toMatch(/\b(?:private|best|CAS|reconciliation|digest|lease|device_diagnostic)\b/i);
    }
  }
});

it.each(["default", "off", "previously off", "ineligible", "unavailable", "revoked"])(
  "submits only the reviewed remix setting for the mounted publication (%s)", async mode => {
    const { publishFlow } = await import("../../src/create/publish-flow.js");
    const env = createMockDomEnvironment();
    const api = createCloudStudioTransport();
    const runtime = createStudioRuntime({transport: api, workspace: true});
    const artifactDigest = "a".repeat(64);
    const identity = {buildId: "b3", artifactDigest};
    const state = {...runtime.getSnapshot(), projectId: "draft", title: "Example", workspace: workspace(3),
      revisions: {3: {revision: 3, ...identity}}, activePreviewBuildId: "b3",
      activePreview: {revision: 3, mount: {identity},
        build: {...identity, projectId: "draft", revision: 3, kind: "formal", status: "verified"}}};
    vi.spyOn(runtime, "getSnapshot").mockReturnValue(state as unknown as StudioRuntimeSnapshot);
    const eligible = !["ineligible", "unavailable"].includes(mode);
    const check = vi.fn(async () => {
      if (mode === "unavailable") throw new TypeError("Network unavailable");
      return Response.json({ok: true, data: {eligible, defaultOn: eligible && mode !== "previously off"}});
    });
    Object.assign(env.doc, {defaultView: {fetch: check}});
    const create = env.doc.createElement.bind(env.doc);
    const cover = new Blob(["image"], {type: "image/png"});
    vi.spyOn(env.doc, "createElement").mockImplementation(tag => {
      const element = create(tag);
      if (tag === "canvas") Object.assign(element, {
        getContext: () => ({drawImage() {}, getImageData: () => ({data: [...Array(404).fill(0), 200, 200, 200]})}),
        toBlob: (done: (blob: Blob) => void) => done(cover),
      });
      return element;
    });
    vi.stubGlobal("createImageBitmap", async () => ({width: 1280, height: 720, close() {}}));
    api.uploadCover = vi.fn().mockResolvedValue("f".repeat(64));
    const publish = vi.fn().mockRejectedValue(new StudioTransportError("revoked", {code: "REMIX_REVOKED", status: 403}));
    api.publishProject = publish;
    const flow = publishFlow(env.asRoot, runtime, () => createCreateTranslator("en-US"),
      async () => cover, vi.fn(), vi.fn());
    try {
      flow.open();
      const confirm = env.root.querySelector('[data-testid="publish-confirm-btn"]')!;
      const toggle = env.root.querySelector('[data-testid="publish-allow-remix"]')!;
      expect(confirm.disabled).toBe(true);
      await vi.waitFor(() => expect(confirm.disabled).toBe(false));
      expect(check).toHaveBeenCalledWith("/api/v1/studio/projects/draft/publish?buildId=b3",
        expect.objectContaining({cache: "no-store"}));
      expect(toggle.parentNode!.hasAttribute("hidden")).toBe(!eligible);
      expect(toggle.disabled).toBe(!eligible);
      expect(toggle).toMatchObject({checked: eligible && mode !== "previously off"});
      if (mode === "off") {
        Object.assign(toggle, {checked: false});
        toggle.dispatchEvent("change");
        flow.open();
        await vi.waitFor(() => expect(confirm.disabled).toBe(false));
        expect(toggle).toMatchObject({checked: false});
      }
      confirm.click();
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
      expect(publish.mock.calls[0]![1]).toMatchObject({allowRemix: mode === "default" || mode === "revoked"});
      if (mode === "revoked") {
        expect(toggle.parentNode!.hasAttribute("hidden")).toBe(true);
        expect(env.root.textContent).toContain(createCreateTranslator("en-US").t("publish.remixRevoked"));
        confirm.click();
        await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
        expect(publish.mock.calls[1]![1].allowRemix).toBe(false);
        expect(publish.mock.calls[1]![1].commandId).not.toBe(publish.mock.calls[0]![1].commandId);
      }
    } finally {
      flow.dispose();
      runtime.dispose();
      vi.unstubAllGlobals();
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
