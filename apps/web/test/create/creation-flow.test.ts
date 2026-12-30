import { expect, it, vi } from "vitest";
import { StudioTransportError, createCloudStudioTransport, createStudioRuntime, type StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import type { Workspace, StudioJob } from "@pressmake/cloud-contract";
import { createMockDomEnvironment } from "./dom-harness.js";
import { mountCreateWorkbench } from "../../src/create/workbench-view.js";
import { openCreate, type CreateWorkbenchHandle } from "../../src/create/index.js";
import { creationDrafts, type CreationDraft } from "../../src/create/creation-drafts.js";
import { checkDetails, checkFeedback, currentRepair, diagnosticLifetime } from "../../src/create/check-feedback.js";
import { createCreateTranslator } from "../../src/create/i18n.js";

function workspace(): Workspace {
  return {
    project: {projectId: "draft", title: "Example", engine: "phaser-2d", currentRevision: 1,
      bestRevision: null, coverUrl: null, activeJobStatus: null, updatedAt: new Date().toISOString(),
      metadataVersion: 1, lastOpenedAt: null, revisionCount: 1},
    messages: {items: [], nextCursor: null}, revisions: {items: [], nextCursor: null},
    best: null, published: null, preview: null, activeJob: null,
  };
}

function setup() {
  const env = createMockDomEnvironment();
  const transport = createCloudStudioTransport();
  const ws = workspace();
  transport.fetchMe = vi.fn().mockResolvedValue({authenticated: true, user: {id: "owner"}});
  transport.listProjects = vi.fn().mockResolvedValue({items: [], nextCursor: null});
  transport.loadWorkspace = vi.fn().mockResolvedValue(ws);
  transport.markOpened = vi.fn().mockResolvedValue(ws.project);
  transport.findCommand = vi.fn().mockResolvedValue(null);
  transport.start = vi.fn().mockRejectedValueOnce(new TypeError("reset"))
    .mockResolvedValue({projectId: "draft"} as StudioJob);
  const mount = (projectId?: string) => mountCreateWorkbench({ root: env.asRoot, locale: "zh-CN",
    runtime: createStudioRuntime({ transport, workspace: true }), ...(projectId ? { projectId } : {}) });
  const find = (name: string) => env.root.querySelector('[data-testid="' + name + '"]')!;
  const type = (text: string) => {
    find("composer-input").value = text;
    find("composer-input").dispatchEvent("input");
  };
  const send = () => find("studio-composer").dispatchEvent("submit");
  return {env, transport, ws, mount, find, send, type};
}

const saved: CreationDraft = {
  text: "Snowboarding A", generation: "account-generation", engine: "phaser-2d", templateId: null,
  model: { mode: "explicit", provider: "deepseek", model: "deepseek-flash", effort: "medium" }, pending: null,
};

function loginFixture() {
  const fixture = setup();
  const { env, transport, mount, find, type } = fixture;
  const drafts = creationDrafts(env.asRoot, null);
  const account = (id = "owner", route = "/create") => drafts.open(id, route);
  const link = Object.assign(env.doc.createElement("a"), { href: "" });
  Object.assign(env.doc, {querySelector: (selector: string) => selector === ".vg-login" ? link : null});
  async function signIn(text = "", withTemplate = false) {
    vi.mocked(transport.fetchMe).mockResolvedValueOnce({
      authenticated: false, user: null, loginUrl: "/login", balances: [],
    });
    const guest = mount();
    await vi.waitFor(() => expect(link.href).toBe("/login"));
    if (text) type(text);
    if (withTemplate) {
      find("model-selector-btn").click();
      find("model-option-deepseek").click();
      find("model-selector-btn").click();
      find("model-effort-medium").click();
      find("template-card-pixel-dash").click();
    }
    link.click();
    guest.dispose();
  }
  const identity = (id: string) => ({
    authenticated: true as const, user: {id, handle: id, displayName: id, avatarUrl: null}, balances: [],
  });
  async function open(id = "owner") {
    vi.mocked(transport.fetchMe).mockResolvedValueOnce(identity(id));
    vi.mocked(transport.listProjects).mockClear();
    const view = mount();
    await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
    return view;
  }
  return { ...fixture, account, drafts, signIn, open, identity };
}

it.each(["empty", "absent", "whitespace"])("restores a saved 2D idea after %s guest login, even on remount", async kind => {
  const { account, signIn, open, transport, find } = loginFixture();
  const original = account();
  original.save(saved);
  if (kind !== "absent") await signIn(kind === "empty" ? "" : "  ");
  for (let i = 0; i < 2; i++) {
    const view = await open();
    expect(find("composer-input").value).toBe(saved.text);
    expect(find("engine-2d-btn").getAttribute("aria-pressed")).toBe("true");
    expect(find("use-incoming-draft")).toBeNull();
    expect(view.runtime.getSnapshot().modelChoice).toEqual(saved.model);
    expect(account().draft).toEqual(saved);
    expect(original.current()).toBe(true);
    view.dispose();
  }
  expect(transport.start).not.toHaveBeenCalled();
});

it.each(["keep", "use"])("protects both ideas until an explicit %s choice and never starts on selection", async choice => {
  const { account, signIn, open, drafts, transport, find, send, type } = loginFixture();
  const original = account();
  const prior: CreationDraft = {...saved, engine: "three-3d",
    model: {mode:"explicit", provider:"codex", model:"gpt-6.2-sol", effort:"xhigh"}};
  original.save(prior);
  await signIn("  Lunar B  ", true);
  const guest = drafts.open(null, "/create").draft!;
  expect(guest).toMatchObject({text:"  Lunar B  ", templateId:"pixel-dash", engine:"phaser-2d", model:saved.model});
  const view = await open();
  expect(find("composer-submit").disabled).toBe(true);
  expect(find("composer-input").value).toBe(saved.text);
  expect(account().incoming).toEqual(guest);
  expect(account().save(null)).toBe(false);
  expect(drafts.open(null, "/create").draft).toBeUndefined();
  type("Accidental edit");
  find("engine-3d-btn").click();
  find("template-card-pixel-dash").click();
  send();
  expect(original.current()).toBe(true);
  expect(account().incoming).toEqual(guest);
  expect(transport.start).not.toHaveBeenCalled();
  view.setLocale("en-US");
  expect(find("keep-saved-draft").textContent).toBe("Keep saved draft");
  const oldChoice = find("use-incoming-draft");
  view.dispose();
  const next = await open();
  oldChoice.click();
  expect(account().incoming).toEqual(guest);
  find(choice === "use" ? "use-incoming-draft" : "keep-saved-draft").click();
  const chosen = choice === "use" ? guest : prior;
  expect(find("composer-input").value).toBe(chosen.text);
  expect(next.runtime.getSnapshot().modelChoice).toEqual(chosen.model);
  expect(find("composer-submit").disabled).toBe(false);
  expect(account().draft).toEqual(chosen);
  expect(account().incoming).toBeUndefined();
  expect(original.current()).toBe(choice === "keep");
  expect(transport.start).not.toHaveBeenCalled();
  if (choice === "use") {
    send();
    await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());
    expect(vi.mocked(transport.start).mock.calls[0]![0]).toMatchObject({
      kind:"template", templateId:"pixel-dash", modelChoice:guest.model, prompt:"Lunar B",
    });
  }
  next.dispose();
});

it.each([false, true])("protects typing during 1100 ms identity resolution with a returning guest idea = %s", async returning => {
  const { account, signIn, mount, find, type, transport, identity } = loginFixture();
  account().save(saved);
  if (returning) await signIn("Lunar B");
  vi.useFakeTimers();
  try {
    vi.mocked(transport.fetchMe).mockImplementationOnce(() =>
      new Promise(resolve => setTimeout(() => resolve(identity("owner")), 1100)));
    const view = mount();
    type("Forest C");
    await vi.advanceTimersByTimeAsync(1099);
    expect(find("composer-input").value).toBe("Forest C");
    await vi.advanceTimersByTimeAsync(1);
    expect(account().draft).toEqual(saved);
    if (returning) {
      expect(account().incoming?.text).toBe("Lunar B");
      find("keep-saved-draft").click();
    }
    expect(account().incoming?.text).toBe("Forest C");
    expect(find("composer-submit").disabled).toBe(true);
    find("use-incoming-draft").click();
    expect(find("composer-input").value).toBe("Forest C");
    expect(account().draft).toMatchObject({text:"Forest C", engine:"three-3d", pending:null});
    expect(transport.start).not.toHaveBeenCalled();
    view.dispose();
  } finally { vi.useRealTimers(); }
});

it("adopts a guest idea immediately when the account has no draft", async () => {
  const { signIn, open, find, account, transport } = loginFixture();
  await signIn("Lunar B");
  const view = await open();
  expect(find("composer-input").value).toBe("Lunar B");
  expect(find("use-incoming-draft")).toBeNull();
  expect(find("composer-submit").disabled).toBe(false);
  expect(account().draft).toMatchObject({text:"Lunar B", engine:"three-3d", pending:null});
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it("keeps a pending receipt on its original idea, only looks it up and starts a chosen draft with a fresh ID", async () => {
  const { account, signIn, open, find, send, transport, env } = loginFixture();
  const commandId = "receipt-1234567890";
  const original: CreationDraft = {...saved, pending: {submitted: saved.generation,
    command: {kind:"lookup", commandId, remix:false}}};
  account().save(original);
  await signIn("Lunar B");
  const view = await open();
  view.setLocale("en-US");
  const banner = env.root.querySelector(".vs-draft")!;
  expect(banner.textContent).toContain("Your saved account draft below is safe. Choose one before creating.");
  expect(banner.textContent).toContain("Your last request may have gone through. Using this draft stops the check.");
  expect(transport.findCommand).toHaveBeenCalledWith(commandId, expect.any(AbortSignal));
  expect(account().draft).toEqual(original);
  expect(account().incoming).toMatchObject({text:"Lunar B", pending:null});
  send();
  find("check-draft").click();
  await vi.waitFor(() => expect(find("use-incoming-draft").disabled).toBe(false));
  expect(vi.mocked(transport.findCommand!).mock.calls.map(([id]) => id)).toEqual([commandId, commandId]);
  expect(account().draft).toEqual(original);
  find("use-incoming-draft").click();
  expect(banner.textContent).not.toContain("Choose one before creating.");
  expect(account().draft).toMatchObject({text:"Lunar B", pending:null});
  expect(transport.start).not.toHaveBeenCalled();
  send();
  await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());
  const request = vi.mocked(transport.start).mock.calls[0]![0];
  expect(request).toMatchObject({prompt:"Lunar B", kind:"blank"});
  expect(request.commandId).not.toBe(commandId);
  view.dispose();
});

it("waits for the choice before opening an already accepted request and never moves the incoming idea into its project", async () => {
  const { account, signIn, open, find, send, transport } = loginFixture();
  const commandId = "accepted-request";
  const original: CreationDraft = {...saved, pending:{submitted:"earlier", command:{kind:"blank",
    engine:saved.engine, modelChoice:saved.model, commandId, prompt:"Original request", constraints:[]}}};
  account().save(original);
  vi.mocked(transport.findCommand!).mockResolvedValue({commandId, projectId:"draft", jobId:"job", userId:"owner"});
  await signIn("Lunar B");
  const view = await open();
  send();
  expect(view.runtime.getSnapshot().projectId).toBeFalsy();
  expect(account().draft).toEqual(original);
  expect(account().incoming?.text).toBe("Lunar B");
  expect(find("retry-command")).toBeNull();
  find("keep-saved-draft").click();
  await vi.waitFor(() => expect(view.runtime.getSnapshot().projectId).toBe("draft"));
  expect(find("composer-input").value).toBe(saved.text);
  expect(account().incoming).toBeUndefined();
  expect(transport.findCommand).toHaveBeenCalledOnce();
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it("skips duplicate ideas but compares model effort and rechecks the incoming version on both actions", () => {
  const { account, drafts } = loginFixture();
  const original = account();
  original.save(saved);
  drafts.open(null, "/create").save({...saved, generation:"new"}, true);
  expect(account().incoming).toBeUndefined();
  expect(original.current()).toBe(true);
  const different = {...saved, model:{...saved.model, effort:"high"}};
  drafts.open(null, "/create").save(different, true);
  const stale = account();
  expect(stale.incoming).toEqual(different);
  expect(account().choose(false)).toBe(true);
  expect(stale.choose(true)).toBe(false);
  expect(original.current()).toBe(true);
});

it("isolates unresolved choices across account switches and routes and rejects a stale tab choice", async () => {
  const { account, signIn, open, find, send, transport } = loginFixture();
  account().save(saved);
  const anotherTab = account();
  await signIn("Lunar B");
  const first = await open();
  first.dispose();
  const other = await open("other");
  expect(find("composer-input").value).toBe("");
  expect(find("use-incoming-draft")).toBeNull();
  expect(account("owner", "/create?template=pixel-dash").incoming).toBeUndefined();
  other.dispose();
  const view = await open();
  expect(anotherTab.save({...saved, text:"Changed in another tab"})).toBe(true);
  find("use-incoming-draft").click();
  send();
  expect(find("composer-submit").disabled).toBe(true);
  expect(account().draft?.text).toBe("Changed in another tab");
  expect(account().incoming?.text).toBe("Lunar B");
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it("checks the original guest deadline before consuming a choice and ignores expired account ideas", () => {
  const { account, drafts } = loginFixture();
  vi.useFakeTimers();
  try {
    account().save(saved);
    const guest = () => drafts.open(null, "/create");
    guest().save({...saved, text:"Lunar B"}, true);
    vi.advanceTimersByTime(14 * 60000);
    const slot = account();
    expect(slot.incoming?.text).toBe("Lunar B");
    vi.advanceTimersByTime(60001);
    expect(slot.choose(true)).toBe(false);
    expect(account().incoming).toBeUndefined();
    expect(account().draft).toEqual(saved);
    vi.advanceTimersByTime(86400000);
    guest().save({...saved, text:"Forest C"}, true);
    expect(account().draft?.text).toBe("Forest C");
  } finally { vi.useRealTimers(); }
});

it("never hands over redacted guest text or stores sensitive pre-auth typing in a conflict", async () => {
  const { account, signIn, open, mount, find, transport, type, env } = loginFixture();
  const secret = "-----BEGIN PRIVATE KEY-----";
  account().save(saved);
  await signIn(secret);
  const first = await open();
  expect(find("use-incoming-draft")).toBeNull();
  expect(account().draft).toEqual(saved);
  first.dispose();
  const view = mount();
  type(secret);
  await vi.waitFor(() => expect(find("use-incoming-draft")).toBeTruthy());
  expect(env.root.querySelector(".vs-draft")!.textContent).not.toContain(secret);
  expect(account().incoming).toBeUndefined();
  expect(account().draft).toEqual(saved);
  find("use-incoming-draft").click();
  expect(find("composer-input").value).toBe(secret);
  expect(account().draft?.text).toBe("");
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it("rechecks the same owner's accepted write after remount without resubmitting or consuming newer typing", async () => {
  const { mount, transport, find, type, send } = setup();
  const first = mount();
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  type("Create");
  send();
  type("New draft");
  await vi.waitFor(() => expect(find("retry-command")).toBeTruthy());
  first.dispose();
  const commandId = vi.mocked(transport.start).mock.calls[0]![0].commandId;
  vi.mocked(transport.findCommand!).mockResolvedValue({commandId, projectId: "draft", userId: "owner", jobId: "job"});
  const second = mount();
  await vi.waitFor(() => expect(second.runtime.getSnapshot().projectId).toBe("draft"));
  expect(transport.start).toHaveBeenCalledTimes(1);
  expect(find("composer-input").value).toBe("New draft");
  expect(find("retry-command")).toBeNull();
  second.dispose();
});

it("freezes the template and pinned model on explicit replay and permits a distinct new command", async () => {
  const { mount, transport, find } = setup();
  const first = mount();
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  find("model-selector-btn").click();
  find("model-option-deepseek").click();
  find("model-selector-btn").click();
  find("model-effort-medium").click();
  find("template-card-pixel-dash").click();
  await vi.waitFor(() => expect(find("composer-submit").textContent).toBe("核对并重试"));
  expect(find("retry-command")).toBeNull();
  first.dispose();
  const second = mount();
  await vi.waitFor(() => expect(find("composer-submit").textContent).toBe("核对并重试"));
  expect(find("retry-command")).toBeNull();
  find("studio-composer").dispatchEvent("submit");
  await vi.waitFor(() => expect(transport.start).toHaveBeenCalledTimes(2));
  second.dispose();
  vi.mocked(transport.listProjects).mockClear();
  const third = mount();
  await vi.waitFor(() => expect(find("model-selector-btn").textContent).toContain("自动"));
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalledTimes(1));
  find("template-card-pixel-dash").click();
  await vi.waitFor(() => expect(transport.start).toHaveBeenCalledTimes(3));
  const calls = vi.mocked(transport.start).mock.calls.map(([c]) => c);
  expect(calls[0]).toMatchObject({kind:"template", templateId:"pixel-dash", modelChoice:{provider:"deepseek", effort:"medium"}});
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]!.commandId).not.toBe(calls[0]!.commandId);
  third.dispose();
});

it("never sends an abandoned request when another tab changes intent during lookup", async () => {
  const {env, mount, transport, find, send, type} = setup();
  const view = mount();
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  type("First request");
  send();
  await vi.waitFor(() => expect(find("composer-submit").textContent).toBe("核对并重试"));
  expect(find("retry-command")).toBeNull();
  vi.mocked(transport.findCommand!).mockImplementationOnce(async () => {
    const slot = creationDrafts(env.asRoot, null).open("owner", "/create");
    expect(slot.save({ ...slot.draft!, pending: null, text: "Another draft" })).toBe(true);
    return null;
  });
  send();
  await vi.waitFor(() => expect(find("composer-submit").disabled).toBe(true));
  expect(transport.start).toHaveBeenCalledTimes(1);
  expect(creationDrafts(env.asRoot, null).open("owner", "/create").draft?.text).toBe("Another draft");
  view.dispose();
});

it("refreshes an obsolete decision and never rebinds a saved answer to a new question", async () => {
  const {ws, transport, mount, find, type, send} = setup();
  const waiting = {jobId: "job", baseRevision: 1, kind: "author", status: "waiting",
    stage: "waiting_decision", lastSeq: 3, question: "Blue?"} as const;
  ws.activeJob = waiting;
  transport.answerDecision = vi.fn().mockImplementationOnce(async () => {
    transport.loadWorkspace = vi.fn().mockResolvedValue({...ws, activeJob: {...waiting, lastSeq: 6, question: "Open?"}});
    throw new StudioTransportError("stale", {status:409, code:"REVISION_CONFLICT"});
  }).mockResolvedValue({});
  const view = mount("draft");
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  type("Yes");
  send();
  await vi.waitFor(() => expect(view.runtime.getSnapshot().workspace?.activeJob?.question).toBe("Open?"));
  expect(transport.answerDecision).toHaveBeenCalledWith("job", "Yes", expect.any(String), expect.any(AbortSignal), 3);
  expect(find("composer-input").value).toBe("Yes");
  expect(find("composer-submit").disabled).toBe(true);
  view.dispose();
  vi.mocked(transport.listProjects).mockClear();
  const next = mount("draft");
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  expect(find("composer-input").value).toBe("Yes");
  send();
  expect(transport.answerDecision).toHaveBeenCalledTimes(1);
  type("No");
  send();
  await vi.waitFor(() => expect(transport.answerDecision).toHaveBeenLastCalledWith(
    "job", "No", expect.any(String), expect.any(AbortSignal), 6));
  next.dispose();
});

it("rechecks the release after a transport failure and sends one authorized copy on consent", async () => {
  const {env, transport, find} = setup();
  const releaseId = "pixel0000001", expectedManifestDigest = "9".repeat(64);
  const url = new URL("https://play.bigsmart.cc/create?remix=" + releaseId + "&lang=zh");
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ok: true, data: {
      releaseId, expectedManifestDigest, title: "Moon", engine: "phaser-2d", coreAction: "Jump",
      allowed: true, editableSnapshot: true,
    }}))
    .mockResolvedValueOnce(Response.json({ok: true, data: {
      projectId: "draft", revision: 1, sourceReleaseId: releaseId, sourceManifestDigest: expectedManifestDigest,
    }}));
  const cloud = createCloudStudioTransport({fetchImpl: fetch});
  transport.fetchRemixProvenance = cloud.fetchRemixProvenance;
  transport.fork = cloud.fork;
  const {t} = createCreateTranslator("zh-CN");
  const first = openCreate(env.asRoot, url, {transport});
  const status = env.root.querySelector('[role="status"]')!;
  expect(status.textContent).toBe(t("remix.checking"));
  await first;
  expect(status.textContent).toBe(t("remix.checkFailed"));
  expect(find("remix-fork-btn")).toBeNull();
  const link = env.root.querySelector("a")!;
  expect(link.textContent).toBe(t("home.retry"));
  const retry = new URL(link.getAttribute("href")!, url);
  expect(retry.href).toBe(url.href);
  let view!: CreateWorkbenchHandle;
  await openCreate(env.asRoot, retry, {transport, onMounted: handle => { view = handle; }});
  await vi.waitFor(() => expect(find("remix-fork-btn")?.disabled).toBe(false));
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
  expect(transport.start).not.toHaveBeenCalled();
  find("remix-fork-btn").click();
  await vi.waitFor(() => expect(view.runtime.getSnapshot().remixForkStatus).toBe("forked"));
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "POST"]);
  const [path, init] = fetch.mock.calls[2]!;
  expect(path).toBe("/api/v1/studio/forks");
  expect(JSON.parse(String(init?.body))).toEqual({
    commandId: expect.any(String), releaseId, expectedManifestDigest,
  });
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it.each(["direct", "retry"])("keeps the release, guest idea and explicit submission across a remix sign-in (%s)", async mode => {
  const {env, transport, type, find, send} = setup();
  const releaseId = "game00000001", expectedManifestDigest = "a".repeat(64);
  const route = "/create?remix=" + releaseId;
  const url = new URL(route, "https://play.bigsmart.cc");
  const loginUrl = "/login?return_to=" + encodeURIComponent(route);
  const link = Object.assign(env.doc.createElement("a"), {href: ""});
  Object.assign(env.doc, {querySelector: (selector: string) => selector === ".vg-login" ? link : null});
  vi.mocked(transport.fetchMe).mockResolvedValueOnce({authenticated: false, user: null, loginUrl, balances: []});
  const source = {
    releaseId, expectedManifestDigest, title: "Moon", engine: "phaser-2d", allowed: true, editableSnapshot: true,
    contextualPromptStarter: "Jump higher",
  };
  transport.fetchRemixProvenance = vi.fn().mockResolvedValueOnce({ ...source, expectedManifestDigest: "b".repeat(64) })
    .mockResolvedValue(source);
  transport.fork = vi.fn();
  const open = async () => {
    let handle!: CreateWorkbenchHandle;
    expect(await openCreate(env.asRoot, url, {transport, onMounted: view => {handle = view;}})).toBe(200);
    return handle;
  };
  const guest = await open();
  await vi.waitFor(() => expect(link.href).toBe(loginUrl));
  expect(transport.fetchMe).toHaveBeenCalledWith(expect.any(AbortSignal), route);
  type("  Add a second moon  ");
  link.click();
  guest.dispose();
  if (mode === "retry") {
    vi.mocked(transport.fetchRemixProvenance).mockRejectedValueOnce(new TypeError("offline"));
    await openCreate(env.asRoot, url, {transport});
    expect(env.root.querySelector("a")?.getAttribute("href")).toBe(route);
    expect(transport.fetchMe).toHaveBeenCalledOnce();
    expect(transport.start).not.toHaveBeenCalled();
    expect(transport.fork).not.toHaveBeenCalled();
  }
  const signed = await open();
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  expect(find("composer-input").value).toBe("  Add a second moon  ");
  expect(transport.fetchRemixProvenance).toHaveBeenCalledTimes(mode === "retry" ? 3 : 2);
  expect(transport.fetchMe).toHaveBeenLastCalledWith(expect.any(AbortSignal), route);
  expect(transport.start).not.toHaveBeenCalled();
  expect(transport.fork).not.toHaveBeenCalled();
  send();
  await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());
  expect(vi.mocked(transport.start).mock.calls[0]![0]).toMatchObject({
    kind: "remix", releaseId, expectedManifestDigest, prompt: "Add a second moon",
  });
  expect(transport.fork).not.toHaveBeenCalled();
  signed.dispose();
});

it("does not turn a revoked or unknown remix into a blank start", async () => {
  const {env, transport, type, send} = setup();
  const view = mountCreateWorkbench({ root: env.asRoot, runtime: createStudioRuntime({transport,workspace:true}),
    remixReleaseId:"pixel0000001" });
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  type("Change the level");
  send();
  expect(transport.start).not.toHaveBeenCalled();
  view.dispose();
});

it("keeps credential-like input and frozen answers out of guest and signed-in draft storage", () => {
  const {asRoot} = createMockDomEnvironment();
  const drafts = creationDrafts(asRoot, null);
  const marker = "-----BEGIN PRIVATE KEY-----";
  const draft: CreationDraft = {generation:"1", text:marker, engine:"phaser-2d",
    templateId:null, model:{mode:"explicit",provider:"deepseek",model:"deepseek-flash",effort:"medium"}, pending:null};
  const guest = drafts.open(null, "/create");
  expect(guest.save(draft, true)).toBe(true);
  expect(guest.redacted).toBe(true);
  expect(drafts.open("owner", "/create").transfer).toBe(false);
  const open = () => drafts.open("owner", "/create/draft", "draft");
  const slot = open();
  slot.save({...draft, pending: {submitted:"1", command:{kind:"answer",commandId:"command",
    projectId:"draft",jobId:"job",decisionSeq:3,answer:marker}}});
  expect(open().draft).toMatchObject({text:"", pending:{command:{kind:"lookup", projectId:"draft", commandId:"command"}}});
  expect(JSON.stringify(open().draft)).not.toContain(marker);
  slot.save({...draft, text:"new idea"});
  expect(slot.redacted).toBe(false);
  expect(open().draft?.text).toBe("new idea");
});

it("looks up a sensitive lost write after remount without ever replaying an empty payload", async () => {
  const {mount, find, send, type, transport} = setup();
  const view = mount();
  await vi.waitFor(() => expect(transport.listProjects).toHaveBeenCalled());
  type("-----BEGIN PRIVATE KEY-----");
  send();
  await vi.waitFor(() => expect(find("composer-submit").textContent).toBe("核对并重试"));
  view.dispose();
  const commandId = vi.mocked(transport.start).mock.calls[0]![0].commandId;
  const restored = mount();
  await vi.waitFor(() => expect(find("retry-command")?.textContent).toBe("核对提交状态"));
  expect(find("composer-input").value).toBe("");
  expect(find("composer-submit").disabled).toBe(true);
  vi.mocked(transport.findCommand!).mockResolvedValue({commandId, projectId:"draft", userId:"owner", jobId:"job"});
  find("retry-command").click();
  await vi.waitFor(() => expect(restored.runtime.getSnapshot().projectId).toBe("draft"));
  expect(transport.start).toHaveBeenCalledTimes(1);
  restored.dispose();
});

it("scopes drafts to owner and route, rejects stale tab deletes, expires them and transfers only explicit guest login", () => {
  const {asRoot} = createMockDomEnvironment();
  const drafts = creationDrafts(asRoot, null);
  const draft: CreationDraft = { generation:"1", text:"draft", engine:"phaser-2d",
    templateId:null, model:{mode:"explicit",provider:"deepseek",model:"deepseek-flash",effort:"medium"}, pending:null };
  const open = (user: string | null) => drafts.open(user, "/create");
  open(null).save(draft);
  expect(open("other").draft).toBeUndefined();
  open(null).save(draft, true);
  expect(open("owner").draft).toEqual(draft);
  expect(open("other").draft).toBeUndefined();
  const a = open("owner"), b = open("owner");
  expect(a.save(draft)).toBe(true);
  expect(b.save(null)).toBe(false);
  expect(open("owner").draft).toEqual(draft);
  expect(drafts.open("owner", "/create/else").draft).toBeUndefined();
  vi.useFakeTimers();
  try {
    const old = open("owner");
    vi.advanceTimersByTime(86400001);
    expect(old.current()).toBe(false);
    expect(old.save(draft)).toBe(false);
    expect(open("owner").draft).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("separates startup, input and private rule observations, expires old same-version and historical fixes", async () => {
  const {ws,mount,find,transport,env} = setup();
  const now = Date.now();
  ws.messages.items.push({messageId:1, revision:1, jobId:"check", createdAt:new Date(now).toISOString(),
    body:"Check", kind:"repair", meta:{v:1, key:"repair.available",
      checks:[{purpose:"boot", profile:"desktop_pointer",result:"passed"},
        {purpose:"play",profile:"touch_portrait",result:"failed",reason:"NO_INPUT_DELTA"},
        {purpose:"play",profile:"touch_landscape",result:"unverifiable"}],
      ruleChecks:[{profile:"touch_portrait",phase:"contrast",result:"mismatch"}],
      error:{code:"NO_INPUT_DELTA",repairable:true,diagnosticId:"check"}}});
  transport.submitRepair = vi.fn().mockResolvedValue({});
  const view = mount("draft");
  await vi.waitFor(() => expect(find("repair-btn")).toBeTruthy());
  const snap = view.runtime.getSnapshot();
  const msg = snap.messages[0]!;
  const english = checkDetails(msg,createCreateTranslator("en-US"))!;
  expect(english).toContain("Desktop startup passed");
  expect(checkFeedback(msg, createCreateTranslator("en-US"))).toContain("portrait touch input had no effect");
  expect(english).toContain("no change after input");
  expect(english).toContain("unverified");
  expect(english).toContain("missed the declared metric");
  expect(checkFeedback({...msg, meta:{v:1}},createCreateTranslator("en-US"))).toBeUndefined();
  expect(env.root.textContent).toContain("按正常模型用量计费");
  expect(env.root.querySelector('.vs-body')?.getAttribute("data-result")).toBe("warning");
  expect(currentRepair(snap, now)).toBe(msg);
  expect(currentRepair(snap, now+diagnosticLifetime)).toBeUndefined();
  expect(currentRepair({...snap, draftRevision:2})).toBeUndefined();
  expect(currentRepair({...snap, activePreview:{revision:2}} as StudioRuntimeSnapshot)).toBeUndefined();
  const btn = find("repair-btn");
  ws.messages.items.push({messageId:2, revision:1, jobId:"recheck",createdAt:new Date(now).toISOString(),
    body:"Retested",kind:"assistant",meta:{v:1,key:"boot.passed"}});
  await view.runtime.refreshWorkspace();
  expect(find("repair-btn")).toBeNull();
  btn.click();
  expect(transport.submitRepair).not.toHaveBeenCalled();
  view.dispose();
});

it("retains only a scoped receipt lookup and a reminder across remounts of a marked edit", () => {
  const {asRoot} = createMockDomEnvironment();
  const drafts = creationDrafts(asRoot, null);
  const open = () => drafts.open("owner", "/create/draft", "draft");
  const slot = open();
  const model = {mode:"explicit",provider:"deepseek",model:"deepseek-flash",effort:"medium"} as const;
  const draft: CreationDraft = {generation:"g", text:"Light it here", markedRevision: 7, engine:"phaser-2d",
    templateId:null, model, pending:{submitted:"g", command: {kind:"edit", commandId:"frozen",
      projectId:"draft", prompt:"Light it here", baseRevision:7, modelChoice:model,
      moment:{revision:7, identity:{buildId:"build", generation:1, mountId:"mount_N", artifactDigest:"e".repeat(64)},
        observation:{action:"point", to:{x:0.2, y:0.5}, viewport:{width:390, height:720}}}}}};
  expect(slot.save(draft)).toBe(true);
  expect(slot.redacted).toBe(false);
  expect(open().draft).toEqual({...draft, pending:{submitted:"g",
    command:{kind:"lookup", commandId:"frozen", projectId:"draft", remix:false}}});
  expect(drafts.open("other", "/create/draft", "draft").draft).toBeUndefined();
});
