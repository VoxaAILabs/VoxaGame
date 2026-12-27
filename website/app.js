/**
 * VoxaGame Official Website — Playable Hero, Real-Time Presets & Honest Download UI
 */
(function () {
  const CFG = window.VOXAGAME_CONFIG;
  if (!CFG) return;

  const RUNESPIRE_KEYS = new Set([
    "w",
    "a",
    "s",
    "d",
    "arrowup",
    "arrowdown",
    "arrowleft",
    "arrowright",
    "1",
    "2",
    "3",
    "4",
    "q",
    "e",
    "r",
    " ",
    "j",
    "z",
    "x",
    "b",
    "f",
    "u",
    "c",
  ]);

  const DRIVE_KEYS = new Set([
    "w",
    "a",
    "s",
    "d",
    "arrowup",
    "arrowdown",
    "arrowleft",
    "arrowright",
    " ",
    "shift",
    "r",
    "c",
  ]);

  let activeDemo = "runespire"; // 'runespire' | 'nightline'
  let mode = "poster"; // 'webgl' | 'video' | 'poster'
  let activePreset = "nightline";
  let presetHistory = [];
  let gameReady = false;
  let runespireManual = false;
  let audioMuted = true;
  let userAudioPref = null; // null (auto on takeover) | 'muted' | 'unmuted'
  let lowFpsStreak = 0;
  let demoGeneration = 0;
  let switchHeroDemoFn = null;

  function showToast(msg) {
    const t = document.getElementById("voxaToast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._tm);
    t._tm = setTimeout(() => t.classList.remove("show"), 2200);
  }

  async function copyText(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast(msg || "Copied to clipboard");
  }

  function supportsWebGL2() {
    try {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2");
      return Boolean(gl);
    } catch (_) {
      return false;
    }
  }

  function isTouchViewport() {
    const isCoarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    return isCoarse || window.innerWidth <= 820;
  }

  function shouldUseFallbackMode() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("fallback") === "video") return true;
    if (params.get("forceWebgl") === "1") return false;
    const reducedMotion =
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    return reducedMotion || !supportsWebGL2();
  }

  // Only the two supported locales can cross into the web studio.
  const language = new URLSearchParams(location.search).get("lang");
  const chinese = language === "zh-CN" || (language !== "en-US" && /^zh\b/i.test(navigator.language));
  const localized = (en, zh) => chinese ? zh : en;

  function initHomeLinks() {
    if (!document.getElementById("heroStage")) return;
    const locale = localized("en-US", "zh-CN");
    document.documentElement.lang = locale;
    if (chinese) {
      document.title = "VoxaGame — 先玩一局，再改出你的手感。";
      document.querySelectorAll("[data-zh]").forEach((el) => {
        el.textContent = el.dataset.zh;
      });
      document.querySelector(".nav-links")?.setAttribute("aria-label", "主导航");
      document.getElementById("demoSwitcher")?.setAttribute("aria-label", "3D 游戏演示");
      document.getElementById("presetRow")?.setAttribute("aria-label", "午夜赛线场景预设");
    }
    document.querySelectorAll("[data-studio]").forEach((link) => {
      const url = new URL(link.href);
      url.searchParams.set("lang", locale);
      link.href = url.href;
    });
  }

  function findDemoMeta(id) {
    const items = CFG.heroDemos?.items || [];
    return items.find((d) => d.id === id) || items[0] || {
      id: "runespire",
      title: "Runespire Vale",
      subtitle: "5v5 MOBA",
      iframeTitle: "Play Runespire Vale right in your browser",
      poster: "./assets/hero/hero-runespire.jpg",
      posterAlt: "Runespire Vale — 5v5 dark-fantasy 3D MOBA battle",
    };
  }

  function findPreset(id) {
    return CFG.heroPresets.find((p) => p.id === id) || CFG.heroPresets[0];
  }

  function updateHeroHintCopy(fallbackReason) {
    const hint = document.getElementById("driveHintText");
    if (!hint) return;
    const touch = isTouchViewport();

    if (activeDemo === "runespire") {
      if (mode === "poster" || fallbackReason) {
        hint.textContent = localized("Still preview · WebGL2 required to play", "静态预览 · 试玩需要 WebGL2");
        return;
      }
      if (touch) {
        hint.textContent = localized("Drag to move · Tap skills to cast", "拖动摇杆移动 · 点按释放技能");
      } else {
        hint.innerHTML = localized(
          '<span class="kbd">WASD</span> move · <span class="kbd">1–4</span> skills · <span class="kbd">Space</span> attack',
          '<span class="kbd">WASD</span> 移动 · <span class="kbd">1–4</span> 技能 · <span class="kbd">Space</span> 攻击'
        );
      }
      return;
    }

    if (mode === "video") {
      hint.textContent = localized("Recorded gameplay · Pick a scene below", "实机录像 · 在下方选择场景");
      return;
    }

    if (touch) {
      hint.textContent = localized("Live 3D cruise · Pick a scene below", "实时 3D 巡航 · 在下方选择场景");
    } else {
      hint.innerHTML = localized(
        '<span class="kbd">WASD</span> drive · <span class="kbd">Space</span> drift · <span class="kbd">Shift</span> boost',
        '<span class="kbd">WASD</span> 驾驶 · <span class="kbd">Space</span> 漂移 · <span class="kbd">Shift</span> 加速'
      );
    }
  }

  function updateSwitcherUi() {
    const stage = document.getElementById("heroStage");
    if (stage) stage.setAttribute("data-demo", activeDemo);

    document.querySelectorAll("[data-demo-id]").forEach((btn) => {
      const isSelected = btn.getAttribute("data-demo-id") === activeDemo;
      btn.classList.toggle("is-active", isSelected);
      btn.setAttribute("aria-selected", String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    });

    const remixDockWrap = document.getElementById("remixDockWrap");
    if (remixDockWrap) {
      remixDockWrap.hidden = activeDemo !== "nightline";
    }

    const loadingPill = document.getElementById("stageLoadingPill");
    const loadingLabel = document.getElementById("stageLoadingLabel");
    if (loadingPill) {
      const showSwitchLoader = activeDemo === "nightline" && mode === "webgl" && !gameReady;
      loadingPill.hidden = !showSwitchLoader;
      if (showSwitchLoader && loadingLabel) {
        loadingLabel.textContent = localized("Loading 3D street…", "正在加载赛道…");
      }
    }

    const runespirePill = document.getElementById("runespireHudPill");
    const nightlinePill = document.getElementById("liveHudPill");
    if (runespirePill) {
      runespirePill.hidden = activeDemo !== "runespire" || !gameReady || mode !== "webgl";
    }
    if (nightlinePill) {
      nightlinePill.hidden = activeDemo !== "nightline" || !gameReady || mode !== "webgl";
    }
  }

  function updateRunespireHudState() {
    const label = document.getElementById("runespireModeLabel");
    const btn = document.getElementById("runespireActionBtn");
    if (label) {
      label.textContent = runespireManual ? localized("Playing", "对战中") : localized("Auto-Battle", "自动战斗");
    }
    if (btn) {
      btn.textContent = runespireManual ? localized("Resume Auto", "恢复自动") : localized("Replay", "再来一局");
    }
  }

  function updateAudioButtons() {
    const muted = Boolean(audioMuted);
    for (const id of ["runespireMuteBtn", "nightlineMuteBtn"]) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.classList.toggle("is-muted", muted);
      btn.setAttribute("aria-pressed", String(!muted));
      btn.setAttribute("aria-label", muted ? localized("Unmute game audio", "开启游戏声音") : localized("Mute game audio", "静音"));
      btn.title = btn.getAttribute("aria-label");
    }
  }

  function setAudioMuted(nextMuted, userExplicit) {
    audioMuted = Boolean(nextMuted);
    if (userExplicit) {
      userAudioPref = audioMuted ? "muted" : "unmuted";
    }
    updateAudioButtons();
    const frame = document.getElementById("heroGameFrame");
    if (mode === "webgl" && frame?.contentWindow) {
      frame.contentWindow.postMessage(
        { type: "voxa:mute", muted: audioMuted, userExplicit: Boolean(userExplicit) },
        "*"
      );
    }
  }

  function teardownIframe() {
    const existing = document.getElementById("heroGameFrame");
    if (!existing) return null;

    try {
      existing.contentWindow?.postMessage({ type: "voxa:dispose" }, "*");
    } catch (_) {
      // Ignore cross-origin or already-unloaded frame
    }

    existing.classList.remove("ready");
    existing.hidden = true;
    try {
      existing.src = "about:blank";
    } catch (_) {
      existing.removeAttribute("src");
    }

    // Replace the iframe element cleanly so the browser discards the old WebGL browsing context
    const parent = existing.parentNode;
    const fresh = document.createElement("iframe");
    fresh.id = "heroGameFrame";
    fresh.className = "stage-frame";
    fresh.setAttribute("allow", "autoplay");
    fresh.hidden = true;
    if (parent) {
      parent.replaceChild(fresh, existing);
    }
    return fresh;
  }

  function stopFallbackVideo() {
    const video = document.getElementById("heroVideo");
    if (!video) return;
    video.classList.remove("ready");
    video.hidden = true;
    try {
      video.pause();
    } catch (_) {
      // Ignore pause errors
    }
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.removeAttribute("data-src-active");
  }

  let shareGeneration = 0;
  function resetPresetShare() {
    shareGeneration++;
    const presetLink = document.getElementById("presetLink");
    if (presetLink) presetLink.hidden = true;
    const copy = document.getElementById("copyPreset");
    if (copy) copy.textContent = localized("Copy scene link", "复制场景链接");
  }

  function updatePresetButtons() {
    resetPresetShare();
    document.querySelectorAll("[data-preset-id]").forEach((btn) => {
      const id = btn.getAttribute("data-preset-id");
      const isActive = id === activePreset;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    });
    const undoBtn = document.getElementById("heroUndoBtn");
    if (undoBtn) {
      undoBtn.hidden = presetHistory.length === 0;
    }
  }

  function switchVideoPreset(presetId) {
    const p = findPreset(presetId);
    const poster = document.getElementById("heroPoster");
    const video = document.getElementById("heroVideo");
    if (poster) poster.src = p.poster;
    if (!video) return;
    video.poster = p.poster;
    const currentSrc = video.getAttribute("data-src-active");
    if (currentSrc !== p.video) {
      video.setAttribute("data-src-active", p.video);
      video.src = p.video;
      video.load();
      video.play().catch(() => {});
    }
  }

  function activateFallback(reason) {
    gameReady = false;
    teardownIframe();

    if (activeDemo === "nightline") {
      mode = "video";
      const video = document.getElementById("heroVideo");
      if (video) {
        video.hidden = false;
        video.oncanplay = () => {
          video.classList.add("ready");
        };
        switchVideoPreset(activePreset);
      }
    } else {
      mode = "poster";
      stopFallbackVideo();
      const poster = document.getElementById("heroPoster");
      const meta = findDemoMeta("runespire");
      if (poster) {
        poster.src = meta.poster;
        poster.alt = meta.posterAlt;
      }
    }

    updateSwitcherUi();
    updateHeroHintCopy(reason);
  }

  function applyHeroPreset(nextId, { isUndo = false } = {}) {
    if (activeDemo !== "nightline") return;
    const p = findPreset(nextId);
    if (!p) return;

    if (!isUndo && p.id !== activePreset) {
      presetHistory.push(activePreset);
      if (presetHistory.length > 12) presetHistory.shift();
    }
    activePreset = p.id;
    updatePresetButtons();

    const poster = document.getElementById("heroPoster");
    if (poster) poster.src = p.poster;

    if (mode === "webgl") {
      const frame = document.getElementById("heroGameFrame");
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: "voxa:preset", preset: p.id }, "*");
      }
    } else if (mode === "video") {
      switchVideoPreset(p.id);
    }
  }

  function bootPlayableHero() {
    const stage = document.getElementById("heroStage");
    if (!stage) return;

    const params = new URLSearchParams(window.location.search);
    const urlDemo = params.get("demo");
    if (urlDemo === "nightline" || urlDemo === "runespire") {
      activeDemo = urlDemo;
    }

    const urlPreset = params.get("preset");
    if (urlPreset && CFG.heroPresets.some((p) => p.id === urlPreset)) {
      activePreset = urlPreset;
    }

    const presetLink = document.getElementById("presetLink");
    if (presetLink) {
      presetLink.setAttribute("aria-label", localized("Scene link", "场景链接"));
      presetLink.addEventListener("click", () => presetLink.select());
      document.getElementById("copyPreset")?.addEventListener("click", async (event) => {
        if (activeDemo !== "nightline") return;
        const button = event.currentTarget;
        const gen = ++shareGeneration;
        const link = new URL(CFG.websiteUrl);
        link.search = new URLSearchParams({ demo: "nightline", preset: activePreset, lang: localized("en-US", "zh-CN") });
        link.hash = "";
        presetLink.hidden = true;
        try {
          await navigator.clipboard.writeText(link.href);
          if (gen !== shareGeneration) return;
          button.textContent = localized("Link copied", "链接已复制");
          setTimeout(() => { if (gen === shareGeneration) resetPresetShare(); }, 2200);
        } catch {
          if (gen !== shareGeneration) return;
          presetLink.value = link.href;
          presetLink.hidden = false;
          button.textContent = localized("Copy link below", "请复制下方链接");
          presetLink.focus({ preventScroll: true });
          presetLink.select();
        }
      });
    }

    const presetRow = document.getElementById("presetRow");
    if (presetRow) {
      presetRow.innerHTML =
        CFG.heroPresets
          .map(
            (p) => `
          <button type="button" class="preset-chip${p.id === activePreset ? " active" : ""}" data-preset-id="${p.id}" aria-pressed="${p.id === activePreset}">
            <span>${localized(p.label, p.labelZh)}</span>
            <span class="compact-label">${localized(p.shortLabel, p.labelZh)}</span>
          </button>`
          )
          .join("") +
        `<button type="button" class="undo-chip" id="heroUndoBtn" hidden><span aria-hidden="true">↶</span> ${localized("Undo", "撤销")}</button>`;

      presetRow.querySelectorAll("[data-preset-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          applyHeroPreset(btn.getAttribute("data-preset-id"));
        });
      });

      document.getElementById("heroUndoBtn")?.addEventListener("click", () => {
        if (presetHistory.length === 0) return;
        const prev = presetHistory.pop();
        applyHeroPreset(prev, { isUndo: true });
      });
    }

    const heldKeys = new Map();
    const mountActiveDemo = (deferUntilIdle) => {
      heldKeys.clear();
      resetPresetShare();
      const gen = ++demoGeneration;
      gameReady = false;
      lowFpsStreak = 0;
      runespireManual = false;
      audioMuted = userAudioPref === "unmuted" ? false : true;
      updateRunespireHudState();
      updateAudioButtons();

      const meta = findDemoMeta(activeDemo);
      const poster = document.getElementById("heroPoster");
      if (poster) {
        poster.src = activeDemo === "nightline" ? findPreset(activePreset).poster : meta.poster;
        poster.alt = meta.posterAlt;
      }

      stopFallbackVideo();
      const freshFrame = teardownIframe();
      updateSwitcherUi();

      if (shouldUseFallbackMode()) {
        activateFallback("fallback-mode");
        return;
      }

      mode = "webgl";
      updateSwitcherUi();
      updateHeroHintCopy();

      const loadSrc = () => {
        if (gen !== demoGeneration || mode !== "webgl") return;
        const frame = freshFrame || document.getElementById("heroGameFrame");
        if (!frame) return;
        frame.title = localized(meta.iframeTitle, activeDemo === "runespire" ? "试玩《圣符峡谷》" : "试玩《午夜赛线》");
        frame.hidden = false;
        if (activeDemo === "runespire") {
          const lang = localized("en", "zh-CN");
          frame.src = `./game/runespire/index.html?embed=1&locale=${encodeURIComponent(lang)}`;
        } else {
          frame.src = `./game/nightline/index.html?embed=1&preset=${encodeURIComponent(activePreset)}`;
        }
      };

      if (deferUntilIdle && "requestIdleCallback" in window) {
        window.requestIdleCallback(loadSrc, { timeout: 180 });
      } else if (deferUntilIdle) {
        setTimeout(loadSrc, 40);
      } else {
        requestAnimationFrame(loadSrc);
      }
    };

    const switchHeroDemo = (nextDemoId) => {
      if (nextDemoId !== "runespire" && nextDemoId !== "nightline") return;
      if (nextDemoId === activeDemo) return;
      activeDemo = nextDemoId;
      mountActiveDemo(false);
    };
    switchHeroDemoFn = switchHeroDemo;

    const tabs = Array.from(document.querySelectorAll("[data-demo-id]"));
    tabs.forEach((btn, index) => {
      btn.addEventListener("click", () => {
        switchHeroDemo(btn.getAttribute("data-demo-id"));
      });
      btn.addEventListener("keydown", (event) => {
        if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
        if (typeof next !== "number") return;
        event.preventDefault();
        const tab = tabs[(next + tabs.length) % tabs.length];
        tab.click();
        tab.focus();
      });
    });

    // Expose safe test & inspection hooks
    window.__voxaHero = {
      getDemo: () => activeDemo,
      switchDemo: (id) => switchHeroDemo(id),
      getMode: () => mode,
      getPreset: () => activePreset,
      isGameReady: () => gameReady,
      isManual: () => runespireManual,
      isMuted: () => audioMuted,
      setMuted: (m) => setAudioMuted(Boolean(m), true),
      applyPreset: (id) => applyHeroPreset(id),
    };

    const speedEl = document.getElementById("liveSpeedVal");
    const stateEl = document.getElementById("liveModeLabel");
    const resetBtn = document.getElementById("hudResetBtn");
    const runespireActionBtn = document.getElementById("runespireActionBtn");

    // Listen for ready, telemetry, and error messages from the active embedded game
    window.addEventListener("message", (ev) => {
      const frame = document.getElementById("heroGameFrame");
      if (!frame || ev.source !== frame.contentWindow) return;

      const data = ev.data;
      if (!data || typeof data !== "object") return;

      if (data.type === "voxa:webglError") {
        activateFallback("webgl-error");
        return;
      }

      if (activeDemo === "runespire") {
        if (data.demo && data.demo !== "runespire") return;
        if (data.type === "voxa:ready") {
          gameReady = true;
          frame.classList.add("ready");
          if (userAudioPref === "muted" || userAudioPref === "unmuted") {
            setAudioMuted(userAudioPref === "muted", true);
          } else {
            audioMuted = typeof data.muted === "boolean" ? data.muted : true;
            updateAudioButtons();
          }
          updateSwitcherUi();
        } else if (data.type === "voxa:state") {
          if (!gameReady) {
            gameReady = true;
            frame.classList.add("ready");
          }
          runespireManual = Boolean(data.manual);
          if (typeof data.muted === "boolean") {
            audioMuted = data.muted;
            updateAudioButtons();
          }
          updateRunespireHudState();
          updateSwitcherUi();
        }
        return;
      }

      // Unbound Nightline messages
      if (data.demo && data.demo !== "nightline") return;
      if (data.type === "voxa:ready") {
        gameReady = true;
        frame.classList.add("ready");
        if (userAudioPref === "muted" || userAudioPref === "unmuted") {
          setAudioMuted(userAudioPref === "muted", true);
        } else {
          audioMuted = typeof data.muted === "boolean" ? data.muted : true;
          updateAudioButtons();
        }
        updateSwitcherUi();
        if (activePreset !== data.preset && frame.contentWindow) {
          frame.contentWindow.postMessage({ type: "voxa:preset", preset: activePreset }, "*");
        }
      } else if (data.type === "voxa:state") {
        if (!gameReady) {
          gameReady = true;
          frame.classList.add("ready");
          updateSwitcherUi();
        }
        if (typeof data.muted === "boolean") {
          audioMuted = data.muted;
          updateAudioButtons();
        }
        if (speedEl) speedEl.textContent = `${data.speedKmh} KM/H`;
        if (stateEl) {
          stateEl.textContent = data.manual ? localized("Driving", "驾驶中") : localized("Auto-Cruise", "自动驾驶");
        }
        if (typeof data.fps === "number" && data.fps > 0 && data.fps < 12) {
          lowFpsStreak += 1;
          if (lowFpsStreak >= 20) {
            activateFallback("low-fps");
          }
        } else {
          lowFpsStreak = 0;
        }
      }
    });

    resetBtn?.addEventListener("click", () => {
      const frame = document.getElementById("heroGameFrame");
      if (activeDemo === "nightline" && frame?.contentWindow) {
        frame.contentWindow.postMessage({ type: "voxa:reset", autopilot: false }, "*");
      }
    });

    runespireActionBtn?.addEventListener("click", () => {
      const frame = document.getElementById("heroGameFrame");
      if (activeDemo !== "runespire" || !frame?.contentWindow) return;
      if (runespireManual) {
        frame.contentWindow.postMessage({ type: "voxa:autopilot", enabled: true }, "*");
      } else {
        frame.contentWindow.postMessage({ type: "voxa:reset", autopilot: true }, "*");
      }
    });

    for (const muteId of ["runespireMuteBtn", "nightlineMuteBtn"]) {
      document.getElementById(muteId)?.addEventListener("click", () => {
        setAudioMuted(!audioMuted, true);
      });
    }

    // Forward gameplay keys directly from the page without needing an extra click inside the iframe
    const isTypingTarget = (el) => {
      if (!el) return false;
      const tag = (el.tagName || "").toLowerCase();
      return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
    };

    const isHeroVisible = () => window.scrollY < stage.offsetHeight * 0.65;

    window.addEventListener("keydown", (e) => {
      const frame = document.getElementById("heroGameFrame");
      if (mode !== "webgl" || !frame?.contentWindow) return;
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === " " && document.activeElement?.closest("button,a,[role=button]")) return;
      if (isTypingTarget(document.activeElement)) return;
      if (!isHeroVisible()) return;
      const k = e.key.toLowerCase();
      const allowed = activeDemo === "runespire" ? RUNESPIRE_KEYS : DRIVE_KEYS;
      if (!allowed.has(k)) return;
      if (k.startsWith("arrow") || k === " ") {
        e.preventDefault();
      }
      heldKeys.set(e.code, k);
      frame.contentWindow.postMessage(
        { type: "voxa:key", event: "down", code: e.code, key: k },
        "*"
      );
    });

    const releaseKey = (code) => {
      const k = heldKeys.get(code);
      if (!k) return;
      heldKeys.delete(code);
      const frame = document.getElementById("heroGameFrame");
      if (mode !== "webgl" || !frame?.contentWindow) return;
      frame.contentWindow.postMessage(
        { type: "voxa:key", event: "up", code, key: k },
        "*"
      );
    };
    window.addEventListener("keyup", (e) => releaseKey(e.code));
    window.addEventListener("blur", () => {
      for (const code of heldKeys.keys()) releaseKey(code);
    });

    window.addEventListener("resize", () => {
      updateHeroHintCopy();
    });

    // Initial mount (strictly loads default active demo only)
    mountActiveDemo(true);
  }

  function renderWorlds() {
    const gallery = document.getElementById("worldsGallery");
    if (!gallery) return;
    const playUrl = document.getElementById("playPixelDash").href;
    gallery.innerHTML = CFG.worlds
      .map(
        (w) => `
      <article class="world-piece">
        <div class="world-frame">
          <img src="${w.cover}" alt="${localized(w.name, w.nameZh)}" loading="lazy" />
        </div>
        <div class="world-caption">
          <div class="world-title-row">
            <h3>${localized(w.name, w.nameZh)}</h3>
            ${
              w.playableOnHero
                ? `<a class="world-play-link" href="#top" data-drive-hero>${localized("Drive here ↑", "回到顶部试驾 ↑")}</a>`
                : w.id === "pixel-dash"
                  ? `<a class="world-play-link" href="${playUrl}">${localized("Play & edit ↗", "试玩并改一改 ↗")}</a>`
                  : ""
            }
          </div>
          <p>${localized(w.summary, w.summaryZh)}</p>
        </div>
      </article>`
      )
      .join("");

    gallery.querySelectorAll("[data-drive-hero]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        switchHeroDemoFn?.("nightline");
        window.scrollTo({ top: 0, behavior: "smooth" });
        document.querySelector('[data-demo-id="nightline"]')?.focus({ preventScroll: true });
      });
    });
  }

  function renderDownloadState() {
    // Without a verified snapshot the HTML links still lead to GitHub Releases.
    if (!CFG.version || !CFG.macArm64Url) return;
    document.querySelectorAll("[data-mac-download]").forEach((link) => {
      link.href = CFG.macArm64Url;
    });
    document.querySelectorAll("[data-release-version]").forEach((el) => {
      el.textContent = "v" + CFG.version;
      if (el.matches("a")) el.href = CFG.releasesUrl + "/tag/v" + CFG.version;
    });
    document.querySelectorAll("[data-platform-note]").forEach((el) => {
      el.hidden = false;
    });
  }

  function renderMcpTable() {
    const table = document.getElementById("mcpTable");
    if (!table) return;
    table.innerHTML = CFG.mcpTools
      .map(
        (g) => `
      <div class="mcp-row">
        <div class="mcp-group">${g.group}</div>
        <div class="mcp-tools">${g.tools.join("  ·  ")}</div>
      </div>`
      )
      .join("");
  }

  function initScrollNav() {
    const nav = document.getElementById("topNav");
    const hero = document.getElementById("heroStage");
    if (!nav || !hero) return;

    const onScroll = () => {
      const threshold = Math.max(120, hero.offsetHeight - 80);
      nav.classList.toggle("scrolled", window.scrollY > threshold);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  function initCopyButtons() {
    document.querySelectorAll("[data-copy-source]").forEach((btn) => {
      btn.addEventListener("click", () => {
        copyText(CFG.sourceLaunchCmd, localized("Launch commands copied", "已复制启动命令"));
      });
    });

    document.querySelectorAll("[data-copy-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = document.getElementById(btn.getAttribute("data-copy-target"));
        if (target) {
          copyText(target.textContent.trim(), "Commands copied");
        }
      });
    });
  }

  function boot() {
    initHomeLinks();
    bootPlayableHero();
    renderWorlds();
    renderDownloadState();
    renderMcpTable();
    initScrollNav();
    initCopyButtons();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
