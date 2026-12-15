import { tr } from "../i18n/runtime-locale.js";
import {
  formatAudioDurationLabel,
  formatModel3dMetrics,
  type LiveGrowthBubbleItem,
  type LiveGrowthStateStore,
} from "./live-growth-state.js";
import { isSafeAudioDataUrl, isSafeHexColor, isSafeImageDataUrl } from "./types.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface AuditionAudioHandle {
  src: string;
  currentTime: number;
  play(): Promise<void> | void;
  pause(): void;
  removeAttribute?(name: string): void;
  load?(): void;
  addEventListener(type: "ended" | "error" | "pause", listener: () => void): void;
  removeEventListener(type: "ended" | "error" | "pause", listener: () => void): void;
}

export interface LiveGrowthOverlayDeps {
  hudContainer: HTMLElement;
  bubblesContainer: HTMLElement;
  store: LiveGrowthStateStore;
  onToggleMute: () => void;
  resolveBubbleAudioUrl: (item: LiveGrowthBubbleItem) => Promise<string | null>;
  onAuditionChange?: (playing: boolean) => void;
  createAudio?: (src: string) => AuditionAudioHandle;
}

function createSvgIcon(
  viewBox: string,
  width: number,
  height: number,
  build: (svg: SVGSVGElement) => void,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  build(svg);
  return svg;
}

function svgPath(d: string): SVGPathElement {
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", d);
  return p;
}

function createCubeIcon(): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 15, 15, (svg) => {
    svg.appendChild(svgPath("M8 2.1L13.1 5v6L8 13.9 2.9 11V5L8 2.1z"));
    svg.appendChild(svgPath("M8 8v5.9"));
    svg.appendChild(svgPath("M8 8L2.9 5"));
    svg.appendChild(svgPath("M8 8l5.1-3"));
  });
}

function createPlayPauseIcon(playing: boolean): SVGSVGElement {
  return createSvgIcon("0 0 16 16", 12, 12, (svg) => {
    if (playing) {
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("stroke", "none");
      const r1 = document.createElementNS(SVG_NS, "rect");
      r1.setAttribute("x", "4");
      r1.setAttribute("y", "3.2");
      r1.setAttribute("width", "2.8");
      r1.setAttribute("height", "9.6");
      r1.setAttribute("rx", "0.8");
      const r2 = document.createElementNS(SVG_NS, "rect");
      r2.setAttribute("x", "9.2");
      r2.setAttribute("y", "3.2");
      r2.setAttribute("width", "2.8");
      r2.setAttribute("height", "9.6");
      r2.setAttribute("rx", "0.8");
      svg.appendChild(r1);
      svg.appendChild(r2);
    } else {
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("stroke", "none");
      svg.appendChild(svgPath("M4.6 3.2l8.2 4.8-8.2 4.8V3.2z"));
    }
  });
}

function defaultCreateAudio(src: string): AuditionAudioHandle {
  if (typeof Audio !== "undefined") {
    return new Audio(src) as unknown as AuditionAudioHandle;
  }
  const el = document.createElement("audio");
  el.src = src;
  return el as unknown as AuditionAudioHandle;
}

export class LiveGrowthOverlay {
  private activeAudio: AuditionAudioHandle | null = null;
  private activeAudioCleanup: (() => void) | null = null;
  private activeAudioBubbleId: string | null = null;
  private audioRequestSeq = 0;

  private readonly mute = document.createElement("button");

  constructor(private readonly deps: LiveGrowthOverlayDeps) {
    this.mute.type = "button";
    this.mute.className = "quiet-btn pm-lg-mute-btn";
    this.mute.dataset.action = "toggle-mute";
    this.mute.addEventListener("click", deps.onToggleMute);
    deps.hudContainer.appendChild(this.mute);
  }

  stopAudio(): void {
    this.audioRequestSeq += 1;
    const audio = this.activeAudio;
    const cleanup = this.activeAudioCleanup;
    this.activeAudio = null;
    this.activeAudioCleanup = null;
    this.activeAudioBubbleId = null;
    cleanup?.();
    if (audio) {
      try {
        audio.pause();
      } catch {
        // Ignore media pause failures on teardown.
      }
      try {
        if (audio.removeAttribute) audio.removeAttribute("src");
        else audio.src = "";
        audio.load?.();
      } catch {
        // Ignore read-only stub failures.
      }
      this.deps.onAuditionChange?.(false);
    }
    this.deps.store.setPlayingAudio(null);
    this.deps.store.setLoadingAudio(null);
  }

  private async handleToggleBubbleAudio(item: LiveGrowthBubbleItem): Promise<void> {
    const { store } = this.deps;
    const bubbleId = item.payload.bubbleId;

    // Clicking the currently playing bubble pauses it cleanly.
    if (this.activeAudioBubbleId === bubbleId && store.getSnapshot().playingBubbleId === bubbleId) {
      this.stopAudio();
      this.renderBubbles();
      return;
    }

    // Always pause any previously playing bubble audio first.
    this.stopAudio();
    const reqSeq = ++this.audioRequestSeq;

    let safeUrl: string | null = null;
    const inlineCandidate = item.resolvedAudioDataUrl ?? item.payload.audioDataUrl;
    if (isSafeAudioDataUrl(inlineCandidate)) {
      safeUrl = inlineCandidate.trim();
    } else {
      store.setLoadingAudio(bubbleId);
      this.renderBubbles();
      try {
        const fetched = await this.deps.resolveBubbleAudioUrl(item);
        if (reqSeq !== this.audioRequestSeq) return;
        if (isSafeAudioDataUrl(fetched)) {
          safeUrl = fetched.trim();
          store.cacheBubbleAudioDataUrl(bubbleId, safeUrl);
        }
      } catch {
        if (reqSeq !== this.audioRequestSeq) return;
      } finally {
        if (reqSeq === this.audioRequestSeq && store.getSnapshot().loadingAudioBubbleId === bubbleId) {
          store.setLoadingAudio(null);
        }
      }
    }

    if (reqSeq !== this.audioRequestSeq || !store.getSnapshot().bubbles.some((entry) => entry.payload.bubbleId === bubbleId)) return;
    if (!safeUrl) {
      this.renderBubbles();
      return;
    }

    const factory = this.deps.createAudio ?? defaultCreateAudio;
    const audio = factory(safeUrl);
    if (!audio.src) {
      audio.src = safeUrl;
    }

    const onEndedOrError = () => {
      if (this.activeAudio !== audio) return;
      this.stopAudio();
      this.renderBubbles();
    };
    audio.addEventListener("ended", onEndedOrError);
    audio.addEventListener("error", onEndedOrError);

    this.activeAudio = audio;
    this.activeAudioBubbleId = bubbleId;
    this.activeAudioCleanup = () => {
      audio.removeEventListener("ended", onEndedOrError);
      audio.removeEventListener("error", onEndedOrError);
    };

    store.setPlayingAudio(bubbleId);
    this.deps.onAuditionChange?.(true);
    this.renderBubbles();

    try {
      await audio.play();
    } catch {
      if (this.activeAudio === audio) {
        this.stopAudio();
        this.renderBubbles();
      }
    }
  }

  render(): void {
    this.renderHud();
    this.renderBubbles();
  }

  renderHud(): void {
    const snap = this.deps.store.getSnapshot();
    const hud = this.deps.hudContainer;
    const visible = snap.turnActive && !!snap.activeLiveCandidateId;
    hud.classList.toggle("hidden", !visible);
    if (!visible) return;
    this.mute.setAttribute("aria-pressed", String(snap.autoMuted));
    const label = snap.autoMuted ? tr("开启游戏声音", "Unmute Game")
      : snap.muteAwaitingGesture ? tr("点一下画面开启声音", "Click the Stage for Sound")
        : tr("静音", "Mute Game");
    if (this.mute.textContent !== label) this.mute.textContent = label;
  }

  renderBubbles(): void {
    const snap = this.deps.store.getSnapshot();
    const container = this.deps.bubblesContainer;
    const items = snap.bubbles;
    const auditionId = this.activeAudioBubbleId ?? snap.loadingAudioBubbleId;
    if (auditionId && !items.some((item) => item.payload.bubbleId === auditionId)) this.stopAudio();

    container.classList.toggle("hidden", items.length === 0);
    if (items.length === 0) {
      container.replaceChildren();
      return;
    }

    const head = document.createElement("div");
    head.className = "pm-lg-bubbles-head";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "pm-lg-bubbles-toggle";
    toggleBtn.dataset.action = "toggle-bubbles";
    toggleBtn.setAttribute("aria-expanded", String(!snap.bubblesCollapsed));

    const toggleTitle = document.createElement("span");
    toggleTitle.textContent = tr(`实时动态 · ${items.length}`, `Live Feed · ${items.length}`);
    toggleBtn.appendChild(toggleTitle);

    const toggleChevron = document.createElement("span");
    toggleChevron.className = "pm-lg-bubbles-chevron";
    toggleChevron.textContent = snap.bubblesCollapsed ? tr("展开", "Expand") : tr("收起", "Collapse");
    toggleBtn.appendChild(toggleChevron);

    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.deps.store.toggleBubblesCollapsed();
      this.renderBubbles();
    });
    head.appendChild(toggleBtn);

    if (!snap.bubblesCollapsed) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "pm-lg-bubbles-clear";
      clearBtn.dataset.action = "clear-bubbles";
      clearBtn.textContent = tr("清空", "Clear");
      clearBtn.title = tr("清空当前动态卡片", "Clear live feed cards");
      clearBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.stopAudio();
        this.deps.store.dismissAllBubbles();
        this.renderBubbles();
      });
      head.appendChild(clearBtn);
    }

    if (snap.bubblesCollapsed) {
      container.replaceChildren(head);
      return;
    }

    const list = document.createElement("div");
    list.className = "pm-lg-bubbles-list";

    for (const item of items) {
      list.appendChild(this.buildBubbleCard(item, snap.playingBubbleId, snap.loadingAudioBubbleId));
    }

    container.replaceChildren(head, list);
  }

  private buildBubbleCard(
    item: LiveGrowthBubbleItem,
    playingBubbleId: string | null,
    loadingAudioBubbleId: string | null,
  ): HTMLElement {
    const { payload } = item;
    const card = document.createElement("article");
    card.className = "pm-lg-bubble-card";
    card.dataset.bubbleId = payload.bubbleId;
    card.dataset.bubbleKind = payload.kind;

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "pm-lg-bubble-dismiss";
    dismissBtn.dataset.action = "dismiss-bubble";
    dismissBtn.setAttribute("aria-label", tr("关闭动态", "Dismiss card"));
    dismissBtn.textContent = "×";
    dismissBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this.activeAudioBubbleId === payload.bubbleId || loadingAudioBubbleId === payload.bubbleId) {
        this.stopAudio();
      }
      this.deps.store.dismissBubble(payload.bubbleId);
      this.renderBubbles();
    });

    if (payload.kind === "image" || payload.kind === "playtest_screenshot") {
      if (isSafeImageDataUrl(payload.thumbnailDataUrl)) {
        const media = document.createElement("div");
        media.className = "pm-lg-bubble-media";
        const img = document.createElement("img");
        img.className = "pm-lg-bubble-thumb";
        img.src = payload.thumbnailDataUrl;
        img.alt = payload.title;
        media.appendChild(img);
        card.appendChild(media);
      }
      const meta = this.buildBubbleTextBlock(payload.title, payload.subtitle);
      card.appendChild(meta);
      card.appendChild(dismissBtn);
      return card;
    }

    if (payload.kind === "model3d") {
      const row = document.createElement("div");
      row.className = "pm-lg-bubble-row";

      const glyph = document.createElement("span");
      glyph.className = "pm-lg-bubble-glyph";
      glyph.appendChild(createCubeIcon());
      row.appendChild(glyph);

      const subtitle = payload.model3dSummary
        ? formatModel3dMetrics(payload.model3dSummary)
        : payload.subtitle;
      row.appendChild(this.buildBubbleTextBlock(payload.title, subtitle));
      card.appendChild(row);
      card.appendChild(dismissBtn);
      return card;
    }

    if (payload.kind === "vfx") {
      const safePalette = (payload.vfxSummary?.palette ?? []).filter((hex) => isSafeHexColor(hex)).slice(0, 6);
      const layerSubtitle = payload.vfxSummary
        ? `${tr(`${payload.vfxSummary.layerCount} 层特效`, `${payload.vfxSummary.layerCount} VFX layers`)}${payload.subtitle ? ` · ${payload.subtitle}` : ""}`
        : payload.subtitle;
      card.appendChild(this.buildBubbleTextBlock(payload.title, layerSubtitle));

      if (safePalette.length > 0) {
        const swatches = document.createElement("div");
        swatches.className = "pm-lg-vfx-swatches";
        swatches.setAttribute("aria-label", tr("特效配色", "VFX Palette"));
        for (const hex of safePalette) {
          const dot = document.createElement("span");
          dot.className = "pm-lg-vfx-swatch";
          dot.style.backgroundColor = hex;
          dot.title = hex;
          swatches.appendChild(dot);
        }
        card.appendChild(swatches);
      }

      card.appendChild(dismissBtn);
      return card;
    }

    // audio_sfx / audio_music
    const row = document.createElement("div");
    row.className = "pm-lg-bubble-row";

    const isPlaying = playingBubbleId === payload.bubbleId;
    const isLoading = loadingAudioBubbleId === payload.bubbleId;
    const audioBtn = document.createElement("button");
    audioBtn.type = "button";
    audioBtn.className = `pm-lg-audio-btn${isPlaying ? " is-playing" : ""}`;
    audioBtn.dataset.action = "play-audio";
    audioBtn.dataset.audioState = isLoading ? "loading" : isPlaying ? "playing" : "idle";
    audioBtn.disabled = isLoading;
    audioBtn.setAttribute("aria-label", isPlaying ? tr("暂停试听", "Pause preview") : tr("试听音频", "Preview audio"));
    audioBtn.appendChild(createPlayPauseIcon(isPlaying));

    const btnText = document.createElement("span");
    btnText.textContent = isLoading ? tr("加载…", "Loading…") : isPlaying ? tr("暂停", "Pause") : tr("试听", "Play");
    audioBtn.appendChild(btnText);

    audioBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.handleToggleBubbleAudio(item);
    });

    const durationText = formatAudioDurationLabel(payload.durationSec);
    const kindTag = payload.kind === "audio_music" ? tr("背景音乐", "BGM") : tr("音效", "SFX");
    const subParts = [kindTag, durationText, payload.subtitle].filter(Boolean);
    row.appendChild(audioBtn);
    row.appendChild(this.buildBubbleTextBlock(payload.title, subParts.join(" · ")));

    card.appendChild(row);
    card.appendChild(dismissBtn);
    return card;
  }

  private buildBubbleTextBlock(titleText: string, subtitleText?: string): HTMLElement {
    const block = document.createElement("div");
    block.className = "pm-lg-bubble-copy";

    const title = document.createElement("div");
    title.className = "pm-lg-bubble-title";
    title.textContent = titleText;
    block.appendChild(title);

    if (subtitleText) {
      const sub = document.createElement("div");
      sub.className = "pm-lg-bubble-sub";
      sub.textContent = subtitleText;
      block.appendChild(sub);
    }
    return block;
  }

  dispose(): void {
    this.stopAudio();
    this.deps.hudContainer.replaceChildren();
    this.deps.bubblesContainer.replaceChildren();
  }
}
