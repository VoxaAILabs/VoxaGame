/**
 * VoxaGame Official Website — Playable Hero, Real-Time Presets & Honest Download UI
 */
(function () {
  const CFG = window.VOXAGAME_CONFIG;
  if (!CFG) return;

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

  let mode = "poster"; // 'webgl' | 'video' | 'poster'
  let activePreset = "nightline";
  let presetHistory = [];
  let gameReady = false;
  let lowFpsStreak = 0;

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

  function shouldUseVideoFallback() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("fallback") === "video") return true;
    if (params.get("forceWebgl") === "1") return false;
    const isCoarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    const isSmall = window.innerWidth < 900;
    const reducedMotion =
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const lowCores = typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency <= 2;
    return isCoarse || isSmall || reducedMotion || lowCores || !supportsWebGL2();
  }

  function findPreset(id) {
    return CFG.heroPresets.find((p) => p.id === id) || CFG.heroPresets[0];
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

  function activateVideoFallback(reason) {
    if (mode === "video") return;
    mode = "video";
    gameReady = false;

    const frame = document.getElementById("heroGameFrame");
    if (frame) {
      frame.classList.remove("ready");
      frame.hidden = true;
      frame.removeAttribute("src");
    }

    const video = document.getElementById("heroVideo");
    if (video) {
      video.hidden = false;
      video.oncanplay = () => {
        video.classList.add("ready");
      };
      switchVideoPreset(activePreset);
    }

    const hint = document.getElementById("driveHintText");
    if (hint) {
      hint.textContent =
        reason === "low-fps"
          ? "Switched to recorded gameplay for smooth playback · Tap a look below to swap"
          : "Real gameplay capture · Tap any preset below to swap the scene";
    }
    const hud = document.getElementById("liveHudPill");
    if (hud) hud.hidden = true;
  }

  function applyHeroPreset(nextId, opts = {}) {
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
            <span class="chip-dot" aria-hidden="true"></span>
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

    // Prompt bar submit — honest, zero fake AI calls
    const form = document.getElementById("remixForm");
    const input = document.getElementById("remixInput");
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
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

    // Expose safe test hooks
    window.__voxaHero = {
      getMode: () => mode,
      getPreset: () => activePreset,
      isGameReady: () => gameReady,
      applyPreset: (id) => applyHeroPreset(id, { fromChip: true }),
    };

    if (shouldUseVideoFallback()) {
      activateVideoFallback("mobile-or-low-end");
      return;
    }

    // Desktop WebGL2 path: poster renders immediately (<1s), game lazy-loads right after first paint
    mode = "webgl";
    const frame = document.getElementById("heroGameFrame");
    const hudPill = document.getElementById("liveHudPill");
    const speedEl = document.getElementById("liveSpeedVal");
    const stateEl = document.getElementById("liveModeLabel");
    const resetBtn = document.getElementById("hudResetBtn");

    const mountIframe = () => {
      if (!frame || mode !== "webgl") return;
      frame.hidden = false;
      frame.src = `./game/nightline/index.html?embed=1&preset=${encodeURIComponent(activePreset)}`;
    };

    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(mountIframe, { timeout: 220 });
    } else {
      setTimeout(mountIframe, 60);
    }

    // Listen for ready, telemetry, and error messages from embedded game
    window.addEventListener("message", (ev) => {
      const data = ev.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "voxa:webglError") {
        activateVideoFallback("webgl-error");
        return;
      }
      if (data.type === "voxa:ready") {
        gameReady = true;
        frame?.classList.add("ready");
        if (hudPill) hudPill.hidden = false;
        if (activePreset !== data.preset && frame?.contentWindow) {
          frame.contentWindow.postMessage({ type: "voxa:preset", preset: activePreset }, "*");
        }
      } else if (data.type === "voxa:state") {
        if (!gameReady) {
          gameReady = true;
          frame?.classList.add("ready");
          if (hudPill) hudPill.hidden = false;
        }
        if (speedEl) speedEl.textContent = `${data.speedKmh} KM/H`;
        if (stateEl) {
          stateEl.textContent = data.manual ? "Driving" : "Live Demo";
        }
        // Automatic low-FPS safeguard on weak integrated GPUs
        if (typeof data.fps === "number" && data.fps > 0 && data.fps < 12) {
          lowFpsStreak += 1;
          if (lowFpsStreak >= 20) {
            activateVideoFallback("low-fps");
          }
        } else {
          lowFpsStreak = 0;
        }
      }
    });

    resetBtn?.addEventListener("click", () => {
      if (frame?.contentWindow) {
        frame.contentWindow.postMessage({ type: "voxa:reset", autopilot: false }, "*");
      }
    });

    // Forward driving keys immediately from the page without needing an extra click inside the iframe
    const isTypingTarget = (el) => {
      if (!el) return false;
      const tag = (el.tagName || "").toLowerCase();
      return tag === "input" || tag === "textarea" || el.isContentEditable;
    };

    const isHeroVisible = () => window.scrollY < stage.offsetHeight * 0.65;

    window.addEventListener("keydown", (e) => {
      if (mode !== "webgl" || !frame?.contentWindow) return;
      if (isTypingTarget(document.activeElement)) return;
      if (!isHeroVisible()) return;
      const k = e.key.toLowerCase();
      if (!DRIVE_KEYS.has(k)) return;
      if (k.startsWith("arrow") || k === " ") {
        e.preventDefault();
      }
      frame.contentWindow.postMessage({ type: "voxa:key", event: "down", key: k }, "*");
    });

    window.addEventListener("keyup", (e) => {
      if (mode !== "webgl" || !frame?.contentWindow) return;
      const k = e.key.toLowerCase();
      if (!DRIVE_KEYS.has(k)) return;
      frame.contentWindow.postMessage({ type: "voxa:key", event: "up", key: k }, "*");
    });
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
