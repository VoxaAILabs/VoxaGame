import { expect, it, vi } from "vitest";
import { StudioTransportError, createCloudStudioTransport, createStudioRuntime, type StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import type { Workspace, StudioJob } from "@pressmake/cloud-contract";
import { createMockDomEnvironment } from "./dom-harness.js";
import { mountCreateWorkbench } from "../../src/create/workbench-view.js";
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
