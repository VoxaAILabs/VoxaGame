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

  function resolvePageLocale() {
    const raw = (document.documentElement.lang || "en").trim().toLowerCase();
    return raw.startsWith("zh") ? "zh-CN" : "en";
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
        hint.textContent = "5v5 fantasy MOBA · WebGL2 required for interactive combat";
        return;
      }
      if (touch) {
        hint.textContent = "Drag thumbstick to move · Tap skills to cast";
      } else {
        hint.innerHTML =
          'Press <span class="kbd">WASD</span> to move · <span class="kbd">1–4</span> cast · <span class="kbd">Space</span> attack · Click battlefield to play';
      }
      return;
    }

    if (mode === "video") {
      hint.textContent =
        fallbackReason === "low-fps"
          ? "Switched to recorded gameplay for smooth playback · Tap a look below to swap"
          : "Real gameplay capture · Tap any preset below to swap the scene";
      return;
    }

    if (touch) {
      hint.textContent = "Live 3D street cruise · Tap any look below to remix";
    } else {
      hint.innerHTML =
        'Press <span class="kbd">WASD</span> or <span class="kbd">↑↓←→</span> to drive · <span class="kbd">Space</span> drift · <span class="kbd">Shift</span> boost';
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
        loadingLabel.textContent = "Loading 3D street…";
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

    if (activeDemo !== "nightline") {
      setFeedback("");
    }
  }

  function updateRunespireHudState() {
    const label = document.getElementById("runespireModeLabel");
    const btn = document.getElementById("runespireActionBtn");
    if (label) {
      label.textContent = runespireManual ? "Playing" : "Auto-Battle";
    }
    if (btn) {
      btn.textContent = runespireManual ? "Resume Auto" : "Replay";
    }
  }

  function updateAudioButtons() {
    const muted = Boolean(audioMuted);
    for (const id of ["runespireMuteBtn", "nightlineMuteBtn"]) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.classList.toggle("is-muted", muted);
      btn.setAttribute("aria-pressed", String(!muted));
      btn.setAttribute("aria-label", muted ? "Unmute game audio" : "Mute game audio");
      btn.title = muted ? "Sound off — click to unmute" : "Sound on — click to mute";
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

  function updatePresetButtons() {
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

  function setFeedback(html) {
    const el = document.getElementById("remixFeedback");
    if (!el) return;
    if (!html) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.innerHTML = html;
    el.hidden = false;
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

  function applyHeroPreset(nextId, opts = {}) {
    if (activeDemo !== "nightline") return;
    const p = findPreset(nextId);
    if (!p) return;

    if (!opts.isUndo && p.id !== activePreset) {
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

    if (opts.feedbackHtml !== undefined) {
      setFeedback(opts.feedbackHtml);
    } else if (opts.fromChip) {
      setFeedback("");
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

    const presetRow = document.getElementById("presetRow");
    if (presetRow) {
      presetRow.innerHTML =
        CFG.heroPresets
          .map(
            (p) => `
          <button type="button" class="preset-chip${p.id === activePreset ? " active" : ""}" data-preset-id="${p.id}" aria-pressed="${p.id === activePreset}">
            <span>${p.label}</span>
          </button>`
          )
          .join("") +
        `<button type="button" class="undo-chip" id="heroUndoBtn" hidden>↶ Undo change</button>`;

      presetRow.querySelectorAll("[data-preset-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          applyHeroPreset(btn.getAttribute("data-preset-id"), { fromChip: true });
        });
      });

      document.getElementById("heroUndoBtn")?.addEventListener("click", () => {
        if (presetHistory.length === 0) return;
        const prev = presetHistory.pop();
        applyHeroPreset(prev, {
          isUndo: true,
          feedbackHtml: `Rolled back to <strong>${findPreset(prev).label}</strong> — just like one-click undo inside VoxaGame.`,
        });
      });
    }

    // Prompt bar submit — honest, zero fake AI calls (Nightline context)
    const form = document.getElementById("remixForm");
    const input = document.getElementById("remixInput");
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      if (activeDemo !== "nightline") return;
      const raw = (input?.value || "").trim();
      if (!raw) {
        input?.focus();
        return;
      }
      const lower = raw.toLowerCase();
      const matched = CFG.heroPresets.find((p) => p.keywords.some((kw) => lower.includes(kw)));
      if (matched) {
        applyHeroPreset(matched.id, {
          feedbackHtml: `Switched to the built-in <strong>${matched.label}</strong> preset. In the desktop app, any sentence edits the actual game live — <a href="#download">get VoxaGame</a>.`,
        });
      } else {
        setFeedback(
          `This browser demo only includes the 4 live presets above (no cloud AI here). To reshape a game with your own sentences, <a href="#download">run VoxaGame locally</a>.`
        );
      }
    });

    const heldKeys = new Map();
    const mountActiveDemo = (deferUntilIdle) => {
      heldKeys.clear();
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
        frame.title = meta.iframeTitle;
        frame.hidden = false;
        if (activeDemo === "runespire") {
          const lang = resolvePageLocale();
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
      applyPreset: (id) => applyHeroPreset(id, { fromChip: true }),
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
          stateEl.textContent = data.manual ? "Driving" : "Auto-Cruise";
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
    gallery.innerHTML = CFG.worlds
      .map(
        (w) => `
      <article class="world-piece">
        <div class="world-frame">
          <img src="${w.cover}" alt="${w.name}" loading="lazy" />
        </div>
        <div class="world-caption">
          <div class="world-title-row">
            <h3>${w.name}</h3>
            ${
              w.playableOnHero
                ? `<a class="world-play-link" href="#top" data-drive-hero>Playable right above ↑</a>`
                : ""
            }
          </div>
          <p>${w.summary}</p>
        </div>
      </article>`
      )
      .join("");

    gallery.querySelectorAll("[data-drive-hero]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        switchHeroDemoFn?.("nightline");
        window.scrollTo({ top: 0, behavior: "smooth" });
        document.getElementById("remixInput")?.blur();
      });
    });
  }

  function renderDownloadState() {
    const statusEl = document.getElementById("installerStatus");
    if (!statusEl) return;

    const available = Object.values(CFG.downloads).filter((d) => Boolean(d.directUrl));
    if (available.length > 0) {
      statusEl.innerHTML = `
        <div class="installer-pill">
          <span class="installer-dot live" aria-hidden="true"></span>
          <span>Desktop installers ready for download</span>
        </div>
        <div class="installer-links">
          ${available
            .map(
              (d) =>
                `<a class="btn-outline" href="${d.directUrl}" download>${d.label}</a>`
            )
            .join("")}
        </div>
      `;
    } else {
      statusEl.innerHTML = `
        <div class="installer-pill">
          <span class="installer-dot" aria-hidden="true"></span>
          <span>Desktop installers coming soon (macOS &amp; Windows)</span>
        </div>
        <span>Signed .dmg and .exe builds are on the way. Until then, clone from GitHub and start in a minute with the commands on the right.</span>
      `;
    }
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
        copyText(CFG.sourceLaunchCmd, "Launch commands copied");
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
