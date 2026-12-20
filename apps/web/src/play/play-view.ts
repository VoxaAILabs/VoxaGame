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
}

interface NavigatorConnectionEventTarget {
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
}

function createButton(
  doc: Document,
  className: string,
  label: string,
  ariaLabel?: string,
): HTMLButtonElement {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  if (ariaLabel) {
    btn.setAttribute("aria-label", ariaLabel);
  }
  return btn;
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
  root.textContent = "";

  const shell = doc.createElement("section");
  shell.className = "voxa-play-shell";
  shell.setAttribute("aria-label", "VoxaGame Instant Play Feed");
  shell.dataset.navigationLocked = "false";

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

  const topBar = doc.createElement("div");
  topBar.className = "voxa-play-top-bar";

  const brand = doc.createElement("span");
  brand.className = "voxa-play-brand";
  brand.textContent = "VoxaGame Play";

  const statusPill = doc.createElement("span");
  statusPill.className = "voxa-play-status-pill";
  statusPill.textContent = "Loading";

  topBar.append(brand, statusPill);

  const metaFooter = doc.createElement("div");
  metaFooter.className = "voxa-play-meta-footer";

  const titleEl = doc.createElement("h1");
  titleEl.className = "voxa-play-title";

  const ctaRow = doc.createElement("div");
  ctaRow.className = "voxa-play-cta-row";

  const playButton = createButton(doc, "voxa-btn voxa-btn-primary", "Play", "Play this game");
  playButton.dataset.action = "play";

  const browseRemixButton = createButton(
    doc,
    "voxa-btn voxa-btn-secondary",
    "Remix this game",
    "Remix this game in Studio",
  );
  browseRemixButton.dataset.action = "remix";
  browseRemixButton.hidden = true;

  ctaRow.append(playButton, browseRemixButton);
  metaFooter.append(titleEl, ctaRow);
  browseOverlay.append(topBar, metaFooter);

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
  sheet.hidden = true;

  const sheetCard = doc.createElement("div");
  sheetCard.className = "voxa-play-sheet-card";
  sheetCard.setAttribute("role", "dialog");
  sheetCard.setAttribute("aria-modal", "false");

  const sheetTitle = doc.createElement("h2");
  sheetTitle.className = "voxa-play-sheet-title";

  const sheetDesc = doc.createElement("p");
  sheetDesc.className = "voxa-play-sheet-desc";

  const sheetActions = doc.createElement("div");
  sheetActions.className = "voxa-play-sheet-actions";

  sheetCard.append(sheetTitle, sheetDesc, sheetActions);
  sheet.append(sheetCard);

  viewport.append(stageElement, track, browseOverlay, audioPill, sheet);

  // External control rail strictly outside viewport bounds
  const rail = doc.createElement("nav");
  rail.className = "voxa-play-rail";
  rail.setAttribute("aria-label", "Game controls");

  const exitBtn = createRailButton(doc, "exit", "✕", "Exit", "Exit active game");
  const replayBtn = createRailButton(doc, "replay", "↻", "Replay", "Replay current game");
  const muteBtn = createRailButton(doc, "mute", "🔇", "Muted", "Toggle sound");
  const likeBtn = createRailButton(doc, "like", "♡", "Like", "Like this game");
  const shareBtn = createRailButton(doc, "share", "↗", "Share", "Share game link");
  const railRemixBtn = createRailButton(doc, "remix", "✦", "Remix", "Remix this game");
  const nextBtn = createRailButton(
    doc,
    "next",
    "↓",
    "Next",
    "Next game",
    "voxa-rail-btn-next",
  );

  rail.append(
    exitBtn.button,
    replayBtn.button,
    muteBtn.button,
    likeBtn.button,
    shareBtn.button,
    railRemixBtn.button,
    nextBtn.button,
  );

  const shareToast = doc.createElement("div");
  shareToast.className = "voxa-share-toast";
  shareToast.setAttribute("role", "status");
  shareToast.hidden = true;

  const liveRegion = doc.createElement("div");
  liveRegion.className = "voxa-sr-only";
  liveRegion.setAttribute("aria-live", "polite");

  main.append(viewport, rail);
  shell.append(main, shareToast, liveRegion);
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
  let lastAnnouncedReleaseId: string | null = null;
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

      const posterImg = doc.createElement("img");
      posterImg.className = "voxa-play-poster-img";
      posterImg.alt = slot.card.title;
      posterImg.decoding = "async";
      posterImg.src = slot.posterUrl;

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

  const renderSheet = (state: PlayFeedControllerState) => {
    let title = "";
    let desc = "";
    const buttons: Array<{ label: string; primary?: boolean; action: () => void }> = [];

    if (state.status === "error") {
      title = "Feed unavailable";
      desc = state.feedErrorMessage ?? "Could not load instant play games.";
      buttons.push({
        label: "Retry",
        primary: true,
        action: () => {
          void controller.refreshFeed();
        },
      });
    } else if (state.status === "empty") {
      title = "No more games right now";
      desc = "You reached the end of this feed batch.";
      buttons.push({
        label: "Refresh Feed",
        primary: true,
        action: () => {
          void controller.refreshFeed();
        },
      });
    } else if (state.phase === "error" || state.phase === "context_lost") {
      title = state.phase === "context_lost" ? "Graphics context lost" : "Game could not start";
      desc = state.activeError?.message ?? "Try again or skip to the next game.";
      if (state.activeError?.recoverable) {
        buttons.push({
          label: "Retry",
          primary: true,
          action: () => {
            void controller.retryCurrentCard();
          },
        });
      }
      buttons.push({
        label: "Next Game",
        primary: !state.activeError?.recoverable,
        action: () => {
          void controller.swipeNext("external_rail");
        },
      });
    } else if (state.phase === "paused") {
      title = state.activeCard?.title ?? "Paused";
      desc = "Game paused. Resume anytime or swipe to another game.";
      buttons.push({
        label: "Resume",
        primary: true,
        action: () => {
          controller.resumePlay();
        },
      });
      buttons.push({
        label: "Replay",
        action: () => {
          void controller.requestReplay();
        },
      });
      if (state.showRemixControl) {
        buttons.push({
          label: "Remix this game",
          action: () => {
            void controller.triggerRemix();
          },
        });
      }
      buttons.push({
        label: "Next Game",
        action: () => {
          void controller.swipeNext("external_rail");
        },
      });
    } else if (state.phase === "game_over") {
      title = "Round complete";
      desc = state.activeCard?.title ?? "Ready for another run?";
      buttons.push({
        label: "Replay",
        primary: true,
        action: () => {
          void controller.requestReplay();
        },
      });
      if (state.showRemixControl) {
        buttons.push({
          label: "Remix this game",
          action: () => {
            void controller.triggerRemix();
          },
        });
      }
      buttons.push({
        label: "Next Game",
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

  const render = (state: PlayFeedControllerState) => {
    latestState = state;
    shell.dataset.navigationLocked = state.navigationLocked ? "true" : "false";
    shell.dataset.phase = state.phase;
    shell.dataset.mode = state.mode;

    renderVirtualCards(state);

    const card = state.activeCard;
    if (card) {
      titleEl.textContent = card.title;
      if (card.releaseId !== lastAnnouncedReleaseId) {
        lastAnnouncedReleaseId = card.releaseId;
        liveRegion.textContent = `Now viewing ${card.title}`;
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
    browseRemixButton.hidden = !state.showRemixControl;

    if (state.phase === "booting" || state.phase === "handshaking" || state.phase === "waiting_ready") {
      statusPill.textContent = "Preparing…";
      playButton.textContent = "Play";
    } else if (state.phase === "revealed") {
      statusPill.textContent = "Ready · Swipe for next";
      playButton.textContent = "Play";
    } else {
      statusPill.textContent = "";
    }

    audioPill.hidden = !state.showAudioUnlockPill;
    renderSheet(state);

    // Update external rail controls
    exitBtn.button.hidden = state.mode !== "play";
    railRemixBtn.button.hidden = !state.showRemixControl;

    const soundActive = state.audioPreferredUnmuted && state.audioState !== "muted";
    muteBtn.button.setAttribute("aria-pressed", soundActive ? "true" : "false");
    muteBtn.icon.textContent = state.audioState === "audible" ? "🔊" : state.audioState === "blocked" ? "🔈" : "🔇";
    muteBtn.label.textContent =
      state.audioState === "audible" ? "Sound" : state.audioState === "blocked" ? "Tap" : "Muted";

    const engagement = card ? state.engagementByRelease[card.releaseId] : undefined;
    const liked = engagement?.liked ?? false;
    likeBtn.button.setAttribute("aria-pressed", liked ? "true" : "false");
    likeBtn.icon.textContent = liked ? "♥" : "♡";
    likeBtn.label.textContent =
      engagement?.likeCount !== undefined ? String(engagement.likeCount) : "Like";

    const canAdvance = state.currentIndex < state.cards.length - 1 || state.hasMore;
    nextBtn.button.disabled = !canAdvance;

    shareToast.hidden = !state.shareFeedback;
    shareToast.textContent = state.shareFeedback ?? "";
  };

  // Button handlers
  const onPlayClick = () => {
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
  browseRemixButton.addEventListener("click", onRemixClick);
  audioPill.addEventListener("click", onAudioPillClick);
  exitBtn.button.addEventListener("click", onExitClick);
  replayBtn.button.addEventListener("click", onReplayClick);
  muteBtn.button.addEventListener("click", onMuteClick);
  likeBtn.button.addEventListener("click", onLikeClick);
  shareBtn.button.addEventListener("click", onShareClick);
  railRemixBtn.button.addEventListener("click", onRemixClick);
  nextBtn.button.addEventListener("click", onNextClick);

  // Vertical swipe gestures on viewport (strictly disabled when navigationLocked === true)
  let activePointerId: number | null = null;
  let dragStartY = 0;
  let dragStartTime = 0;

  const onPointerDown = (event: PointerEvent) => {
    if (latestState.navigationLocked) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea")) return;
    activePointerId = event.pointerId;
    dragStartY = event.clientY;
    dragStartTime = event.timeStamp || Date.now();
    controller.beginDrag(0);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    if (latestState.navigationLocked) {
      activePointerId = null;
      controller.cancelDrag();
      return;
    }
    controller.updateDrag(event.clientY - dragStartY);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    activePointerId = null;
    const deltaY = event.clientY - dragStartY;
    const elapsedMs = Math.max(16, (event.timeStamp || Date.now()) - dragStartTime);
    const velocity = (deltaY / elapsedMs) * 1000;
    const height = viewport.clientHeight || win.innerHeight || 720;
    void controller.endDrag(deltaY, velocity, height);
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (activePointerId !== null && event.pointerId === activePointerId) {
      activePointerId = null;
    }
    controller.handlePointerCancel();
  };

  // Desktop wheel swipe (strictly ignored when navigationLocked === true)
  let lastWheelSwipeAt = 0;
  const onWheel = (event: WheelEvent) => {
    if (latestState.navigationLocked) return;
    if (Math.abs(event.deltaY) < 40) return;
    const now = Date.now();
    if (now - lastWheelSwipeAt < 380) return;
    lastWheelSwipeAt = now;
    if (event.deltaY > 0) {
      void controller.swipeNext("wheel");
    } else {
      void controller.swipePrev("wheel");
    }
  };

  // Keyboard navigation & accessibility shortcuts
  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

    if (event.key === "Escape" && latestState.navigationLocked) {
      event.preventDefault();
      controller.exitPlay();
      return;
    }
    if (event.key === "m" || event.key === "M") {
      controller.toggleMute();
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
    controller.handleVisibilityChange(doc.visibilityState === "hidden");
  };
  const onPageHide = () => {
    controller.handlePageHide();
  };
  const onBlur = () => {
    // Focus entering the sandbox also blurs the top window. Wait until
    // browser focus has settled before freezing a live game.
    setTimeout(() => {
      if (!doc.hasFocus()) controller.handleWindowBlur();
    }, 0);
  };
  const onFocus = () => {
    controller.handleWindowFocus();
  };
  const onResize = () => {
    controller.updateDeviceProfile(readBrowserDeviceProfile(win));
  };

  const navConnection = (
    win.navigator as { readonly connection?: NavigatorConnectionEventTarget } | undefined
  )?.connection;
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
  win.addEventListener("blur", onBlur);
  win.addEventListener("focus", onFocus);
  win.addEventListener("resize", onResize);
  navConnection?.addEventListener?.("change", onConnectionChange);

  const unsubscribe = controller.subscribe(render);

  return {
    shellElement: shell,
    stageElement,
    destroy() {
      unsubscribe();
      playButton.removeEventListener("click", onPlayClick);
      browseRemixButton.removeEventListener("click", onRemixClick);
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
      win.removeEventListener("blur", onBlur);
      win.removeEventListener("focus", onFocus);
      win.removeEventListener("resize", onResize);
      navConnection?.removeEventListener?.("change", onConnectionChange);
      slotNodes.clear();
      shell.remove();
    },
  };
}
