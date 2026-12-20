import { WEB_STUDIO_ROUTES } from "@pressmake/cloud-contract";
import {
  STUDIO_MODEL_PRESETS,
  describeModelChoice,
  type StudioRuntimeController,
  type StudioRuntimeSnapshot,
} from "@pressmake/studio-ui/runtime";
import {
  createCreateTranslator,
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

function progressLabel(job: NonNullable<StudioRuntimeSnapshot["activeJob"]>): CreateMessageKey {
  switch (job.status) {
    case "succeeded": return "progress.succeeded";
    case "failed": return "progress.failed";
    case "cancelled": return "progress.cancelled";
  }
  switch (job.stage) {
    case "pending_reconciliation": return "progress.reconciliation";
    case "waiting_decision": return "progress.decision";
    case "waiting_media": return "progress.media";
    case "build": case "building": return "progress.building";
    case "checking": case "waiting_playtest": return "progress.testing";
  }
  if (job.status === "waiting") return "progress.waiting";
  if (job.streamMode === "reconnecting") return "progress.reconnecting";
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

  let locale: StudioLocale = options.locale ?? "en-US";
  let translator: CreateTranslator = createCreateTranslator(locale, options.localeOverrides);
  let selectedEngine: "phaser-2d" | "three-3d" = runtime.getSnapshot().engine;
  let modelPopoverOpen = false;
  let publishPopoverOpen = false;
  let imeComposing = false;
  let mountedIframeKey: string | null = null;
  let disposed = false;

  ensureStylesheetInjected(doc, root);
  clearElement(root);

  const shell = createEl(doc, "div", {
    class: "vs-shell",
    "data-testid": "studio-workbench",
    "data-locale": locale,
    lang: locale,
  });

  // Top bar
  const topbar = createEl(doc, "header", { class: "vs-topbar" });
  const topbarLeft = createEl(doc, "div", { class: "vs-topbar-left" });
  const titleInput = createEl(doc, "input", {
    class: "vs-title-input",
    type: "text",
    "data-testid": "studio-title-input",
    "aria-label": translator.t("title.editHint"),
  });
  const revisionStrip = createEl(doc, "div", {
    class: "vs-meta-strip",
    "data-testid": "revision-strip",
  });
  topbarLeft.appendChild(titleInput);
  topbarLeft.appendChild(revisionStrip);

  const topbarRight = createEl(doc, "div", { class: "vs-topbar-right" });
  const modelBtn = createEl(doc, "button", {
    class: "vs-btn",
    type: "button",
    "data-testid": "model-selector-btn",
    "aria-expanded": "false",
  });
  const localeBtn = createEl(doc, "button", {
    class: "vs-btn vs-btn-ghost",
    type: "button",
    "data-testid": "locale-toggle-btn",
  });
  const playFeedLink = createEl(doc, "a", {
    class: "vs-btn vs-btn-ghost",
    href: playFeedHref,
    "data-testid": "play-feed-link",
  });
  const publishBtn = createEl(doc, "button", {
    class: "vs-btn vs-btn-primary",
    type: "button",
    "data-testid": "publish-btn",
    "aria-expanded": "false",
  });
  topbarRight.appendChild(modelBtn);
  topbarRight.appendChild(localeBtn);
  topbarRight.appendChild(playFeedLink);
  topbarRight.appendChild(publishBtn);
  topbar.appendChild(topbarLeft);
  topbar.appendChild(topbarRight);

  // Popovers (anchored cleanly outside nested card boxes)
  const modelPopover = createEl(doc, "div", {
    class: "vs-popover",
    "data-testid": "model-popover",
    hidden: "",
  });
  const publishPopover = createEl(doc, "div", {
    class: "vs-popover",
    "data-testid": "publish-popover",
    hidden: "",
  });

  // Main split workspace: left creation stream / right interactive stage
  const workspace = createEl(doc, "div", { class: "vs-workspace" });
  const chatPane = createEl(doc, "section", { class: "vs-chat-pane", "data-testid": "studio-chat-pane" });
  const stream = createEl(doc, "div", { class: "vs-stream", "data-testid": "studio-stream" });

  const remixBannerSlot = createEl(doc, "div", { "data-testid": "remix-banner-slot" });
  const entryHeroSlot = createEl(doc, "div", { "data-testid": "entry-hero-slot" });
  const noticeSlot = createEl(doc, "div", { "data-testid": "notice-slot" });
  const messagesSlot = createEl(doc, "div", { "data-testid": "chat-messages" });
  const progressSlot = createEl(doc, "div", { "data-testid": "progress-slot" });

  // Technical logs disclosure — strictly collapsed by default!
  const logsWrap = createEl(doc, "div", { class: "vs-logs-wrap" });
  const logsToggleBtn = createEl(doc, "button", {
    class: "vs-btn vs-btn-ghost",
    type: "button",
    "data-testid": "technical-logs-toggle",
    "aria-expanded": "false",
  });
  const logsPanel = createEl(doc, "pre", {
    class: "vs-logs-panel",
    "data-testid": "technical-logs-panel",
    hidden: "",
  });
  logsWrap.appendChild(logsToggleBtn);
  logsWrap.appendChild(logsPanel);

  stream.appendChild(remixBannerSlot);
  stream.appendChild(entryHeroSlot);
  stream.appendChild(noticeSlot);
  stream.appendChild(messagesSlot);
  stream.appendChild(progressSlot);
  stream.appendChild(logsWrap);

  // Composer
  const composer = createEl(doc, "form", { class: "vs-composer", "data-testid": "studio-composer" });
  const composerInput = createEl(doc, "textarea", {
    class: "vs-composer-input",
    "data-testid": "composer-input",
    rows: "3",
  });
  if (options.initialPrompt) {
    composerInput.value = options.initialPrompt;
  }
  const composerBar = createEl(doc, "div", { class: "vs-composer-bar" });
  const engineSwitchSlot = createEl(doc, "div", { "data-testid": "engine-switch-slot" });
  const sendBtn = createEl(doc, "button", {
    class: "vs-btn vs-btn-primary",
    type: "submit",
    "data-testid": "composer-submit",
  });
  composerBar.appendChild(engineSwitchSlot);
  composerBar.appendChild(sendBtn);
  composer.appendChild(composerInput);
  composer.appendChild(composerBar);

  chatPane.appendChild(stream);
  chatPane.appendChild(composer);

  // Right stage pane (persistent iframe container so active gameplay never reloads!)
  const stagePane = createEl(doc, "section", { class: "vs-stage-pane", "data-testid": "studio-stage-pane" });
  const stageFrameWrap = createEl(doc, "div", { class: "vs-stage-frame-wrap", "data-testid": "stage-frame-wrap" });
  const pendingBarSlot = createEl(doc, "div", { "data-testid": "pending-candidate-slot" });
  const stageEmpty = createEl(doc, "div", { class: "vs-stage-empty", "data-testid": "stage-empty" });
  const stageIframe = createEl(doc, "iframe", {
    class: "vs-stage-iframe",
    "data-testid": "stage-iframe",
    sandbox: "allow-scripts allow-same-origin",
    referrerpolicy: "no-referrer",
    hidden: "",
  });
  const stageControlsSlot = createEl(doc, "div", { "data-testid": "stage-controls-slot" });
  const compareSlot = createEl(doc, "div", { "data-testid": "comparison-slot" });

  stageFrameWrap.appendChild(pendingBarSlot);
  stageFrameWrap.appendChild(stageEmpty);
  stageFrameWrap.appendChild(stageIframe);
  stagePane.appendChild(stageFrameWrap);
  stagePane.appendChild(stageControlsSlot);
  stagePane.appendChild(compareSlot);

  workspace.appendChild(chatPane);
  workspace.appendChild(stagePane);
  shell.appendChild(topbar);
  shell.appendChild(workspace);
  shell.appendChild(modelPopover);
  shell.appendChild(publishPopover);
  root.appendChild(shell);

  // Wire stable UI interactions
  const commitTitle = () => {
    const res = runtime.renameTitle(titleInput.value);
    if (!res.ok) {
      titleInput.value = runtime.getSnapshot().title;
    }
  };
  titleInput.addEventListener("blur", commitTitle);
  titleInput.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") {
      commitTitle();
    }
  });

  modelBtn.addEventListener("click", () => {
    modelPopoverOpen = !modelPopoverOpen;
    if (modelPopoverOpen) publishPopoverOpen = false;
    render();
  });

  publishBtn.addEventListener("click", () => {
    publishPopoverOpen = !publishPopoverOpen;
    if (publishPopoverOpen) modelPopoverOpen = false;
    render();
  });

  localeBtn.addEventListener("click", () => {
    locale = locale === "en-US" ? "zh-CN" : "en-US";
    translator = createCreateTranslator(locale, options.localeOverrides);
    shell.setAttribute("data-locale", locale);
    shell.setAttribute("lang", locale);
    render();
  });

  playFeedLink.addEventListener("click", (ev) => {
    if (options.onNavigate) {
      ev.preventDefault();
      options.onNavigate(playFeedHref);
    }
  });

  logsToggleBtn.addEventListener("click", () => {
    runtime.toggleTechnicalLogs();
  });

  composerInput.addEventListener("compositionstart", () => {
    imeComposing = true;
  });
  composerInput.addEventListener("compositionend", () => {
    imeComposing = false;
  });

  const handleSubmitPrompt = async () => {
    const prompt = composerInput.value.trim();
    if (!prompt) return;
    composerInput.value = "";
    const snap = runtime.getSnapshot();
    if (!snap.projectId && snap.remixForkStatus === "ready") {
      await runtime.confirmRemixFork();
    }
    if (!runtime.getSnapshot().projectId) {
      await runtime.startBlank({ prompt, engine: selectedEngine });
    } else {
      await runtime.submitPrompt(prompt);
    }
  };

  composer.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void handleSubmitPrompt();
  });
  composerInput.addEventListener("keydown", (ev) => {
    const keyEv = ev as KeyboardEvent;
    if (
      shouldSubmitCreateComposerKeydown({
        key: keyEv.key,
        shiftKey: keyEv.shiftKey,
        isComposing: keyEv.isComposing,
        keyCode: keyEv.keyCode,
        imeComposing,
      })
    ) {
      ev.preventDefault();
      void handleSubmitPrompt();
    }
  });

  // Real user input priority listeners on stage + document visibility hook
  const onStageUserInput = () => {
    if (runtime.getSnapshot().activePreview) {
      runtime.notifyUserInput();
    }
  };
  stageFrameWrap.addEventListener("pointerdown", onStageUserInput);
  stageFrameWrap.addEventListener("touchstart", onStageUserInput);
  stageFrameWrap.addEventListener("keydown", onStageUserInput);

  const onVisibilityChange = () => {
    const hidden = Boolean((doc as unknown as { hidden?: boolean }).hidden);
    runtime.setDocumentVisible(!hidden);
  };
  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibilityChange);
  }

  function renderRevisionStrip(snap: StudioRuntimeSnapshot): void {
    clearElement(revisionStrip);
    const items: string[] = [];
    if (snap.originalRevision !== null) {
      items.push(translator.t("revision.original", { rev: snap.originalRevision }));
    }
    if (snap.draftRevision !== null && snap.draftRevision !== snap.originalRevision) {
      items.push(translator.t("revision.draft", { rev: snap.draftRevision }));
    }
    if (snap.bestRevisionId !== null) {
      items.push(translator.t("revision.best", { rev: snap.bestRevisionId }));
    }
    if (snap.activePreviewBuildId) {
      items.push(translator.t("revision.preview", { build: snap.activePreviewBuildId }));
    }
    if (snap.publishedReleaseId) {
      items.push(translator.t("revision.published", { release: snap.publishedReleaseId }));
    }
    if (items.length === 0) {
      revisionStrip.appendChild(createEl(doc, "span", {}, translator.t("revision.unborn")));
      return;
    }
    items.forEach((label, index) => {
      revisionStrip.appendChild(
        createEl(doc, "span", index > 0 ? { class: "vs-meta-dot" } : undefined, label),
      );
    });
  }

  function renderModelPopover(snap: StudioRuntimeSnapshot): void {
    const described = describeModelChoice(snap.modelChoice);
    modelBtn.textContent = `${described.title} · ${snap.modelChoice.effort}`;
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
        createEl(
          doc,
          "strong",
          {},
          preset.label,
        ),
      );
      optBtn.disabled = !available;
      optBtn.appendChild(createEl(doc, "span", { class: "vs-template-desc" },
        available ? preset.summary : translator.t("model.unavailableTitle")));
      optBtn.addEventListener("click", () => {
        if (!available) return;
        if (!selected) runtime.setModelChoice(preset.choice);
        modelPopoverOpen = false;
        render();
      });
      modelPopover.appendChild(optBtn);
    }
    const row = createEl(doc, "div", { class: "vs-model-efforts", role: "group",
      "aria-label": translator.t("model.effortLabel") });
    for (const effort of efforts) {
      const choice = { ...snap.modelChoice, effort };
      const button = createEl(doc, "button", { class: "vs-btn", type: "button",
        "aria-pressed": String(effort === snap.modelChoice.effort), "data-testid": `model-effort-${effort}` }, effort);
      button.disabled = !runtime.checkModelChoice(choice).ok;
      button.addEventListener("click", () => {
        if (button.disabled) return;
        modelPopoverOpen = false;
        runtime.setModelChoice(choice);
      });
      row.appendChild(button);
    }
    modelPopover.appendChild(row);
  }

  function renderPublishPopover(snap: StudioRuntimeSnapshot): void {
    publishBtn.textContent = snap.publishedReleaseId
      ? translator.t("nav.published")
      : translator.t("nav.publish");
    publishBtn.setAttribute("aria-expanded", String(publishPopoverOpen));
    if (!publishPopoverOpen) {
      publishPopover.setAttribute("hidden", "");
      return;
    }
    publishPopover.removeAttribute("hidden");
    clearElement(publishPopover);

    publishPopover.appendChild(createEl(doc, "strong", {}, translator.t("publish.title")));
    publishPopover.appendChild(
      createEl(doc, "p", { class: "vs-entry-subhead" }, translator.t("publish.description")),
    );

    const bestRev = snap.bestRevisionId ?? snap.draftRevision ?? snap.originalRevision;
    if (bestRev !== null) {
      const publishActionBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn vs-btn-primary",
          type: "button",
          "data-testid": "publish-confirm-btn",
        },
        translator.t("publish.action", { rev: bestRev }),
      );
      publishActionBtn.addEventListener("click", () => {
        void runtime.publishBest();
      });
      publishPopover.appendChild(publishActionBtn);
    } else {
      publishPopover.appendChild(
        createEl(doc, "span", { class: "vs-template-desc" }, translator.t("publish.noRevision")),
      );
    }

    if (snap.publishedShareUrl) {
      const shareLink = createEl(
        doc,
        "a",
        {
          class: "vs-btn",
          href: snap.publishedShareUrl,
          "data-testid": "published-share-link",
        },
        `${translator.t("publish.shareLink")}: ${snap.publishedShareUrl}`,
      );
      publishPopover.appendChild(shareLink);
    }

    const feedBtn = createEl(
      doc,
      "a",
      {
        class: "vs-btn vs-btn-ghost",
        href: playFeedHref,
        "data-testid": "publish-enter-feed-link",
      },
      translator.t("publish.openFeed"),
    );
    feedBtn.addEventListener("click", (ev) => {
      if (options.onNavigate) {
        ev.preventDefault();
        options.onNavigate(playFeedHref);
      }
    });
    publishPopover.appendChild(feedBtn);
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
    banner.appendChild(createEl(doc, "div", { class: "vs-remix-source", "data-testid": "remix-attribution" }, sourceLine));

    const actions = createEl(doc, "div", { class: "vs-remix-actions" });
    if (snap.remixForkStatus === "ready" || snap.remixForkStatus === "failed") {
      banner.appendChild(
        createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.readOnlyHint")),
      );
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
        void runtime.confirmRemixFork();
      });
      actions.appendChild(forkBtn);
    } else if (snap.remixForkStatus === "forking") {
      banner.appendChild(
        createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.startingCopy")),
      );
    } else if (snap.remixForkStatus === "forked") {
      banner.appendChild(
        createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.forkedReady")),
      );
      const starterBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn",
          type: "button",
          "data-testid": "remix-starter-btn",
        },
        `${translator.t("remix.tryStarter")}: ${prov.contextualPromptStarter}`,
      );
      starterBtn.addEventListener("click", () => {
        composerInput.value = prov.contextualPromptStarter;
        void handleSubmitPrompt();
      });
      actions.appendChild(starterBtn);
    } else if (snap.remixForkStatus === "unavailable") {
      banner.appendChild(
        createEl(doc, "span", { class: "vs-template-desc" }, translator.t("remix.unavailable")),
      );
    }
    if (actions.childNodes.length > 0) {
      banner.appendChild(actions);
    }
    remixBannerSlot.appendChild(banner);
  }

  function renderEntryHero(snap: StudioRuntimeSnapshot): void {
    clearElement(entryHeroSlot);
    if (snap.projectId || snap.messages.length > 0 || snap.remixProvenance) return;

    const hero = createEl(doc, "div", { class: "vs-entry-hero", "data-testid": "entry-hero" });
    hero.appendChild(createEl(doc, "h1", { class: "vs-entry-title" }, translator.t("entry.headline")));
    hero.appendChild(createEl(doc, "p", { class: "vs-entry-subhead" }, translator.t("entry.subhead")));
    hero.appendChild(
      createEl(doc, "span", { class: "vs-remix-heading" }, translator.t("entry.templatesHeading")),
    );

    const grid = createEl(doc, "div", { class: "vs-template-grid", "data-testid": "template-grid" });
    for (const tpl of templates) {
      const tile = createEl(doc, "button", {
        class: "vs-template-tile",
        type: "button",
        "data-testid": `template-card-${tpl.templateId}`,
      });
      const art = createEl(doc, "div", { class: "vs-template-art" });
      art.style.background = tpl.gradient;
      tile.appendChild(art);
      tile.appendChild(createEl(doc, "span", { class: "vs-template-name" }, tpl.title));
      tile.appendChild(createEl(doc, "span", { class: "vs-template-desc" }, tpl.description));
      tile.addEventListener("click", () => {
        selectedEngine = tpl.engine;
        void runtime.startTemplate({
          templateId: tpl.templateId,
          templateVersion: tpl.templateVersion,
          title: tpl.title,
          engine: tpl.engine,
        });
      });
      grid.appendChild(tile);
    }
    hero.appendChild(grid);
    entryHeroSlot.appendChild(hero);
  }

  function renderNotice(snap: StudioRuntimeSnapshot): void {
    clearElement(noticeSlot);
    if (!snap.notice) return;
    noticeSlot.appendChild(
      createEl(
        doc,
        "div",
        {
          class: "vs-notice",
          "data-testid": "runtime-notice",
          "data-kind": snap.notice.kind,
          "data-code": snap.notice.code,
        },
        snap.notice.message,
      ),
    );
  }

  function renderMessages(snap: StudioRuntimeSnapshot): void {
    clearElement(messagesSlot);
    for (const msg of snap.messages) {
      const cls =
        msg.role === "user"
          ? "vs-msg-user"
          : msg.role === "assistant"
            ? "vs-msg-assistant"
            : "vs-msg-system";
      messagesSlot.appendChild(
        createEl(doc, "div", { class: cls, "data-role": msg.role, "data-testid": `msg-${msg.role}` }, msg.text),
      );
    }
  }

  function renderProgressAndUsage(snap: StudioRuntimeSnapshot): void {
    clearElement(progressSlot);
    const job = snap.activeJob;
    const usageEntries = Object.entries(snap.usageByUnit);
    if (!job && usageEntries.length === 0) return;

    const row = createEl(doc, "div", { class: "vs-progress-row", "data-testid": "progress-row" });
    const left = createEl(doc, "div", { class: "vs-meta-strip" });
    if (job) {
      const stageLabel = translator.t(progressLabel(job));
      left.appendChild(createEl(doc, "span", { "data-testid": "progress-stage" }, stageLabel));
    }
    if (usageEntries.length > 0) {
      const usageText = usageEntries
        .map(([unit, amount]) => `${translator.formatNumber(amount)} ${unit}`)
        .join(" · ");
      left.appendChild(
        createEl(
          doc,
          "span",
          {
            class: job ? "vs-meta-dot" : "",
            "data-testid": "usage-readout",
          },
          `${translator.t("progress.usageLabel")}: ${usageText}`,
        ),
      );
    }
    row.appendChild(left);

    if (job && (job.status === "queued" || job.status === "running" || job.status === "waiting")) {
      const cancelBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn vs-btn-danger-ghost",
          type: "button",
          "data-testid": "cancel-job-btn",
        },
        translator.t("progress.cancel"),
      );
      cancelBtn.addEventListener("click", () => {
        void runtime.cancelActiveJob();
      });
      row.appendChild(cancelBtn);
    }
    progressSlot.appendChild(row);
  }

  function renderTechnicalLogs(snap: StudioRuntimeSnapshot): void {
    logsToggleBtn.textContent = snap.logsExpanded
      ? translator.t("logs.toggleHide")
      : translator.t("logs.toggleShow", { count: snap.technicalLogs.length });
    logsToggleBtn.setAttribute("aria-expanded", String(snap.logsExpanded));

    if (!snap.logsExpanded) {
      logsPanel.setAttribute("hidden", "");
    } else {
      logsPanel.removeAttribute("hidden");
    }

    logsPanel.textContent =
      snap.technicalLogs.length === 0
        ? translator.t("logs.empty")
        : snap.technicalLogs
            .map((entry) => `[seq ${entry.seq}] ${entry.jobId} ${entry.stage} ${entry.status} — ${entry.detail}`)
            .join("\n");
  }

  function renderEngineSwitcher(snap: StudioRuntimeSnapshot): void {
    clearElement(engineSwitchSlot);
    if (snap.projectId) return;
    const btn2d = createEl(
      doc,
      "button",
      {
        class: "vs-btn",
        type: "button",
        "data-testid": "engine-2d-btn",
        "aria-pressed": String(selectedEngine === "phaser-2d"),
      },
      translator.t("entry.engine2d"),
    );
    const btn3d = createEl(
      doc,
      "button",
      {
        class: "vs-btn",
        type: "button",
        "data-testid": "engine-3d-btn",
        "aria-pressed": String(selectedEngine === "three-3d"),
      },
      translator.t("entry.engine3d"),
    );
    btn2d.addEventListener("click", () => {
      selectedEngine = "phaser-2d";
      render();
    });
    btn3d.addEventListener("click", () => {
      selectedEngine = "three-3d";
      render();
    });
    engineSwitchSlot.appendChild(btn2d);
    engineSwitchSlot.appendChild(btn3d);
  }

  function renderStage(snap: StudioRuntimeSnapshot): void {
    // Persistent iframe mount: NEVER reload src unless build/url changed.
    if (snap.activePreview) {
      stageEmpty.setAttribute("hidden", "");
      stageIframe.removeAttribute("hidden");
      const nextKey = `${snap.activePreview.build.buildId}:${snap.activePreview.url}`;
      if (mountedIframeKey !== nextKey) {
        mountedIframeKey = nextKey;
        const preview = snap.activePreview;
        if (options.usePreviewMount) {
          const { mountId, generation } = preview.mount.identity;
          const path = WEB_STUDIO_ROUTES.previewMountPrefix + encodeURIComponent(mountId) + "/" + generation;
          // The portal mount contains no game code or capability. Set the private URL
          // only on the nested, cross-origin frame after checking the grant's origin.
          stageIframe.onload = () => {
            if (disposed || mountedIframeKey !== nextKey) return;
            const frame = stageIframe.contentDocument?.querySelector<HTMLIFrameElement>("iframe[data-preview-origin]");
            if (frame?.getAttribute("data-preview-origin") === preview.origin) frame.src = preview.url;
          };
          stageIframe.setAttribute("src", path);
        } else {
          stageIframe.setAttribute("src", preview.url);
        }
        stageIframe.setAttribute("data-preview-origin", snap.activePreview.origin);
        stageIframe.setAttribute("data-build-id", snap.activePreview.build.buildId);
      }
    } else {
      mountedIframeKey = null;
      stageIframe.onload = null;
      stageIframe.setAttribute("hidden", "");
      stageEmpty.removeAttribute("hidden");
      clearElement(stageEmpty);
      stageEmpty.appendChild(createEl(doc, "h2", {}, translator.t("stage.emptyTitle")));
      stageEmpty.appendChild(createEl(doc, "p", {}, translator.t("stage.emptySubhead")));
    }

    // Pending candidate bar (non-intrusive when player is actively playing!)
    clearElement(pendingBarSlot);
    if (snap.pendingPreview) {
      const pending = snap.pendingPreview;
      const bar = createEl(doc, "div", {
        class: "vs-glass-bar",
        "data-testid": "pending-candidate-bar",
      });
      bar.appendChild(
        createEl(doc, "span", {}, translator.t("stage.pendingReady", { rev: pending.revision })),
      );
      const switchBtn = createEl(
        doc,
        "button",
        {
          class: "vs-btn vs-btn-primary",
          type: "button",
          "data-testid": "pending-switch-btn",
        },
        translator.t("stage.switchNow", { rev: pending.revision }),
      );
      switchBtn.addEventListener("click", () => {
        void runtime.applyPendingPreview();
      });
      bar.appendChild(switchBtn);
      pendingBarSlot.appendChild(bar);
    }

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
      const metaText = cmp.evaluation.sharedSeed && cmp.evaluation.sharedActionId && cmp.evaluation.sharedViewport
        ? translator.t("compare.meta", {
            seed: cmp.evaluation.sharedSeed,
            action: cmp.evaluation.sharedActionId,
            width: cmp.evaluation.sharedViewport.width,
            height: cmp.evaluation.sharedViewport.height,
          })
        : cmp.evaluation.reasons.join(" · ");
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
        void runtime.keepCandidate();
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
        void runtime.restoreBest();
      });
      actionWrap.appendChild(keepBestBtn);
      actionWrap.appendChild(keepCandBtn);
      header.appendChild(actionWrap);
      panel.appendChild(header);

      const verdictKey = `compare.verdict.${cmp.evaluation.verdict}` as const;
      panel.appendChild(
        createEl(doc, "div", { class: "vs-meta-strip", "data-testid": "compare-verdict" }, translator.t(verdictKey)),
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
            `Frames: ${side.frames.map((f) => f.phase).join(" -> ") || "none"}`,
          ),
        );
        grid.appendChild(col);
      }
      panel.appendChild(grid);
      compareSlot.appendChild(panel);
    }
  }

  function render(): void {
    if (disposed) return;
    const snap = runtime.getSnapshot();
    if (titleInput.value !== snap.title) {
      titleInput.value = snap.title;
    }
    titleInput.setAttribute("placeholder", translator.t("title.placeholder"));
    localeBtn.textContent = locale === "en-US" ? "EN / ZH" : "ZH / EN";
    localeBtn.setAttribute("aria-label", translator.t("nav.localeSwitch"));
    playFeedLink.textContent = translator.t("nav.playFeed");
    composerInput.setAttribute("placeholder", translator.t("composer.placeholder"));
    const busy = Boolean(
      snap.activeJob && (snap.activeJob.status === "queued" || snap.activeJob.status === "running"),
    );
    sendBtn.textContent = busy
      ? translator.t("composer.sending")
      : snap.projectId
        ? translator.t("composer.send")
        : translator.t("entry.startButton");
    sendBtn.disabled = busy;

    renderRevisionStrip(snap);
    renderModelPopover(snap);
    renderPublishPopover(snap);
    renderRemixBanner(snap);
    renderEntryHero(snap);
    renderNotice(snap);
    renderMessages(snap);
    renderProgressAndUsage(snap);
    renderTechnicalLogs(snap);
    renderEngineSwitcher(snap);
    renderStage(snap);
  }

  const unsubscribe = runtime.subscribe(() => render());
  render();

  return {
    runtime,
    getLocale: () => locale,
    setLocale(nextLocale: StudioLocale) {
      locale = nextLocale;
      translator = createCreateTranslator(locale, options.localeOverrides);
      shell.setAttribute("data-locale", locale);
      shell.setAttribute("lang", locale);
      render();
    },
    render,
    dispose() {
      if (disposed) return;
      disposed = true;
      stageIframe.onload = null;
      unsubscribe();
      stageFrameWrap.removeEventListener("pointerdown", onStageUserInput);
      stageFrameWrap.removeEventListener("touchstart", onStageUserInput);
      stageFrameWrap.removeEventListener("keydown", onStageUserInput);
      if (typeof doc.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}
