import { creationFlow } from "./creation-flow.js";
import { validateEditableTitle } from "@pressmake/cloud-contract";
import { StudioTransportError } from "@pressmake/studio-ui/runtime";
import { button, node, workspaceView, visible } from "./workspace-view.js";
import { currentMoment, describeMoment, comparedMoment } from "./play-moment.js";
import { stageHost } from "./stage-host.js";
import { messageList } from "./message-list.js";
import { publishFlow } from "./publish-flow.js";
import {
  STUDIO_MODEL_PRESETS,
  describeModelChoice,
  type StudioRuntimeController,
  type StudioRuntimeSnapshot,
} from "@pressmake/studio-ui/runtime";
import {
  createCreateTranslator,
  effortLabels,
  englishEffortLabels,
  providerLabels,
  usageLabels,
  shouldSubmitCreateComposerKeydown,
  type CreateMessageBundle,
  type CreateMessageKey,
  type CreateTranslator,
  type StudioLocale,
} from "./i18n.js";
import { CREATE_STUDIO_CSS } from "./styles.js";
import { OFFICIAL_STUDIO_TEMPLATES, type OfficialStudioTemplate } from "./templates.js";

export interface MountCreateWorkbenchOptions {
  readonly root: HTMLElement;
  readonly projectId?: string;
  readonly templateId?: string;
  readonly remixReleaseId?: string;
  readonly loginTo?: string;
  readonly onCreated?: (projectId: string) => void;
  readonly onAccessLost?: () => void;
  readonly runtime: StudioRuntimeController;
  readonly usePreviewMount?: boolean;
  readonly document?: Document;
  readonly locale?: StudioLocale;
  readonly localeOverrides?: Readonly<Partial<Record<StudioLocale, CreateMessageBundle>>>;
  readonly templates?: readonly OfficialStudioTemplate[];
  readonly playFeedHref?: string;
  readonly initialPrompt?: string;
  readonly onNavigate?: (href: string) => void;
}

export interface CreateWorkbenchHandle {
  readonly runtime: StudioRuntimeController;
  getLocale(): StudioLocale;
  setLocale(locale: StudioLocale): void;
  render(): void;
  dispose(): void;
}

function activeQuestion(s: StudioRuntimeSnapshot): string {
  const decision = s.workspace?.activeJob, live = s.activeJob;
  if (decision?.status !== "waiting" || decision.stage !== "waiting_decision" || !decision.question) return "";
  // The stream and the workspace can advance independently between refreshes.
  if (live && (live.jobId !== decision.jobId || live.lastSeq !== decision.lastSeq ||
    live.status !== decision.status || live.stage !== decision.stage || live.streamMode === "reconnecting")) return "";
  return decision.question;
}

function progressLabel(job: NonNullable<StudioRuntimeSnapshot["activeJob"]>): CreateMessageKey {
  switch (job.status) {
    case "succeeded":
      return "progress.succeeded";
    case "failed":
      return "progress.failed";
    case "cancelled":
      return "progress.cancelled";
  }
  if (job.streamMode === "reconnecting") return "progress.reconnecting";
  switch (job.stage) {
    case "pending_reconciliation":
      return "progress.reconciliation";
    case "waiting_decision":
      return "progress.decision";
    case "review":
      return "progress.review";
    case "waiting_media":
      return "progress.media";
    case "build":
    case "building":
      return "progress.building";
    case "checking":
    case "waiting_playtest":
      return "progress.testing";
  }
  if (job.status === "waiting") return "progress.waiting";
  return job.status === "queued" ? "progress.queued" : "progress.running";
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function ensureStylesheetInjected(doc: Document, root: HTMLElement): void {
  const head = doc.head;
  const host = head ?? root;
  if (typeof host.querySelector === "function" && host.querySelector('style[data-voxa-create-style="1"]')) {
    return;
  }
  const style = doc.createElement("style");
  style.setAttribute("data-voxa-create-style", "1");
  style.textContent = CREATE_STUDIO_CSS;
  host.appendChild(style);
}

export function mountCreateWorkbench(options: MountCreateWorkbenchOptions): CreateWorkbenchHandle {
  const doc = options.document ?? options.root.ownerDocument ?? globalThis.document;
  if (!doc) {
    throw new Error("A DOM Document is required to mount the Web Studio workbench");
  }
  const { root, runtime } = options;
  const templates = options.templates ?? OFFICIAL_STUDIO_TEMPLATES;
  const playFeedHref = options.playFeedHref ?? "/play";

  let locale: StudioLocale = options.locale ?? "zh-CN";
  let translator: CreateTranslator = createCreateTranslator(locale, options.localeOverrides);
  let selectedEngine: "phaser-2d" | "three-3d" = runtime.getSnapshot().engine;
  let modelPopoverOpen = false,
    disposed = false,
    imeComposing = false,
    writing = false;
  const session = runtime.session,
    win = doc.defaultView;
  const tr = () => translator;
  const navigate = options.onNavigate ?? ((href) => win?.location.assign(href));
  ensureStylesheetInjected(doc, root);
  clearElement(root);
  const shell = node(doc, "div", "vs-shell");
  shell.setAttribute("data-testid", "studio-workbench");
  const workspace = node(doc, "div", "vs-workspace"),
    chat = node(doc, "section", "vs-chat"),
    stream = node(doc, "div", "vs-stream");
  stream.setAttribute("data-testid", "studio-stream");
  const slot = doc.getElementById?.("vg-context"),
    end = doc.getElementById?.("vg-actions");
  const left = node(doc, "div", "vs-left"),
    actions = node(doc, "div", "vs-actions");
  const fallback = node(doc, "header", "vs-fallback");
  const localeBtn = button(
    doc,
    "",
    () => setLocale(locale === "en-US" ? "zh-CN" : "en-US"),
    "vs-btn",
    "locale-toggle-btn",
  );
  const playFeedLink = createEl(doc, "a", { "data-testid": "play-feed-link", href: playFeedHref });
  if (slot && end) {
    slot.appendChild(left);
    end.appendChild(actions);
  } else {
    for (const el of [left, playFeedLink, localeBtn, actions]) fallback.appendChild(el);
    shell.appendChild(fallback);
  }
  const titleInput = createEl(doc, "input", {
    class: "vs-title-input",
    "data-testid": "studio-title-input",
    type: "text",
    maxlength: "80",
  });
  const version = node(doc, "span", "vs-meta");
  const headline = node(doc, "h1"),
    remixBannerSlot = node(doc, "div"),
    notice = node(doc, "p", "vs-notice"),
    banner = node(doc, "div", "vs-notice vs-draft");
  banner.setAttribute("role", "status");
  notice.setAttribute("role", "status");
  const messages = node(doc, "div", "vs-messages"),
    progress = node(doc, "div", "vs-progress");
  const stageLabel = createEl(doc, "span", { "data-testid": "progress-stage" });
  const question = node(doc, "p", "vs-question");
  question.setAttribute("role", "status");
  const usage = createEl(doc, "span", { "data-testid": "usage-readout" });
  let cancelling: string | undefined;
  const cancel = button(doc, "", async () => {
    const id = runtime.getSnapshot().activeJob?.jobId;
    if (!id || cancelling === id) return;
    cancelling = id;
    syncControls();
    try {
      await runtime.cancelActiveJob();
    } catch (error) {
      if (runtime.getSnapshot().activeJob?.jobId === id) report(error);
    } finally {
      if (cancelling === id) cancelling = undefined;
      if (!disposed) syncControls();
    }
  }, "vs-stop", "cancel-job-btn");
  for (const el of [stageLabel, usage, cancel]) progress.appendChild(el);
  const logsToggleBtn = button(doc, "", () => runtime.toggleTechnicalLogs(), "vs-muted", "technical-logs-toggle");
  const logsPanel = createEl(doc, "pre", { "data-testid": "technical-logs-panel" });
  const composer = node(doc, "form", "vs-composer");
  composer.setAttribute("data-testid", "studio-composer");
  const composerInput = createEl(doc, "textarea", { rows: "3", "data-testid": "composer-input" });
  composerInput.value = options.initialPrompt ?? "";
  const composerBar = node(doc, "div", "vs-bar"),
    engines = node(doc, "div", "vs-engines");
  const engine3d = button(doc, "3D", () => { engine("three-3d"); flow.changed(); }, "vs-btn", "engine-3d-btn");
  const engine2d = button(doc, "2D", () => { engine("phaser-2d"); flow.changed(); }, "vs-btn", "engine-2d-btn");
  engines.appendChild(engine3d);
  engines.appendChild(engine2d);
  function engine(id: typeof selectedEngine) {
    selectedEngine = id;
    engine3d.setAttribute("aria-pressed", String(id === "three-3d"));
    engine2d.setAttribute("aria-pressed", String(id === "phaser-2d"));
  }
  engine(runtime.getSnapshot().remixProvenance?.engine ?? templates.find((t) => t.templateId === options.templateId)?.engine ?? "three-3d");
  const modelPopover = node(doc, "div", "vs-popover");
  modelPopover.setAttribute("data-testid", "model-popover");
  const modelBtn = button(
    doc,
    "",
    () => {
      if (modelPopoverOpen) return closeModelPopover();
      modelPopoverOpen = true;
      doc.addEventListener("click", dismiss);
      doc.addEventListener("keydown", dismiss);
      workspace.addEventListener("scroll", positionModelPopover);
      win?.addEventListener("resize", positionModelPopover);
      win?.addEventListener("scroll", positionModelPopover);
      win?.visualViewport?.addEventListener("resize", positionModelPopover);
      win?.visualViewport?.addEventListener("scroll", positionModelPopover);
      renderModelPopover(runtime.getSnapshot());
      modelPopover.scrollTop = 0;
    },
    "vs-model-btn",
    "model-selector-btn",
  );
  const sendBtn = createEl(doc, "button", {
    type: "submit",
    class: "vs-primary",
    "data-testid": "composer-submit",
  });
  for (const el of [engines, modelBtn, sendBtn]) composerBar.appendChild(el);
  const returnToDraft = button(doc, "", () => {
    const rev = runtime.getSnapshot().draftRevision;
    if (rev) { closeComparison(); void preview(rev); }
  }, "vs-muted", "return-to-draft");
  composer.appendChild(returnToDraft);
  const momentChip = node(doc, "div", "vs-moment");
  momentChip.setAttribute("role", "status");
  const momentText = node(doc, "span");
  const repoint = button(doc, "", () => { views.play(); stage.layer.choose(); });
  const remove = button(doc, "×", () => { stage.layer.clear(); flow.attach(); }, "vs-btn", "remove-moment");
  for (const el of [momentText, repoint, remove]) momentChip.appendChild(el);
  composer.appendChild(momentChip);
  composer.appendChild(composerInput);
  composer.appendChild(composerBar);
  const stageWrap = createEl(doc, "section", { class: "vs-stage", "data-testid": "stage-frame-wrap" });
  const compareSlot = node(doc, "div", "vs-compare");
  stageWrap.appendChild(compareSlot);
  const problem = node(doc, "div", "vs-problem");
  for (const el of [remixBannerSlot, messages, problem, question, progress, logsToggleBtn, logsPanel]) stream.appendChild(el);
  for (const el of [headline, stream, notice, banner, composer]) chat.appendChild(el);
  workspace.appendChild(chat);
  workspace.appendChild(stageWrap);
  shell.appendChild(workspace);
  shell.appendChild(modelPopover);
  root.appendChild(shell);

  const accessLost = (expired = false) => {
    if (disposed) return;

    dispose();
    if (expired && options.onNavigate) options.onNavigate(runtime.getSnapshot().projectId
      ? "/create/" + runtime.getSnapshot().projectId : loginTo);
    else if (options.onAccessLost) options.onAccessLost();
    else root.textContent = translator.t("home.access");
  };
  function report(e: unknown) {
    if (disposed) return;
    if (e instanceof StudioTransportError && [401, 403].includes(e.status)) {
      accessLost(e.status === 401);
      return;
    }
    if (flow.uncertain) {
      notice.textContent = flow.lookupOnly ? "" : translator.t("draft.uncertain");
      flow.render();
      return;
    }
    notice.textContent = translator.t(
      e instanceof StudioTransportError && e.status === 409 ? "draft.conflict" : "home.error",
    );
    const s = runtime.getSnapshot();
    const initialLoad = options.projectId && !s.workspace;
    if (initialLoad || (s.workspace?.preview && !s.activePreview)) {
      notice.appendChild(button(doc, translator.t("home.retry"), () => {
        notice.textContent = "";
        if (initialLoad) void views.refresh();
        else void runtime.refreshWorkspace();
      }));
    }
  }
  const loginTo = options.loginTo ?? (options.projectId ? "/create/" + options.projectId : "/create");
  const flow = creationFlow({
    ...options, templates, loginTo, input: composerInput, banner, notice, tr, run, report,
    engine: () => selectedEngine, select: engine,
    sync: syncControls, refresh: () => views.refresh(),
    currentMoment: m => currentMoment(runtime.getSnapshot(), m),
    beforeEdit: () => {
      const s = runtime.getSnapshot();
      if (s.activePreview && !timeline.hasCapture(s.activePreview.revision)) void stage.captureCover().catch(() => {});
    },
  });
  const views = workspaceView({
    root,
    preview,
    shell,
    workspace,
    left,
    actions,
    runtime,
    tr,
    templates,
    identify: flow.identify,
    saveLogin: flow.saveLogin,
    logout: flow.logout,
    forget: flow.forget,
    navigate,
    loginTo,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    onAccessLost: accessLost,
    report,
    start: flow.selectTemplate,
  });
  const chatTab = Array.from(shell.querySelector(".vs-tabs")!.querySelectorAll("button"))
    .find(tab => tab.hasAttribute("aria-pressed"));
  left.appendChild(titleInput);
  left.appendChild(version);
  if (!flow.remix) chat.appendChild(views.gallery);
  async function run(fn: () => Promise<unknown>) {
    if (writing || disposed || !views.allow()) return false;
    if (root.getAttribute("data-models-unavailable") === "1") {
      notice.textContent = translator.t("model.unavailableTitle");
      return false;
    }
    writing = true;
    notice.textContent = "";
    syncControls();
    try {
      await fn();
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally {
      writing = false;
      render();
    }
  }
  async function repair(id: string, revision: number) {
    const s = runtime.getSnapshot();
    if (!session || !s.projectId || revision !== s.draftRevision || s.activeJob) {
      notice.textContent = translator.t("draft.conflict");
      return;
    }
    await run(async () => {
      await session.transport.submitRepair(
        s.projectId!,
        revision,
        id,
        crypto.randomUUID(),
        session.signal,
        s.modelChoice,
      );
      problem.textContent = "";
      await runtime.refreshWorkspace();
    });
  }
  let previewEpoch = 0;
  function beginPreviewAction() {
    runtime.invalidatePreviewRequest();
    return ++previewEpoch;
  }
  async function preview(rev: number) {
    const record = runtime.getSnapshot().revisions[rev];
    if (!record?.buildId) {
      notice.textContent = translator.t("stage.noPair");
      return;
    }
    const requested = beginPreviewAction();
    views.play();
    const current = () => {
      const live = runtime.getSnapshot().activePreview;
      return live && live.build.buildId === record.buildId && Date.parse(live.expiresAt) > Date.now();
    };
    if (current()) return;
    await stage.captureCover().catch(() => {});
    if (disposed || requested !== previewEpoch || current()) return;
    if (!timeline.hasCapture(rev)) stage.captureOnReady(record.buildId);
    await runtime.mountOrQueuePreview(record.buildId, rev, session?.signal, { forceSwap: true }).catch((error) => {
      if (requested === previewEpoch) report(error);
    });
  }
  function select(op: "restore" | "keep", rev: number, s = runtime.getSnapshot()) {
    if (!session || !s.projectId || !s.draftRevision) return;
    // Keep against the snapshot the owner compared, even if a later edit has already arrived.
    const guard = op === "keep" ? s.workspace?.revisions.items.find(item => item.revision === rev)?.keepGuard : undefined;
    if (op === "keep" && !guard) {
      notice.textContent = translator.t("publish.conflict");
      return;
    }
    void run(async () => {
      beginPreviewAction();
      await session.transport.selectRevision(
        s.projectId!,
        op,
        s.draftRevision!,
        rev,
        crypto.randomUUID(),
        session.signal,
        guard,
      );
      closeComparison();
      await runtime.refreshWorkspace();
      const current = runtime.getSnapshot();
      if (op === "keep" && current.bestRevisionId === rev && current.activePreview?.revision !== rev) await preview(rev);
    });
  }
  let dock: { snapshot: StudioRuntimeSnapshot; before: number; after: number } | undefined;
  function closeComparison() {
    dock = undefined;
    stage.layer.clear();
    compareSlot.textContent = "";
  }
  function syncComparison() {
    const active = runtime.getSnapshot().activePreview;
    if (dock && active && [dock.before, dock.after].includes(active.revision) &&
        dock.snapshot.revisions[active.revision]?.buildId === active.build.buildId) {
      const data = comparedMoment(dock.snapshot, dock.before, dock.after);
      if (data) stage.layer.show(data);
    }
    for (const item of Array.from(compareSlot.querySelectorAll<HTMLButtonElement>("[data-preview-revision]"))) {
      item.setAttribute("aria-pressed", String(item.getAttribute("data-preview-revision") === String(active?.revision)));
    }
  }
  function renderDock() {
    if (!dock) return;
    const { before, after, snapshot } = dock;
    const { t } = translator;
    compareSlot.textContent = "";
    if (!before || !after || !snapshot.revisions[before]?.buildId || !snapshot.revisions[after]?.buildId) {
      compareSlot.appendChild(node(doc, "span", "", t("stage.noPair")));
    } else {
      for (const rev of [before, after]) {
        const item = button(doc, "v" + rev, () => void preview(rev));
        item.setAttribute("data-preview-revision", String(rev));
        compareSlot.appendChild(item);
      }
      const keep = button(doc, t("compare.keepCandidate", { rev: after }), () => select("keep", after, snapshot));
      keep.setAttribute("data-keep", "");
      compareSlot.appendChild(keep);
      compareSlot.appendChild(button(doc, t("stage.restore", { rev: before }), () => select("restore", before, snapshot)));
      syncComparison();
    }
    const close = button(doc, "×", closeComparison);
    close.setAttribute("aria-label", t("compare.close"));
    compareSlot.appendChild(close);
  }
  function compare(before?: number, after?: number) {
    const snapshot = runtime.getSnapshot();
    const next = after ?? snapshot.draftRevision ?? 0;
    const prior = before ?? snapshot.revisions[next]?.parentRevision ?? 0;
    dock = { snapshot, before: prior, after: next };
    renderDock();
    if (snapshot.revisions[prior]?.buildId && snapshot.revisions[next]?.buildId) void preview(next);
    else views.play();
  }
  const stage = stageHost(
    stageWrap,
    runtime,
    !!options.usePreviewMount,
    tr,
    compare,
    report,
    async (fault) => {
      const checked = runtime.diagnostics.acceptRuntimeFault(fault);
      if (!session || !checked) return;
      problem.textContent = translator.t("stage.issue");
      try {
        const id = await session.transport.saveRuntimeFault(checked, session.signal);
        if (disposed || runtime.getSnapshot().activePreview?.mount.identity.mountId !== fault.mountId) return;
        problem.appendChild(node(doc, "small", "", translator.t("stage.cost")));
        problem.appendChild(button(doc, translator.t("stage.fix"), () => repair(id, fault.revision), "vs-primary"));
      } catch (e) {
        report(e);
      }
    },
    moment => {
      flow.attach(moment);
      if (flow.moment !== moment) return;
      if (doc.fullscreenElement) void doc.exitFullscreen().catch(report);
      stageWrap.classList.remove("vs-expanded");
      views.chat();
      composerInput.focus();
    },
    (rev, buildId, blob) => timeline.capture(rev, buildId, blob),
    () => {
      const s = runtime.getSnapshot();
      if (disposed || s.activePreview || !activeQuestion(s)) return;
      views.chat();
      question.scrollIntoView?.({ block: "nearest" });
      composerInput.focus();
    },
  );
  const timeline = messageList(messages, stream, tr, {
    preview,
    restore: (rev) => select("restore", rev),
    repair,
    compare,
    more: () => {
      const s = runtime.getSnapshot(),
        beforeMessageId = s.workspace?.messages.nextCursor;
      if (s.projectId && beforeMessageId) void runtime.hydrate(s.projectId, { beforeMessageId }).catch(report);
    },
  });
  const publish = publishFlow(shell, runtime, tr, stage.captureCover, repair, navigate);
  const publishBtn = button(doc, "", publish.open, "vs-publish-btn", "publish-btn");
  actions.appendChild(publishBtn);
  let dirty = false,
    saving = false,
    queuedTitle: string | undefined,
    composing = false,
    editVersion = 0;
  function beginTitle() {
    if (!dirty) editVersion = runtime.getSnapshot().workspace?.project.metadataVersion ?? 0;
    dirty = true;
  }
  titleInput.addEventListener("input", beginTitle);
  titleInput.addEventListener("compositionstart", () => {
    composing = true;
    beginTitle();
  });
  titleInput.addEventListener("compositionend", () => {
    composing = false;
  });
  async function commitTitle(): Promise<void> {
    if (disposed || composing || !dirty) return;
    if (saving) {
      queuedTitle = titleInput.value;
      return;
    }
    const checked = validateEditableTitle(titleInput.value);
    if (!checked.ok) {
      notice.textContent = translator.t("home.invalid");
      return;
    }
    saving = true;
    notice.textContent = translator.t("home.saving");
    let saved = false;
    try {
      await runtime.saveTitle(checked.title, editVersion);
      if (disposed) return;
      saved = true;
      if (!dirty) {
        titleInput.value = runtime.getSnapshot().title;
        return;
      }
      dirty = titleInput.value.trim() !== checked.title;
      if (!dirty) titleInput.value = checked.title;
      editVersion = runtime.getSnapshot().workspace?.project.metadataVersion ?? 0;
      notice.textContent = "";
    } catch (e) {
      if (disposed) return;
      if (e instanceof StudioTransportError && e.status === 409) {
        await runtime.refreshWorkspace();
        const s = runtime.getSnapshot();
        editVersion = s.workspace?.project.metadataVersion ?? 0;
        notice.textContent = translator.t("home.conflict", { title: s.title });
      } else report(e);
    } finally {
      const retry = saved && dirty && queuedTitle === titleInput.value;
      saving = false;
      queuedTitle = undefined;
      if (retry) void commitTitle();
    }
  }
  titleInput.addEventListener("blur", () => void commitTitle());
  titleInput.addEventListener("keydown", (e) => {
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (e.key === "Enter") void commitTitle();
    if (e.key === "Escape") {
      dirty = false;
      titleInput.value = runtime.getSnapshot().title;
      notice.textContent = "";
    }
  });
  function syncControls() {
    const s = runtime.getSnapshot();
    const job = s.activeJob ?? s.workspace?.activeJob;
    const busy = !!job && ["queued", "running", "waiting"].includes(job.status);
    const locked = writing || flow.locked || (!!options.projectId && !s.projectId) || (!!session && !!s.projectId && !s.workspace);
    // A paused question needs an answer through this same composer.
    const answering = !!activeQuestion(s);
    cancel.disabled = !!cancelling && job?.jobId === cancelling;
    const retry = flow.retry;
    const label = translator.t(retry ? "draft.retry" : s.projectId ? "composer.send" : "entry.startButton");
    sendBtn.textContent = s.projectId && !retry ? "↑" : label;
    sendBtn.setAttribute("aria-label", label);
    sendBtn.setAttribute("data-retry", String(retry));
    const marked = flow.markedRevision;
    stage.layer.draft(flow.expired ? undefined : flow.moment?.observation);
    visible(returnToDraft, flow.differentVersion && !busy && !!composerInput.value.trim());
    if (flow.differentVersion) returnToDraft.textContent = translator.t("moment.switch", {rev: s.draftRevision!});
    visible(momentChip, !!marked);
    if (marked) {
      momentText.textContent = flow.moment && (!flow.expired || flow.uncertain)
        ? describeMoment(translator, marked, flow.moment.observation)
        : translator.t("moment.stale", {rev: marked});
      remove.disabled = repoint.disabled = writing || flow.uncertain;
      remove.setAttribute("aria-label", translator.t("moment.remove"));
      visible(repoint, !flow.expired && !flow.uncertain && !busy);
      repoint.textContent = translator.t("moment.repoint");
    }
    composerInput.setAttribute("placeholder", translator.t(answering ? "composer.answer" :
      marked ? "moment.prompt" : s.projectId ? "composer.placeholder" : "home.prompt"));
    const copy = remixBannerSlot.querySelector<HTMLButtonElement>('[data-testid="remix-fork-btn"]');
    if (copy) copy.disabled = locked || flow.uncertain;
    const decisionPending = s.workspace?.activeJob?.stage === "waiting_decision";
    sendBtn.disabled = locked || flow.differentVersion || cancel.disabled ||
      (!composerInput.value.trim() && !flow.template) || ((busy || decisionPending) && !answering);
    engine2d.disabled = engine3d.disabled = flow.template || flow.remix;
    publishBtn.disabled = locked || busy;
  }
  composerInput.addEventListener("input", () => {
    flow.typed();
    syncControls();
  });
  function handleSubmitPrompt() {
    syncControls();
    if (!sendBtn.disabled) flow.submit();
  }
  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    void handleSubmitPrompt();
  });
  composerInput.addEventListener("compositionstart", () => {
    imeComposing = true;
  });
  composerInput.addEventListener("compositionend", () => {
    imeComposing = false;
  });
  composerInput.addEventListener("keydown", (e) => {
    if (
      shouldSubmitCreateComposerKeydown({
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        imeComposing,
      })
    ) {
      e.preventDefault();
      void handleSubmitPrompt();
    }
  });
  function renderComparison(snap: StudioRuntimeSnapshot) {
    // Paired before/after comparison panel
    clearElement(compareSlot);
    const cmp = snap.comparison;
    if (cmp) {
      const panel = createEl(doc, "div", {
        class: "vs-compare-panel",
        "data-testid": "comparison-panel",
      });
      const header = createEl(doc, "div", { class: "vs-compare-header" });
      const titleWrap = createEl(doc, "div");
      titleWrap.appendChild(createEl(doc, "strong", {}, translator.t("compare.title")));
      const metaText =
        cmp.evaluation.sharedSeed && cmp.evaluation.sharedActionId && cmp.evaluation.sharedViewport
          ? translator.t("compare.meta", {
              seed: cmp.evaluation.sharedSeed,
              action: cmp.evaluation.sharedActionId,
              width: cmp.evaluation.sharedViewport.width,
              height: cmp.evaluation.sharedViewport.height,
            })
          : translator.t("compare.verdict.inconclusive");
      titleWrap.appendChild(createEl(doc, "div", { class: "vs-meta-strip" }, metaText));
      header.appendChild(titleWrap);

      const actionWrap = createEl(doc, "div", { class: "vs-remix-actions" });
      const keepCandBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn vs-btn-primary",
          type: "button",
          "data-testid": "compare-keep-candidate-btn",
        },
        translator.t("compare.keepCandidate", { rev: cmp.candidate.revision }),
      );
      keepCandBtn.addEventListener("click", () => {
        void run(() => runtime.keepCandidate());
      });
      const keepBestBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn",
          type: "button",
          "data-testid": "compare-keep-best-btn",
        },
        translator.t("compare.keepBest", { rev: cmp.baseline.revision }),
      );
      keepBestBtn.addEventListener("click", () => {
        void run(() => runtime.restoreBest());
      });
      actionWrap.appendChild(keepBestBtn);
      actionWrap.appendChild(keepCandBtn);
      header.appendChild(actionWrap);
      panel.appendChild(header);

      const verdictKey = `compare.verdict.${cmp.evaluation.verdict}` as const;
      panel.appendChild(
        createEl(
          doc,
          "div",
          { class: "vs-meta-strip", "data-testid": "compare-verdict" },
          translator.t(verdictKey),
        ),
      );

      const grid = createEl(doc, "div", { class: "vs-compare-grid" });
      for (const side of [cmp.baseline, cmp.candidate]) {
        const col = createEl(doc, "div", {
          class: "vs-compare-side",
          "data-testid": `compare-side-${side.label}`,
        });
        col.appendChild(
          createEl(
            doc,
            "strong",
            {},
            side.label === "baseline"
              ? translator.t("compare.baseline", { rev: side.revision })
              : translator.t("compare.candidate", { rev: side.revision }),
          ),
        );
        col.appendChild(
          createEl(
            doc,
            "span",
            { class: "vs-template-desc" },
            translator.t("compare.frameCount", { count: side.frames.length }),
          ),
        );
        grid.appendChild(col);
      }
      panel.appendChild(grid);
      compareSlot.appendChild(panel);
    }
  }

  function closeModelPopover() {
    if (!modelPopoverOpen) return;
    modelPopoverOpen = false;
    visible(modelPopover, false);
    modelBtn.setAttribute("aria-expanded", "false");
    doc.removeEventListener("click", dismiss);
    doc.removeEventListener("keydown", dismiss);
    workspace.removeEventListener("scroll", positionModelPopover);
    win?.removeEventListener("resize", positionModelPopover);
    win?.removeEventListener("scroll", positionModelPopover);
    win?.visualViewport?.removeEventListener("resize", positionModelPopover);
    win?.visualViewport?.removeEventListener("scroll", positionModelPopover);
  }

  function dismiss(e: Event) {
    if (e.type === "keydown") {
      if ((e as KeyboardEvent).key !== "Escape") return;
      closeModelPopover();
      modelBtn.focus({ preventScroll: true });
    } else if (e.target !== modelBtn && !modelPopover.contains(e.target as Node)) {
      closeModelPopover();
    }
  }

  function positionModelPopover() {
    if (!modelPopoverOpen || !win) return;
    const rect = modelBtn.getBoundingClientRect(), clip = workspace.getBoundingClientRect();
    const viewport = win.visualViewport;
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? win.innerWidth);
    const bottom = top + (viewport?.height ?? win.innerHeight);
    if (rect.bottom <= Math.max(top, clip.top) || rect.top >= Math.min(bottom, clip.bottom) ||
        rect.right <= Math.max(left, clip.left) || rect.left >= Math.min(right, clip.right)) {
      closeModelPopover();
      return;
    }
    const margin = 8, gap = 6;
    const above = rect.top - gap - top - margin, below = bottom - margin - rect.bottom - gap;
    if (Math.max(above, below) < 44 || right - left < 2 * margin + 44) {
      closeModelPopover();
      return;
    }
    modelPopover.style.maxWidth = right - left - 2 * margin + "px";
    // Measure the full list even when the previous orientation constrained its height.
    const openAbove = below < modelPopover.scrollHeight && above > below;
    modelPopover.style.maxHeight = (openAbove ? above : below) + "px";
    const menu = modelPopover.getBoundingClientRect();
    modelPopover.style.left = Math.max(left + margin, Math.min(rect.left, right - margin - menu.width)) + "px";
    modelPopover.style.top = (openAbove ? rect.top - gap - menu.height : rect.bottom + gap) + "px";
  }

  function renderModelPopover(snap: StudioRuntimeSnapshot): void {
    const described = describeModelChoice(snap.modelChoice);
    const labels = locale === "zh-CN" ? effortLabels : englishEffortLabels;
    const effortName = (value: string) => labels[value] ?? value;
    modelBtn.textContent =
      (snap.modelChoice.mode === "auto" ? translator.t("model.auto") : described.title) +
      " · " +
      effortName(snap.modelChoice.effort) +
      "  ⌄";
    modelBtn.setAttribute("aria-expanded", String(modelPopoverOpen));
    if (!modelPopoverOpen) {
      modelPopover.setAttribute("hidden", "");
      return;
    }
    modelPopover.removeAttribute("hidden");
    clearElement(modelPopover);

    let efforts: readonly string[] = [];
    for (const preset of STUDIO_MODEL_PRESETS) {
      const selected =
        (preset.choice.mode === "auto" && snap.modelChoice.mode === "auto") ||
        (preset.choice.mode === "explicit" &&
          snap.modelChoice.mode === "explicit" &&
          preset.choice.provider === snap.modelChoice.provider &&
          preset.choice.model === snap.modelChoice.model);
      if (selected) efforts = preset.supportedEfforts;
      const available = runtime.checkModelChoice(preset.choice).ok;
      const optBtn = createEl(doc, "button", {
        class: "vs-model-option",
        type: "button",
        role: "option",
        "aria-selected": String(selected),
        "data-testid": `model-option-${preset.id}`,
      });
      optBtn.appendChild(
        createEl(doc, "strong", {}, preset.provider === "auto" ? translator.t("model.auto") : preset.label),
      );
      optBtn.disabled = !available;
      optBtn.appendChild(
        createEl(
          doc,
          "span",
          { class: "vs-template-desc" },
          available
            ? locale === "zh-CN"
              ? (providerLabels[preset.provider] ?? preset.summary)
              : preset.summary
            : translator.t("model.unavailableTitle"),
        ),
      );
      optBtn.addEventListener("click", () => {
        if (!available) return;
        closeModelPopover();
        if (!selected || flow.choosingModel) {
          runtime.setModelChoice(preset.choice);
          flow.modelSelected();
        }
        syncControls();
      });
      modelPopover.appendChild(optBtn);
    }
    const heading = translator.t("model.effortLabel");
    modelPopover.appendChild(node(doc, "h2", "vs-effort-heading", heading));
    const row = createEl(doc, "div", {
      class: "vs-model-efforts",
      role: "group",
      "aria-label": heading,
    });
    for (const effort of efforts) {
      const choice = { ...snap.modelChoice, effort };
      const button = createEl(
        doc,
        "button",
        {
          class: "vs-btn",
          type: "button",
          "aria-pressed": String(effort === snap.modelChoice.effort),
          "data-testid": `model-effort-${effort}`,
        },
        effortName(effort),
      );
      button.disabled = !runtime.checkModelChoice(choice).ok;
      button.addEventListener("click", () => {
        if (button.disabled) return;
        closeModelPopover();
        runtime.setModelChoice(choice);
        flow.modelSelected();
        syncControls();
      });
      row.appendChild(button);
    }
    modelPopover.appendChild(row);
    positionModelPopover();
  }

  function renderRemixBanner(snap: StudioRuntimeSnapshot): void {
    clearElement(remixBannerSlot);
    const prov = snap.remixProvenance;
    if (!prov) return;

    const banner = createEl(doc, "div", { class: "vs-remix-banner", "data-testid": "remix-banner" });
    banner.appendChild(createEl(doc, "span", { class: "vs-remix-heading" }, translator.t("remix.bannerTitle")));
    const sourceLine = prov.attribution
      ? translator.t("remix.attribution", { title: prov.title, author: prov.attribution })
      : translator.t("remix.attributionAnonymous", { title: prov.title });
    banner.appendChild(
      createEl(doc, "div", { class: "vs-remix-source", "data-testid": "remix-attribution" }, sourceLine),
    );

    const actions = createEl(doc, "div", { class: "vs-remix-actions" });
    if (snap.remixForkStatus === "ready" || snap.remixForkStatus === "failed") {
      banner.appendChild(createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.readOnlyHint")));
      const forkBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn vs-btn-primary",
          type: "button",
          "data-testid": "remix-fork-btn",
        },
        translator.t("remix.startCopy"),
      );
      forkBtn.addEventListener("click", () => {
        flow.submit("fork");
      });
      actions.appendChild(forkBtn);
    } else if (snap.remixForkStatus === "forking") {
      banner.appendChild(createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.startingCopy")));
    } else if (snap.remixForkStatus === "forked") {
      banner.appendChild(createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.forkedReady")));
      const starterBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn",
          type: "button",
          "data-testid": "remix-starter-btn",
        },
        translator.t("remix.tryStarter"),
      );
      starterBtn.addEventListener("click", () => {
        if (composerInput.value.trim()) { composerInput.focus(); return; }
        composerInput.value = prov.contextualPromptStarter;
        flow.changed();
        void handleSubmitPrompt();
      });
      actions.appendChild(starterBtn);
    } else if (snap.remixForkStatus === "unavailable") {
      banner.appendChild(createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.unavailable")));
    }
    if (actions.childNodes.length > 0) {
      banner.appendChild(actions);
    }
    remixBannerSlot.appendChild(banner);
  }

  let previous: StudioRuntimeSnapshot | undefined, oldLocale: StudioLocale | undefined;
  function setLocale(next: StudioLocale) {
    locale = next;
    translator = createCreateTranslator(locale, options.localeOverrides);
    render();
  }
  function render() {
    if (disposed) return;
    const s = runtime.getSnapshot(),
      prev = previous,
      changed = oldLocale !== locale;
    previous = s;
    oldLocale = locale;
    const { t } = translator;
    const project = !!(s.projectId || options.projectId);
    if (s.notice?.code === "ACCESS_LOST") {
      accessLost();
      return;
    }
    if (s.notice && prev?.notice !== s.notice) {
      notice.textContent = t("home.error");
      notice.appendChild(
        button(doc, t("home.recover"), () => {
          runtime.clearNotice();
          notice.textContent = "";
          void runtime.refreshWorkspace();
        }),
      );
    }
    if (
      s.workspace !== prev?.workspace &&
      s.workspace &&
      prev?.workspace &&
      (s.workspace.project.updatedAt !== prev.workspace.project.updatedAt || (prev.activeJob && !s.activeJob))
    ) {
      void views.refresh();
      win?.dispatchEvent(new Event("vg-refresh"));
    }
    if (prev?.projectId !== s.projectId && s.projectId && !options.projectId) {
      flow.accepted(s.projectId);
      options.onCreated?.(s.projectId);
    }
    if (changed || prev?.workspace !== s.workspace || prev?.projectId !== s.projectId) {
      views.sync();
      visible(headline, !project && !s.remixProvenance);
      visible(engines, !project && !flow.remix);
      visible(titleInput, project);
      visible(version, project && (!session || !!s.workspace));
      visible(publishBtn, project);
      titleInput.disabled = !!session && !s.workspace;
      publishBtn.textContent = t("nav.publish");
    }
    if (changed) {
      shell.setAttribute("lang", locale);
      shell.setAttribute("data-locale", locale);
      localeBtn.textContent = translator.t("nav.otherLanguage");
      playFeedLink.textContent = t("nav.playFeed");
      headline.textContent = t("entry.headline");
      titleInput.setAttribute("aria-label", t("title.editHint"));
      cancel.textContent = t("progress.cancel");
      if (prev) views.translate();
      flow.render();
      stage.localize();
      publish.update();
    }
    visible(titleInput, project || (writing && s.titleSource === "auto"));
    if (!dirty && !composing && doc.activeElement !== titleInput && prev?.title !== s.title)
      titleInput.value = s.title;
    titleInput.placeholder = t("title.placeholder");
    const current = s.activePreview?.revision ?? s.draftRevision;
    if (
      changed ||
      prev?.activePreview !== s.activePreview ||
      prev?.draftRevision !== s.draftRevision ||
      prev?.engine !== s.engine
    )
      version.textContent = (current ? "v" + current + " · " : "") + (s.engine === "three-3d" ? "3D" : "2D");
    if (changed || prev?.modelChoice !== s.modelChoice) renderModelPopover(s);
    if (changed || prev?.remixForkStatus !== s.remixForkStatus || prev?.remixProvenance !== s.remixProvenance)
      renderRemixBanner(s);
    const job = s.activeJob;
    const busy = !!job && ["queued", "running", "waiting"].includes(job.status);
    const messagesChanged = changed || prev?.messages !== s.messages || prev?.workspace !== s.workspace ||
      prev?.activePreview !== s.activePreview || prev?.activeJob?.jobId !== job?.jobId;
    const prompt = activeQuestion(s);
    const progressText = prompt ? t("progress.decision") : job ? t(progressLabel(job)) : "";
    const progressChanged = changed || prev?.activeJob?.jobId !== job?.jobId ||
      prev?.activeJob?.stage !== job?.stage || (prev && activeQuestion(prev) !== prompt) ||
      prev?.activeJob?.status !== job?.status || prev?.activeJob?.streamMode !== job?.streamMode ||
      prev?.workspace !== s.workspace;
    // A job can attach after its messages have rendered. Measure before the
    // progress row and log toggle push Stop below the visible area.
    const tailChanged = progressChanged || !!prev?.technicalLogs.length !== !!s.technicalLogs.length ||
      prev?.usageByUnit !== s.usageByUnit;
    const follow = (messagesChanged || tailChanged) && !s.userInputActive && timeline.nearBottom();
    syncControls();
    if (dock && changed) renderDock();

    if (progressChanged) {
      stageLabel.textContent = progressText;
      visible(cancel, busy);
      question.textContent = prompt;
      visible(question, !!prompt);
      if (prev?.workspace !== s.workspace) flow.render();
    }
    if (changed || prev?.usageByUnit !== s.usageByUnit) {
      usage.textContent = Object.entries(s.usageByUnit)
        .map(
          ([k, v]) =>
            translator.formatNumber(v) + " " + (locale === "zh-CN" ? (usageLabels[k] ?? t("progress.usageLabel")) : k),
        )
        .join(" · ");
    }
    if (changed || prev?.technicalLogs !== s.technicalLogs || prev?.logsExpanded !== s.logsExpanded) {
      visible(logsToggleBtn, s.technicalLogs.length > 0);
      logsToggleBtn.textContent = s.logsExpanded
        ? t("logs.toggleHide")
        : t("logs.toggleShow", { count: s.technicalLogs.length });
      logsToggleBtn.setAttribute("aria-expanded", String(s.logsExpanded));
      visible(logsPanel, s.logsExpanded);
      if (s.logsExpanded)
        logsPanel.textContent =
          s.technicalLogs.map((l) => "[seq " + l.seq + "] " + l.jobId + " " + l.detail).join("\n") ||
          t("logs.empty");
    }
    if (messagesChanged) timeline.update(s, follow);
    else if (tailChanged) timeline.followTail(follow);
    if (progressChanged || prev?.activePreview !== s.activePreview || prev?.pendingPreview !== s.pendingPreview) {
      if (prev?.activePreview !== s.activePreview) problem.textContent = "";
      if (prompt && s.activePreview) chatTab?.setAttribute("aria-description", t("progress.decision"));
      else chatTab?.removeAttribute("aria-description");
      stage.update(s, busy || prompt ? progressText : "", prompt);
      if (dock && prev?.activePreview !== s.activePreview) syncComparison();
    }
    if (s.comparison !== prev?.comparison || (changed && s.comparison)) {
      if (s.comparison) dock = undefined;
      if (!dock) renderComparison(s);
    }
  }
  const onVisibility = () => {
    runtime.setDocumentVisible(!doc.hidden);
    if (!doc.hidden && session) {
      void runtime.refreshWorkspace();
      void views.refresh();
    }
  };
  const onLanguage = (e: Event) => setLocale((e as CustomEvent).detail);
  doc.addEventListener("visibilitychange", onVisibility);
  win?.addEventListener("vg-locale", onLanguage);
  runtime.setDocumentVisible(!doc.hidden);
  const unsubscribe = runtime.subscribe(render);
  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    views.dispose();
    stage.dispose();
    timeline.dispose();
    publish.dispose();
    win?.removeEventListener("vg-locale", onLanguage);
    doc.removeEventListener("visibilitychange", onVisibility);
    closeModelPopover();
    for (const el of [left, actions, shell]) el.parentNode?.removeChild(el);
    runtime.dispose();
  }
  render();
  return { runtime, getLocale: () => locale, setLocale, render, dispose };
}
