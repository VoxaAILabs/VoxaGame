import { readBrowserDeviceProfile, readBrowserNetworkHealth } from "./device-profile.js";
import type { PlayFeedController } from "./feed-controller.js";
import type { PlayFeedControllerState, PlayVirtualizedSlot } from "./types.js";

export interface PlayFeedViewHandle {
  readonly shellElement: HTMLElement;
  readonly stageElement: HTMLElement;
  destroy(): void;
}

export interface PlayFeedViewOptions {
  readonly root: HTMLElement;
  readonly win: Window;
  readonly doc: Document;
  readonly controller: PlayFeedController;
  readonly onProfileChange?: (profile: ReturnType<typeof readBrowserDeviceProfile>) => void;
}

interface NavigatorConnectionEventTarget {
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
}

function createButton(doc: Document, className: string, label: string, ariaLabel?: string): HTMLButtonElement {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  if (ariaLabel) {
    btn.setAttribute("aria-label", ariaLabel);
  }
  return btn;
}

function createSoundIcon(doc: Document, icon: HTMLSpanElement) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const speaker = doc.createElementNS(ns, "path");
  speaker.setAttribute("d", "M3 9h4l5-4v14l-5-4H3z");
  const sound = doc.createElementNS(ns, "path");
  svg.append(speaker, sound);
  icon.append(svg);
  return sound;
}

function createRailButton(
  doc: Document,
  action: string,
  iconText: string,
  labelText: string,
  ariaLabel: string,
  extraClass = "",
): { readonly button: HTMLButtonElement; readonly icon: HTMLSpanElement; readonly label: HTMLSpanElement } {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = extraClass ? `voxa-rail-btn ${extraClass}` : "voxa-rail-btn";
  button.dataset.action = action;
  button.setAttribute("aria-label", ariaLabel);

  const icon = doc.createElement("span");
  icon.className = "voxa-rail-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = iconText;

  const label = doc.createElement("span");
  label.textContent = labelText;

  button.append(icon, label);
  return { button, icon, label };
}

/**
 * Apple Craft minimal DOM renderer for `/play`.
 * - Virtualizes the card track to at most 4 poster nodes (`[N-1..N+2]` or `[N-2..N+1]`).
 * - Hosts ONE fixed disposable mount slot (`stageElement`) whose live iframe reveals over
 *   the active poster only after `FIRST_FRAME` + `INPUT_READY`.
 * - Keeps the control rail strictly outside the game viewport bounds on both mobile and desktop.
 */
export function mountPlayFeedView(options: PlayFeedViewOptions): PlayFeedViewHandle {
  const { root, win, doc, controller } = options;
  // Keep the server card visible through profile checks and any ticket refresh.
  let firstPoster = root.querySelector?.<HTMLImageElement>("[data-first-poster] img");
  const serverCard = firstPoster?.parentElement;
  if (!serverCard) root.textContent = "";

  const shell = doc.createElement("section");
  shell.className = "voxa-play-shell";
  shell.setAttribute("aria-label", "VoxaGame Instant Play Feed");
  shell.dataset.navigationLocked = "false";
  if (serverCard) shell.style.visibility = "hidden";

  const main = doc.createElement("div");
  main.className = "voxa-play-main";

  // Game viewport (strictly separated from external control rail)
  const viewport = doc.createElement("div");
  viewport.className = "voxa-play-viewport";

  const stageElement = doc.createElement("div");
  stageElement.className = "voxa-play-mount-slot";
  stageElement.dataset.role = "active-mount-slot";

  const track = doc.createElement("div");
  track.className = "voxa-play-track";
  track.dataset.dragging = "false";

  // Browse overlay (hidden while playing)
  const browseOverlay = doc.createElement("div");
  browseOverlay.className = "voxa-play-browse-overlay";

  const metaFooter = doc.createElement("div");
  metaFooter.className = "voxa-play-meta-footer";

  const titleEl = doc.createElement("h1");
  titleEl.className = "voxa-play-title";

  const ctaRow = doc.createElement("div");
  ctaRow.className = "voxa-play-cta-row";

  const playButton = createButton(doc, "voxa-btn voxa-btn-primary", "Play", "Play this game");
  playButton.dataset.action = "play";

  const waitButton = createButton(doc, "voxa-btn voxa-btn-secondary", "Keep waiting");
  const cancelButton = createButton(doc, "voxa-btn voxa-btn-secondary", "Cancel");
  waitButton.addEventListener("click", () => {
    watchOpening();
    render(latestState);
  });
  cancelButton.addEventListener("click", () => controller.cancelOpening());
  ctaRow.append(playButton, waitButton, cancelButton);
  const byline = doc.createElement("div");
  byline.className = "voxa-poster-byline";
  const author = doc.createElement("span");
  author.className = "voxa-poster-author";
  author.dir = titleEl.dir = "auto";
  const cardStatus = doc.createElement("span");
  cardStatus.className = "voxa-play-status";
  cardStatus.setAttribute("role", "status");
  byline.append(author, cardStatus);
  metaFooter.append(titleEl, byline, ctaRow);
  browseOverlay.append(metaFooter);

  // Audio unlock pill (only visible when browser blocks audio)
  const audioPill = doc.createElement("button");
  audioPill.type = "button";
  audioPill.className = "voxa-audio-pill";
  audioPill.dataset.action = "unlock-audio";
  audioPill.textContent = "Tap for sound";
  audioPill.hidden = true;

  // Pause / Game Over / Error / Empty Sheet
  const sheet = doc.createElement("div");
  sheet.className = "voxa-play-sheet";
  // Keyboard routing checks visibility on the element carrying the dialog role.
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "false");
  sheet.hidden = true;

  const sheetCard = doc.createElement("div");
  sheetCard.className = "voxa-play-sheet-card";

  const sheetTitle = doc.createElement("h2");
  sheetTitle.className = "voxa-play-sheet-title";

  const sheetDesc = doc.createElement("p");
  sheetDesc.className = "voxa-play-sheet-desc";

  const sheetActions = doc.createElement("div");
  sheetActions.className = "voxa-play-sheet-actions";

  sheetCard.append(sheetTitle, sheetDesc, sheetActions);
  sheet.append(sheetCard);

  const band = doc.createElement("div");
  band.className = "voxa-play-band";
  band.setAttribute("aria-hidden", "true");
  const paging = doc.createElement("div");
  paging.className = "voxa-play-paging";
  const pageHint = doc.createElement("span");
  pageHint.setAttribute("aria-live", "polite");
  const keep = createButton(doc, "voxa-btn", "Keep current");
  const retry = createButton(doc, "voxa-btn", "Retry");
  keep.addEventListener("click", () => controller.keepCurrent());
  retry.addEventListener("click", () => void controller.swipeNext("external_rail"));
  paging.append(pageHint, keep, retry);
  viewport.append(stageElement, track, browseOverlay, audioPill, sheet, band, paging);

  // External control rail strictly outside viewport bounds
  const rail = doc.createElement("nav");
  rail.className = "voxa-play-rail";
  rail.setAttribute("aria-label", "Game controls");

  const exitBtn = createRailButton(doc, "exit", "✕", "Exit", "Exit active game");
  const replayBtn = createRailButton(doc, "replay", "↻", "Replay", "Replay current game");
  const muteBtn = createRailButton(doc, "mute", "", "Muted", "Toggle sound");
  const soundIcon = createSoundIcon(doc, muteBtn.icon);
  const likeBtn = createRailButton(doc, "like", "♡", "Like", "Like this game");
  const shareBtn = createRailButton(doc, "share", "↗", "Share", "Share game link");
  const railRemixBtn = createRailButton(doc, "remix", "✦", "Remix", "Remix this game");
  const nextBtn = createRailButton(doc, "next", "↓", "Next", "Next game", "voxa-rail-btn-next");

  const shareToast = doc.createElement("div");
  shareToast.className = "voxa-share-toast";
  shareToast.setAttribute("role", "status");
  rail.append(
    exitBtn.button,
    replayBtn.button,
    muteBtn.button,
    likeBtn.button,
    shareBtn.button,
    railRemixBtn.button,
    shareToast,
    nextBtn.button,
  );

  const liveRegion = doc.createElement("div");
  liveRegion.className = "voxa-sr-only";
  liveRegion.setAttribute("aria-live", "polite");

  main.append(viewport, rail);
  shell.append(main, liveRegion);
  root.append(shell);

  // Virtualized poster nodes map keyed by candidateId (max 4 nodes in DOM)
  const slotNodes = new Map<
    string,
    {
      readonly cardEl: HTMLElement;
      readonly posterLayer: HTMLElement;
      readonly posterImg: HTMLImageElement;
    }
  >();

  let latestState = controller.getState();
  let lastAnnouncement: string | null = null;
  let lastSheetSignature = "";

  const renderVirtualCards = (state: PlayFeedControllerState) => {
    const keepIds = new Set<string>();
    for (const slot of state.virtualWindow) {
      keepIds.add(slot.card.candidateId);
      renderSlotNode(slot, state);
    }

    for (const [candidateId, entry] of slotNodes.entries()) {
      if (!keepIds.has(candidateId)) {
        entry.cardEl.remove();
        slotNodes.delete(candidateId);
      }
    }

    track.dataset.dragging = state.isDragging ? "true" : "false";
    track.style.transform =
      state.dragOffsetPx !== 0 ? `translate3d(0, ${Math.round(state.dragOffsetPx)}px, 0)` : "";
  };

  const renderSlotNode = (slot: PlayVirtualizedSlot, state: PlayFeedControllerState) => {
    let entry = slotNodes.get(slot.card.candidateId);
    if (!entry) {
      const cardEl = doc.createElement("article");
      cardEl.className = "voxa-play-card";
      cardEl.dataset.releaseId = slot.card.releaseId;
      cardEl.dataset.candidateId = slot.card.candidateId;

      const posterLayer = doc.createElement("div");
      posterLayer.className = "voxa-play-poster-layer";

      const posterImg = slot.isActive && firstPoster?.src === slot.posterUrl ? firstPoster : doc.createElement("img");
      posterImg.className = "voxa-play-poster-img";
      posterImg.alt = slot.card.title;
      posterImg.decoding = "async";
      if (posterImg !== firstPoster) {
        posterImg.fetchPriority = slot.isActive || slot.relativeOffset === 1 ? "high" : "low";
        posterImg.src = slot.posterUrl;
      }
      // Decode the same element that will slide into place.
      void posterImg.decode?.().catch(() => {});

      posterLayer.style.backgroundImage = `url("${slot.posterUrl}")`;
      posterLayer.append(posterImg);
      cardEl.append(posterLayer);
      track.append(cardEl);

      entry = { cardEl, posterLayer, posterImg };
      slotNodes.set(slot.card.candidateId, entry);
    }

    entry.cardEl.dataset.offset = String(slot.relativeOffset);
    entry.cardEl.dataset.active = slot.isActive ? "true" : "false";
    entry.posterImg.dataset.fit = slot.framing.fit;
    entry.posterImg.style.objectPosition = slot.framing.objectPosition;

    const shouldHidePoster = slot.isActive && state.iframeRevealed;
    entry.posterLayer.dataset.hidden = shouldHidePoster ? "true" : "false";
  };

  let zh = doc.documentElement?.lang?.startsWith("zh") ?? false;
  const t = (label: keyof typeof PLAY_ZH) => (zh ? PLAY_ZH[label] : label);
  const localize = () => {
    shell.setAttribute("aria-label", t("VoxaGame Instant Play Feed"));
    rail.setAttribute("aria-label", t("Game controls"));
    playButton.setAttribute("aria-label", t("Play this game"));
    playButton.textContent = t("Play");
    audioPill.textContent = t("Tap for sound");
    waitButton.textContent = t("Keep waiting");
    cancelButton.textContent = t("Cancel");
    keep.textContent = t("Keep current");
    retry.textContent = t("Retry");
    for (const [control, name, hint] of [
      [exitBtn, "Exit", "Exit active game"],
      [replayBtn, "Replay", "Replay current game"],
      [muteBtn, "Muted", "Toggle sound"],
      [likeBtn, "Like", "Like this game"],
      [shareBtn, "Share", "Share game link"],
      [railRemixBtn, "Remix", "Remix this game"],
      [nextBtn, "Next", "Next game"],
    ] as const) {
      control.label.textContent = t(name);
      control.button.setAttribute("aria-label", t(hint));
    }
  };
  const refresh = () => {
    if (latestState.status === "empty" || latestState.status === "error") void controller.refreshFeed();
  };
  const renderSheet = (state: PlayFeedControllerState, canAdvance: boolean) => {
    let title = "";
    let desc = "";
    const buttons: Array<{ label: string; primary?: boolean; action: () => void }> = [];

    const status = state.status;
    if (status === "error") {
      title = t("Feed unavailable");
      desc = t("Could not load instant play games.");
      buttons.push({
        label: t("Retry"),
        primary: true,
        action: refresh,
      });
    } else if (status === "empty") {
      title = t("No more games right now");
      desc = t("You reached the end of this feed batch.");
      buttons.push({
        label: t("Refresh Feed"),
        primary: true,
        action: refresh,
      });
    } else if (state.phase === "error" || state.phase === "context_lost") {
      title = t("Game could not start");
      desc = canAdvance ? t("Try again or skip to the next game.") : "";
      if (state.activeError?.recoverable) {
        buttons.push({
          label: t("Retry"),
          primary: true,
          action: () => {
            void controller.retryCurrentCard();
          },
        });
      } else {
        buttons.push({
          label: t("Refresh Feed"),
          primary: !canAdvance,
          action: () => {
            void controller.refreshFeed();
          },
        });
      }
      if (canAdvance) {
        buttons.push({
          label: t("Next Game"),
          primary: !state.activeError?.recoverable,
          action: () => {
            void controller.swipeNext("external_rail");
          },
        });
      }
    } else if (state.phase === "paused") {
      title = state.activeCard?.title ?? t("Paused");
      desc = t("Game paused. Resume anytime or swipe to another game.");
      buttons.push({
        label: t("Resume"),
        primary: true,
        action: () => {
          controller.resumePlay();
        },
      });
      buttons.push({
        label: t("Replay"),
        action: () => {
          void controller.requestReplay();
        },
      });
      if (state.showRemixControl) {
        buttons.push({
          label: t("Remix this game"),
          action: () => {
            void controller.triggerRemix();
          },
        });
      }
      buttons.push({
        label: t("Next Game"),
        action: () => {
          void controller.swipeNext("external_rail");
        },
      });
    } else if (state.phase === "game_over") {
      title = t("Round complete");
      desc = state.activeCard?.title ?? t("Ready for another run?");
      buttons.push({
        label: t("Replay"),
        primary: true,
        action: () => {
          void controller.requestReplay();
        },
      });
      if (state.showRemixControl) {
        buttons.push({
          label: t("Remix this game"),
          action: () => {
            void controller.triggerRemix();
          },
        });
      }
      buttons.push({
        label: t("Next Game"),
        action: () => {
          void controller.swipeNext("external_rail");
        },
      });
    }

    const visible = buttons.length > 0;
    sheet.hidden = !visible;
    if (!visible) {
      lastSheetSignature = "";
      return;
    }

    const signature = `${title}|${desc}|${buttons.map((b) => b.label).join(",")}`;
    if (signature === lastSheetSignature) return;
    lastSheetSignature = signature;

    sheetTitle.textContent = title;
    sheetDesc.textContent = desc;
    sheetActions.replaceChildren(
      ...buttons.map((spec) => {
        const btn = createButton(
          doc,
          spec.primary ? "voxa-btn voxa-btn-primary" : "voxa-btn voxa-btn-secondary",
          spec.label,
        );
        btn.addEventListener("click", spec.action);
        return btn;
      }),
    );
  };

  let observedPoster = "";
  let waitingFor: string | undefined;
  let waitMs = 0;
  let timers: ReturnType<typeof setTimeout>[] = [];
  function watchOpening(mountId?: string) {
    if (mountId === waitingFor) return;
    timers.forEach(clearTimeout);
    waitingFor = mountId;
    waitMs = 0;
    timers = mountId ? [250, 4000, 10000].map(ms => setTimeout(() => {
      waitMs = ms;
      render(latestState);
    }, ms)) : [];
  }
  const render = (state: PlayFeedControllerState) => {
    latestState = state;
    const warming = !state.iframeRevealed &&
      ["booting", "handshaking", "waiting_ready"].includes(state.phase);
    const candidate = state.activeCard?.candidateId;
    const alreadyWarm = state.opening && waitingFor === "warm:" + candidate && !band.hidden;
    watchOpening(state.opening ? "open:" + candidate : warming ? "warm:" + candidate : undefined);
    if (alreadyWarm) waitMs = 250;
    band.hidden = waitMs < 250 || !(state.opening || warming);
    band.dataset.active = String(state.opening);
    shell.dataset.navigationLocked = state.navigationLocked ? "true" : "false";
    shell.dataset.phase = state.phase;
    shell.dataset.mode = state.mode;

    renderVirtualCards(state);
    if (firstPoster && (state.activeCard || state.status === "error" || state.status === "empty")) {
      serverCard?.remove();
      firstPoster = null;
      shell.style.visibility = "";
    }

    const card = state.activeCard;
    if (card) {
      titleEl.textContent = card.title;
      titleEl.setAttribute("title", card.title);
      const announcement = (state.opening ? t("Opening") : t("Now viewing")) + " " + card.title;
      if (announcement !== lastAnnouncement) {
        lastAnnouncement = announcement;
        liveRegion.textContent = announcement;
      }
    } else {
      titleEl.textContent = "";
    }

    const showBrowseOverlay =
      state.status === "ready" &&
      state.mode === "browse" &&
      state.phase !== "paused" &&
      state.phase !== "game_over" &&
      state.phase !== "error" &&
      state.phase !== "context_lost";

    browseOverlay.hidden = !showBrowseOverlay;

    const hasNext = state.currentIndex < state.cards.length - 1 || state.hasMore ||
      (state.cards.length > 1 && state.canRecycle);
    const slow = state.opening && waitMs >= 10000;
    const hint = state.opening && waitMs >= 4000 && !slow && hasNext ? t("Swipe for another") : "";
    waitButton.hidden = !slow;
    cancelButton.hidden = !state.opening;
    paging.hidden = state.nextPageStatus === "idle";
    retry.hidden = state.nextPageStatus !== "error";
    const pageText = paging.hidden ? "" : retry.hidden ? t("Finding the next game") : t("Could not load the next game");
    if (pageHint.textContent !== pageText) pageHint.textContent = pageText;
    playButton.disabled = state.opening && !slow;
    playButton.setAttribute("aria-busy", String(playButton.disabled));

    const experimental = card?.kind === "ugc_poster_click";
    shell.dataset.experimental = String(experimental);
    author.hidden = !experimental;
    author.textContent = experimental ? card.author : "";
    const statusText = experimental ? t("Experimental") : hint;
    if (cardStatus.textContent !== statusText) cardStatus.textContent = statusText;
    rail.hidden = !card;
    likeBtn.button.hidden = shareBtn.button.hidden = experimental;
    replayBtn.button.hidden = muteBtn.button.hidden = experimental || !state.iframeRevealed;
    replayBtn.button.disabled = !state.iframeRevealed || state.nextPageStatus === "loading";
    muteBtn.button.disabled = !state.iframeRevealed || state.silentWarm;
    if (experimental) {
      if (showBrowseOverlay && !doc.hidden && observedPoster !== card.candidateId && doc.defaultView?.fetch) {
        observedPoster = card.candidateId;
        void doc.defaultView.fetch("/api/v1/play/trial-event", {method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({state:"visible",candidateId:card.candidateId,ticket:card.ticket})}).catch(()=>{});
      }
      playButton.textContent = zh ? PLAY_ZH["Play now"] : "Play";
      playButton.setAttribute("aria-label", playButton.textContent);
    } else {
      playButton.textContent = slow ? t("Retry") : state.opening ? t("Opening") : t("Play");
      playButton.setAttribute("aria-label", state.opening ? playButton.textContent : t("Play this game"));
    }
    audioPill.hidden = !state.showAudioUnlockPill || state.silentWarm;
    const canAdvance =
      state.currentIndex < state.cards.length - 1 ||
      state.hasMore ||
      (state.cards.length > 0 && state.canRecycle);
    renderSheet(state, canAdvance);

    // Update external rail controls
    exitBtn.button.hidden = state.mode !== "play";
    railRemixBtn.button.hidden = experimental || !state.showRemixControl;

    // While paused the rail shows the saved choice for resume. The mount stays muted.
    const pausedSound = state.phase === "paused" && state.audioPreferredUnmuted;
    const showSound = pausedSound || state.audioState === "audible";
    const soundActive = pausedSound || (state.audioPreferredUnmuted && state.audioState !== "muted");
    muteBtn.button.setAttribute("aria-pressed", soundActive ? "true" : "false");
    soundIcon.setAttribute("d", showSound
      ? "M16 9a4.5 4.5 0 0 1 0 6M19 6a8.5 8.5 0 0 1 0 12"
      : "M16 10l5 5m0-5-5 5");
    muteBtn.label.textContent =
      showSound ? t("Sound") : state.audioState === "blocked" ? t("Tap") : t("Muted");

    const engagement = card ? state.engagementByRelease[card.releaseId] : undefined;
    const liked = engagement?.liked ?? false;
    likeBtn.button.setAttribute("aria-pressed", liked ? "true" : "false");
    likeBtn.icon.textContent = liked ? "♥" : "♡";
    likeBtn.label.textContent = engagement?.likeCount !== undefined ? String(engagement.likeCount) : t("Like");

    nextBtn.button.disabled = !canAdvance || state.nextPageStatus === "loading";
    nextBtn.button.setAttribute("aria-busy", String(state.nextPageStatus === "loading"));

    const feedback = state.shareFeedback
      ? t(state.shareFeedback === "Link copied" ? "Link copied" : "Unable to share")
      : "";
    if (shareToast.textContent !== feedback) shareToast.textContent = feedback;
  };

  // Button handlers
  const onPlayClick = () => {
    if (latestState.opening) {
      if (waitMs >= 10000) {
        watchOpening();
        void controller.retryCurrentCard();
      }
      return;
    }
    const card = latestState.activeCard;
    if (card?.kind === "ugc_poster_click") {
      const form = doc.createElement("form");
      form.method = "post";
      form.action = "/ugc/launch/" + card.releaseId + "?lang=" + (zh ? "zh-CN" : "en-US");
      form.target = "_blank";
      form.setAttribute("rel", "noopener");
      for (const [name, value] of Object.entries({candidateId: card.candidateId, ticket: card.ticket})) {
        const field = doc.createElement("input");
        field.type = "hidden";
        field.name = name;
        field.value = value;
        form.append(field);
      }
      shell.append(form);
      try { form.submit(); } finally { form.remove(); }
      return;
    }
    controller.enterPlay();
  };
  const onRemixClick = () => {
    void controller.triggerRemix();
  };
  const onAudioPillClick = () => {
    controller.requestAudioUnlock();
  };
  const onExitClick = () => {
    controller.exitPlay();
  };
  const onReplayClick = () => {
    void controller.requestReplay();
  };
  const onMuteClick = () => {
    controller.toggleMute();
  };
  const onLikeClick = () => {
    void controller.toggleLike();
  };
  const onShareClick = () => {
    void controller.shareCurrent();
  };
  const onNextClick = () => {
    void controller.swipeNext("external_rail");
  };

  playButton.addEventListener("click", onPlayClick);
  audioPill.addEventListener("click", onAudioPillClick);
  exitBtn.button.addEventListener("click", onExitClick);
  replayBtn.button.addEventListener("click", onReplayClick);
  muteBtn.button.addEventListener("click", onMuteClick);
  likeBtn.button.addEventListener("click", onLikeClick);
  shareBtn.button.addEventListener("click", onShareClick);
  railRemixBtn.button.addEventListener("click", onRemixClick);
  nextBtn.button.addEventListener("click", onNextClick);

  // Vertical swipe gestures on viewport (strictly disabled when navigationLocked === true)
  let activePointer: { id: number; target: Element; startY: number; startTime: number } | null = null;

  const releasePointer = () => {
    const pointer = activePointer;
    activePointer = null;
    // Touch input can implicitly capture the pointer on the original target.
    if (pointer?.target.hasPointerCapture?.(pointer.id)) {
      pointer.target.releasePointerCapture(pointer.id);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (activePointer || latestState.navigationLocked) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const target = (event.target as Element | null) ?? viewport;
    if (target.closest("button, a, input, textarea") || !controller.beginDrag()) return;
    activePointer = { id: event.pointerId, target, startY: event.clientY, startTime: event.timeStamp || Date.now() };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!activePointer || event.pointerId !== activePointer.id) return;
    if (latestState.navigationLocked) {
      releasePointer();
      controller.cancelDrag();
      return;
    }
    controller.updateDrag(event.clientY - activePointer.startY);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!activePointer || event.pointerId !== activePointer.id) return;
    const { startY, startTime } = activePointer;
    activePointer = null;
    const deltaY = event.clientY - startY;
    const elapsedMs = Math.max(16, (event.timeStamp || Date.now()) - startTime);
    const velocity = (deltaY / elapsedMs) * 1000;
    const height = viewport.clientHeight || win.innerHeight || 720;
    void controller.endDrag(deltaY, velocity, height);
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (!activePointer || event.pointerId !== activePointer.id) return;
    activePointer = null;
    controller.handlePointerCancel();
  };

  // Desktop wheel swipe (strictly ignored when navigationLocked === true)
  let lastWheelSwipeAt = 0;
  const onWheel = (event: WheelEvent) => {
    if (latestState.navigationLocked) return;
    if (Math.abs(event.deltaY) < 40) return;
    const now = Date.now();
    if (now - lastWheelSwipeAt < 100) return;
    lastWheelSwipeAt = now;
    if (event.deltaY > 0) {
      void controller.swipeNext("wheel");
    } else {
      void controller.swipePrev("wheel");
    }
  };

  // Keyboard navigation & accessibility shortcuts
  const visibleOverlays = 'dialog[open],[role="dialog"]:not([hidden]),[role="menu"]:not([hidden])';
  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      target?.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "") ||
      target?.closest?.('[role="menu"],[contenteditable],.vg-nav')
    )
      return;

    const muteKey = event.key === "m" || event.key === "M";
    if (muteKey && latestState.status === "ready" && latestState.phase === "paused" && !sheet.hidden) {
      // Only the pause sheet may yield this shortcut, even if another dialog opens above it.
      if ([...doc.querySelectorAll(visibleOverlays)].some(overlay => overlay !== sheet)) return;
    } else if (
      ["BUTTON", "A"].includes(target?.tagName ?? "") ||
      target?.closest?.('dialog,[role="dialog"]') ||
      doc.querySelector?.(visibleOverlays)
    )
      return;

    if (event.key === "Escape" && latestState.navigationLocked) {
      event.preventDefault();
      controller.exitPlay();
      return;
    }
    if (muteKey) {
      onMuteClick();
      return;
    }

    if (latestState.navigationLocked) return;

    if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "j") {
      event.preventDefault();
      void controller.swipeNext("keyboard");
    } else if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "k") {
      event.preventDefault();
      void controller.swipePrev("keyboard");
    }
  };

  // Document & window lifecycle bindings
  const onVisibilityChange = () => {
    const hidden = doc.visibilityState !== "visible";
    if (hidden) releasePointer();
    controller.handleVisibilityChange(hidden);
  };
  const onPageHide = () => {
    releasePointer();
    controller.handlePageHide();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted && latestState.networkHealth.hidden && doc.visibilityState === "visible") {
      controller.handleVisibilityChange(false);
    }
  };
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  const onBlur = () => {
    // Focus entering the sandbox also blurs the top window. Wait until
    // browser focus has settled before freezing a live game.
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if (doc.hasFocus()) return;
      releasePointer();
      controller.handleWindowBlur();
    }, 0);
  };
  const onFocus = () => {
    clearTimeout(blurTimer);
    controller.handleWindowFocus();
  };
  const media = ["(pointer: fine)", "(pointer: coarse)", "(hover: hover)", "(orientation: portrait)"]
    .map(query => win.matchMedia?.(query));
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const profile = readBrowserDeviceProfile(win);
      if (options.onProfileChange) options.onProfileChange(profile);
      else void controller.updateDeviceProfile(profile);
    }, 160);
  };

  const navConnection = (win.navigator as { readonly connection?: NavigatorConnectionEventTarget } | undefined)
    ?.connection;
  const onConnectionChange = () => {
    controller.updateNetworkHealth(readBrowserNetworkHealth(win, doc));
  };

  viewport.addEventListener("pointerdown", onPointerDown);
  win.addEventListener("pointermove", onPointerMove);
  win.addEventListener("pointerup", onPointerUp);
  win.addEventListener("pointercancel", onPointerCancel);
  viewport.addEventListener("wheel", onWheel, { passive: true });
  win.addEventListener("keydown", onKeyDown);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("pageshow", onPageShow);
  win.addEventListener("blur", onBlur);
  win.addEventListener("focus", onFocus);
  win.addEventListener("resize", onResize);
  win.addEventListener("orientationchange", onResize);
  for (const m of media) m?.addEventListener?.("change", onResize);
  navConnection?.addEventListener?.("change", onConnectionChange);

  localize();
  const changeLocale = (event: Event) => {
    zh = (event as CustomEvent).detail === "zh-CN";
    localize();
    lastAnnouncement = "";
    render(latestState);
  };
  win.addEventListener("vg-locale", changeLocale);
  const unsubscribe = controller.subscribe(render);

  return {
    shellElement: shell,
    stageElement,
    destroy() {
      unsubscribe();
      watchOpening();
      win.removeEventListener("vg-locale", changeLocale);
      playButton.removeEventListener("click", onPlayClick);
      audioPill.removeEventListener("click", onAudioPillClick);
      exitBtn.button.removeEventListener("click", onExitClick);
      replayBtn.button.removeEventListener("click", onReplayClick);
      muteBtn.button.removeEventListener("click", onMuteClick);
      likeBtn.button.removeEventListener("click", onLikeClick);
      shareBtn.button.removeEventListener("click", onShareClick);
      railRemixBtn.button.removeEventListener("click", onRemixClick);
      nextBtn.button.removeEventListener("click", onNextClick);
      viewport.removeEventListener("pointerdown", onPointerDown);
      win.removeEventListener("pointermove", onPointerMove);
      win.removeEventListener("pointerup", onPointerUp);
      win.removeEventListener("pointercancel", onPointerCancel);
      viewport.removeEventListener("wheel", onWheel);
      win.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("pagehide", onPageHide);
      win.removeEventListener("pageshow", onPageShow);
      releasePointer();
      win.removeEventListener("blur", onBlur);
      win.removeEventListener("focus", onFocus);
      clearTimeout(blurTimer);
      clearTimeout(resizeTimer);
      win.removeEventListener("resize", onResize);
      win.removeEventListener("orientationchange", onResize);
      for (const m of media) m?.removeEventListener?.("change", onResize);
      navConnection?.removeEventListener?.("change", onConnectionChange);
      slotNodes.clear();
      shell.remove();
    },
  };
}

export const PLAY_ZH = {
  "Experimental": "实验作品", "Play now": "点击试玩",
  "Play is unavailable": "暂时无法试玩",
  "VoxaGame Instant Play Feed": "VoxaGame 刷游戏",
  "Now viewing": "正在浏览",
  Play: "试玩",
  "Play this game": "试玩这款游戏",
  "Remix this game": "改编游戏",
  "Tap for sound": "轻点开启声音",
  "Game controls": "游戏控制",
  Exit: "退出",
  "Exit active game": "退出游戏",
  Replay: "重玩",
  "Replay current game": "重玩当前游戏",
  Muted: "静音",
  "Toggle sound": "切换声音",
  Like: "点赞",
  "Like this game": "给游戏点赞",
  Share: "分享",
  "Share game link": "分享游戏链接",
  Remix: "改编",
  Next: "下一款",
  "Next game": "下一款游戏",
  "Feed unavailable": "游戏列表暂不可用",
  "Could not load instant play games.": "未能加载游戏，请稍后再试。",
  Retry: "重试",
  "No more games right now": "暂时没有更多游戏",
  "You reached the end of this feed batch.": "这一组游戏已看完。",
  "Refresh Feed": "换一组",
  "Game could not start": "游戏启动失败",
  "Try again or skip to the next game.": "请重试，或跳到下一款游戏。",
  "Next Game": "下一款游戏",
  Paused: "已暂停",
  "Game paused. Resume anytime or swipe to another game.": "游戏已暂停，可以继续或滑到下一款。",
  Resume: "继续",
  "Round complete": "本局结束",
  "Ready for another run?": "再来一局吗？",
  Opening: "正在打开",
  "Keep waiting": "继续等待",
  Cancel: "取消",
  "Keep current": "留在本款",
  "Finding the next game": "正在加载下一款",
  "Could not load the next game": "未能加载下一款",
  "Swipe for another": "可上滑换一款",
  Sound: "声音",
  Tap: "开启",
  "Link copied": "已复制链接",
  "Unable to share": "分享失败",
};
