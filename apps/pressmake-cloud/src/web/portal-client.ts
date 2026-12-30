/**
 * External browser script served at `/assets/portal-client.js`.
 * Keeping all interactive JS in a same-origin external file lets the Portal keep a strict
 * `script-src 'self'` CSP with zero `'unsafe-inline'` scripts.
 */

import { clearCreatorDrafts } from "./shell.js";

// Strip standalone comments and indentation once, keeping the cold share within its transfer budget.
export const PORTAL_CLIENT_JS = `(function () {
  "use strict";
  ${clearCreatorDrafts}

  function qs(sel, root) {
    return (root || document).querySelector(sel);
  }

  function qsa(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function showStatus(el, msg, isError) {
    if (!el) return;
    el.textContent = msg;
    el.dataset.state = isError ? "error" : "ok";
    el.hidden = false;
  }

  var toastTimer = null;
  function showToast(msg, isError) {
    var toast = document.getElementById("pm-toast");
    if (!toast) return;
    toast.textContent = msg;
    toast.dataset.state = isError ? "error" : "ok";
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.hidden = true;
    }, 3200);
  }

  function isZhLocale() {
    return Boolean(document.documentElement && /^zh\b/i.test(document.documentElement.lang || ""));
  }

  function normalizeGameLocale(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (s.indexOf("zh") === 0) return "zh-CN";
    if (s.indexOf("en") === 0) return "en";
    return "";
  }

  // 1. Copy buttons (play links & manual one-time desktop auth codes)
  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("[data-copy-target],[data-copy-text]") : null;
    if (!btn) return;
    var text = btn.getAttribute("data-copy-text");
    if (!text) {
      var targetId = btn.getAttribute("data-copy-target");
      var target = targetId ? document.getElementById(targetId) : null;
      text = target ? (target.textContent || "").trim() : "";
    }
    if (!text || !navigator.clipboard) return;
    var labelEl = qs("[data-copy-label]", btn) || btn;
    var original = labelEl.textContent;
    var copyKind = btn.getAttribute("data-copy-kind");
    var zh = isZhLocale();
    var toastMsg = zh
      ? (copyKind === "project" ? "已复制稳定链接" : copyKind === "version" ? "已复制版本链接" : "已复制链接")
      : (copyKind === "project" ? "Stable link copied" : copyKind === "version" ? "Version link copied" : "Link copied");
    navigator.clipboard.writeText(text).then(function () {
      labelEl.textContent = zh ? "已复制 \\u2713" : "Copied \\u2713";
      showToast(toastMsg, false);
      setTimeout(function () { labelEl.textContent = original; }, 1600);
    }).catch(function () {});
  });

  // 2. Apple frosted-glass popovers (account menu, login popover, ghost filter dropdowns)
  function closeAllPopovers(exceptId, restoreFocus) {
    qsa("[data-popover-toggle]").forEach(function (trigger) {
      var id = trigger.getAttribute("data-popover-toggle");
      if (!id || id === exceptId) return;
      var panel = document.getElementById(id);
      var focusTrigger = restoreFocus && panel && panel.contains(document.activeElement);
      if (panel) {
        panel.hidden = true;
        panel.style.transform = "";
      }
      trigger.setAttribute("aria-expanded", "false");
      if (focusTrigger) trigger.focus();
    });
  }

  function clampPopoverToViewport(panel) {
    if (!panel || panel.hidden) return;
    panel.style.transform = "";
    var rect = panel.getBoundingClientRect();
    var pad = 12;
    var shiftX = 0;
    if (rect.right > window.innerWidth - pad) {
      shiftX = (window.innerWidth - pad) - rect.right;
    } else if (rect.left < pad) {
      shiftX = pad - rect.left;
    }
    if (shiftX !== 0) {
      panel.style.transform = "translateX(" + Math.round(shiftX) + "px)";
    }
  }

  document.addEventListener("click", function (ev) {
    var trigger = ev.target && ev.target.closest ? ev.target.closest("[data-popover-toggle]") : null;
    if (trigger) {
      ev.preventDefault();
      ev.stopPropagation();
      var targetId = trigger.getAttribute("data-popover-toggle");
      var panel = targetId ? document.getElementById(targetId) : null;
      if (!panel) return;
      var willOpen = panel.hidden;
      closeAllPopovers(willOpen ? targetId : null);
      panel.hidden = !willOpen;
      trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
      if (willOpen) {
        clampPopoverToViewport(panel);
      } else {
        panel.style.transform = "";
      }
      return;
    }

    var insidePopover = ev.target && ev.target.closest ? ev.target.closest(".pm-popover") : null;
    if (!insidePopover) {
      closeAllPopovers(null);
    }
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      closeAllPopovers(null, true);
      var activeSearch = document.activeElement;
      if (activeSearch && activeSearch.classList && activeSearch.classList.contains("pm-search-input")) {
        activeSearch.blur();
      }
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key && ev.key.toLowerCase() === "k") {
      var searchInput = qs(".pm-search-input");
      if (searchInput) {
        ev.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
    }
  });

  // 3. Auto-submit select elements if present
  qsa("[data-auto-submit='true']").forEach(function (selectEl) {
    selectEl.addEventListener("change", function () {
      var form = selectEl.form || (selectEl.closest ? selectEl.closest("form") : null);
      if (form && form.submit) form.submit();
    });
  });

  // 4. Logout button
  document.addEventListener("click", function (ev) {
    var logoutBtn = ev.target && ev.target.closest ? ev.target.closest("[data-logout-btn]") : null;
    if (!logoutBtn || logoutBtn.disabled) return;
    logoutBtn.disabled = true;
    fetch("/api/v1/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" }
    })
      .then(function (res) {
        if (!res.ok) throw new Error("Logout failed");
        clearCreatorDrafts(logoutBtn.dataset?.draftOwner);
        if (typeof BroadcastChannel === "function") {
          var bus = new BroadcastChannel("vg-workspace");
          bus.postMessage({logout:true});
          bus.close();
        }
        window.location.assign("/");
      })
      .catch(function () {
        logoutBtn.disabled = false;
        showToast(isZhLocale() ? "退出登录失败，请稍后重试。" : "Could not sign out. Please try again.", true);
      });
  });

  // 5. One-click Like / Unlike toggle on gallery cards & /g/{releaseId}
  var pendingLikes = new Set();
  function applyLikeState(releaseId, project, data) {
    var liked = Boolean(data.liked);
    var total = data.projectTotalLikeCount ?? data.likeCount;
    var footer = qs("[data-project-totals] [data-total-likes]");
    if (footer) footer.textContent = String(total);
    qsa("[data-like-release-id]").forEach(function (btn) {
      var sameRelease = btn.getAttribute("data-like-release-id") === releaseId;
      if (!sameRelease && (!project || btn.getAttribute("data-like-project") !== project)) return;
      var count = btn.getAttribute("data-release-count") === "true" ? data.likeCount : total;
      if (!sameRelease) {
        count = Number(btn.getAttribute("data-like-count"));
        if (!liked && btn.getAttribute("data-like-attributed") === "true") count = Math.max(0, count - 1);
      }
      if (!liked || (sameRelease && data.changed)) btn.setAttribute("data-like-attributed", String(liked));
      btn.setAttribute("data-liked", liked ? "true" : "false");
      btn.setAttribute("data-like-count", String(count));
      btn.setAttribute("aria-pressed", liked ? "true" : "false");
      if (liked) {
        btn.classList.add("is-liked");
      } else {
        btn.classList.remove("is-liked");
      }
      var iconEl = qs(".pm-like-icon", btn);
      var countEl = qs(".pm-like-count", btn);
      if (iconEl && !qs("svg", iconEl)) {
        iconEl.textContent = liked ? "\\u2665" : "\\u2661";
      }
      if (countEl) countEl.textContent = String(count);
    });
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("[data-like-release-id]") : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    var releaseId = btn.getAttribute("data-like-release-id");
    var project = btn.getAttribute("data-like-project");
    var key = project ? "project:" + project : releaseId;
    if (!releaseId || pendingLikes.has(key)) return;
    var currentlyLiked = btn.getAttribute("data-liked") === "true";
    var method = currentlyLiked ? "DELETE" : "POST";

    pendingLikes.add(key);
    btn.setAttribute("data-pending", "true");
    fetch("/api/v1/releases/" + encodeURIComponent(releaseId) + "/like", {
      method: method,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}"
    })
      .then(function (r) {
        if (r.status === 401) {
          showToast(isZhLocale() ? "请先登录 VoxaGame 后再点赞。" : "Please sign in to VoxaGame to like games.", true);
          return null;
        }
        return r.json();
      })
      .then(function (body) {
        if (!body) return;
        if (body.ok && body.data) {
          applyLikeState(releaseId, project, body.data);
        } else {
          var errMsg = (body.error && body.error.message) || (isZhLocale() ? "点赞操作失败，请稍后重试。" : "Could not update like. Please try again.");
          showToast(errMsg, true);
        }
      })
      .catch(function () {
        showToast(isZhLocale() ? "网络异常，点赞失败。" : "Network error while updating like.", true);
      })
      .finally(function () {
        pendingLikes.delete(key);
        btn.removeAttribute("data-pending");
      });
  });

  var unpublish = document.getElementById("pm-unpublish");
  if (unpublish) {
    var versionName = qs("#pm-unpublish-name", unpublish);
    var versionScope = qs("input", unpublish);
    var scopeLabel = qs("[data-scope-label]", unpublish);
    var scopeNote = qs("#pm-unpublish-note", unpublish);
    var cancelRemoval = qs("[data-cancel]", unpublish);
    var confirmRemoval = qs("[data-confirm]", unpublish);
    var removalStatus = qs("[role=alert]", unpublish);
    var removalEndpoint;
    var versionCount;
    var projectRemoval;

    function renderScope() {
      confirmRemoval.textContent = versionScope.checked ? confirmRemoval.dataset.confirmAll : confirmRemoval.dataset.confirm;
      scopeNote.textContent = versionScope.checked ? scopeNote.dataset.project :
        scopeNote.dataset.single + (versionCount > 1 ? " " + scopeNote.dataset.promote : "");
    }
    versionScope.addEventListener("change", renderScope);
    qsa("[data-open-unpublish]").forEach(function (button) {
      button.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        closeAllPopovers(null, true);
        removalEndpoint = button.dataset.openUnpublish;
        versionCount = Number(button.dataset.versionCount);
        projectRemoval = {
          scope: "project",
          expectedActiveVersionCount: versionCount,
          expectedLatestReleaseId: button.dataset.latestReleaseId,
          expectedReleaseCount: Number(button.dataset.releaseCount)
        };
        versionName.textContent = button.dataset.releaseName;
        versionScope.parentElement.hidden = versionCount < 2;
        versionScope.checked = versionCount > 1 && unpublish.dataset.defaultProject === "true";
        scopeLabel.textContent = scopeLabel.dataset.scopeLabel.replace("{n}", String(versionCount));
        removalStatus.hidden = true;
        renderScope();
        unpublish.showModal();
      });
    });
    cancelRemoval.addEventListener("click", function () { unpublish.close(); });
    unpublish.addEventListener("cancel", function (ev) {
      if (cancelRemoval.disabled) ev.preventDefault();
    });
    confirmRemoval.addEventListener("click", async function () {
      if (confirmRemoval.disabled) return;
      removalStatus.hidden = true;
      versionScope.disabled = cancelRemoval.disabled = confirmRemoval.disabled = true;
      var message = unpublish.dataset.failed;
      try {
        var response = await fetch(removalEndpoint, {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(versionScope.checked ? projectRemoval : { scope: "release" })
        });
        if (response.ok && (await response.json()).ok) {
          if (playShell) window.location.replace("/?mine=1");
          else window.location.reload();
          return;
        }
        if (response.status === 401) message = unpublish.dataset.expired;
        if (response.status === 409) {
          showStatus(removalStatus, unpublish.dataset.changed, true);
          cancelRemoval.disabled = false;
          unpublish.addEventListener("close", function () { window.location.reload(); }, { once: true });
          return;
        }
      } catch (_err) {
        // Keep the dialog and scope intact so a network error is recoverable.
      }
      showStatus(removalStatus, message, true);
      versionScope.disabled = cancelRemoval.disabled = confirmRemoval.disabled = false;
    });
  }

  // 6. Automatic deduplicated view recording on /g/{releaseId}
  var playShell = qs("[data-play-release-id]");
  if (playShell) {
    var playReleaseId = playShell.getAttribute("data-play-release-id");
    var reveal = qs(".pm-reveal");
    if (reveal) watchStage(document.getElementById("pm-game-iframe"), reveal);
    if (playReleaseId) {
      var nonce = "";
      try {
        nonce = window.sessionStorage.getItem("pm_view_nonce") || "";
        if (!nonce) {
          nonce = "web_" + Math.random().toString(36).slice(2, 12) + "_" + Date.now().toString(36);
          window.sessionStorage.setItem("pm_view_nonce", nonce);
        }
      } catch (_e) {
        nonce = "";
      }
      var viewPayload = { source: "portal" };
      if (nonce && nonce.length >= 8) {
        viewPayload.sessionNonce = nonce.slice(0, 64);
      }
      fetch("/api/v1/releases/" + encodeURIComponent(playReleaseId) + "/view", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(viewPayload)
      })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (res && res.ok && res.data && typeof res.data.viewCount === "number") {
            var counterEl = qs("[data-play-view-count]");
            var views = res.data.projectTotalViewCount ?? res.data.viewCount;
            if (counterEl) counterEl.textContent = String(views);
            var footer = qs("[data-project-totals] [data-total-views]");
            if (footer) footer.textContent = String(views);
          }
        })
        .catch(function () {});
    }
  }

  function watchStage(frame, cover) {
    const src = frame.dataset?.src;
    const origin = new URL(src || frame.src).origin;
    const back = qs("[data-back]", cover);
    const hint = qs("span", cover);
    const reload = qs("button", cover);
    const zh = document.documentElement.lang.startsWith("zh");
    qsa("[data-reload]").forEach(button => button.addEventListener("click", () => window.location.reload()));
    // A delayed script must not put the poster back after the CSS fallback.
    if (window.getComputedStyle?.(cover).visibility === "hidden" && !src) return;
    const timers = [
      setTimeout(() => cover.dataset.band = "", 250),
      setTimeout(() => hint.textContent = zh ? "正在打开游戏" : "Opening game", 4000),
      setTimeout(() => {
        hint.textContent = zh ? "比平时久一些" : "Taking longer than usual";
        reload.hidden = false;
        if (back) back.hidden = false;
      }, 15000)
    ];
    function loaded() {
      if (!cover.dataset.state) finish(false);
    }
    function finish(failed) {
      timers.forEach(clearTimeout);
      window.removeEventListener("message", hello);
      delete cover.dataset.band;
      cover.dataset.state = failed ? "error" : "done";
      hint.textContent = failed ? (zh ? "没能打开" : "Couldn't open") : "";
      reload.hidden = !failed;
      if (back) back.hidden = !failed;
    }
    // Legacy documents keep their original URL and bounded load handoff.
    if (!src) {
      timers.push(setTimeout(loaded, 1500));
      frame.addEventListener("load", loaded, {once:true});
      window.addEventListener("load", loaded, {once:true});
      return;
    }
    const identity = {releaseId:playReleaseId, artifactDigest:cover.dataset.digest,
      mountId:crypto.randomUUID(), generation:1};
    const challenge = crypto.randomUUID();
    const config = {identity, challenge, contractVersion:1, parentOrigin:window.location.origin,
      muted:true, inputOwner:false};
    const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
    function matches(m) {
      return m && m.version === 1 && m.releaseId === playReleaseId && !("buildId" in m) &&
        m.mountId === identity.mountId && m.generation === identity.generation &&
        m.artifactDigest === cover.dataset.digest && Number.isSafeInteger(m.seq) && m.seq > 0 &&
        typeof m.requestId === "string" && id.test(m.requestId) &&
        m.payload && typeof m.payload === "object" && !Array.isArray(m.payload);
    }
    function hello(event) {
      const m = event.data;
      if (event.source !== frame.contentWindow || event.origin !== origin || event.ports?.length || !matches(m) ||
          m.type !== "HELLO" || m.requestId !== "hello" || m.payload.declarations?.lifecycle?.version !== 1 ||
          m.payload.challenge !== challenge) return;
      const channel = new MessageChannel();
      const port = channel.port1;
      const envelope = {...identity, version:1};
      let seq = m.seq, painted = false, input = false;
      // The transferred port is the one-time challenge-bound capability.
      // Readiness envelopes on the SDK port carry identity and sequence only.
      port.onmessage = ({data}) => {
        if (!matches(data) || data.seq <= seq) return;
        const payload = data.payload;
        if (data.type === "ERROR" || data.type === "CONTEXT_LOST") {
          if (typeof payload.recoverable !== "boolean") return;
          port.close();
          finish(true);
          return;
        }
        if (cover.dataset.state !== "waiting") return;
        if (data.type === "FIRST_FRAME" && Number.isSafeInteger(payload.width) && payload.width > 0 &&
            Number.isSafeInteger(payload.height) && payload.height > 0) painted = true;
        else if (data.type === "INPUT_READY" && !Object.keys(payload).length) input = true;
        else return;
        seq = data.seq;
        if (painted && input) {
          port.postMessage({...envelope, seq:2, requestId:"start", type:"START", payload:{mode:"title"}});
          // The SDK unlocks suspended audio on a trusted gesture inside the game.
          port.postMessage({...envelope, seq:3, requestId:"sound", type:"SET_MUTED", payload:{muted:false}});
          frame.inert = false;
          finish(false);
        }
      };
      frame.contentWindow.postMessage({...envelope, seq:1, requestId:"hello", type:"READY",
        payload:{challenge:m.payload.challenge}}, origin, [channel.port2]);
      window.removeEventListener("message", hello);
    }
    window.addEventListener("message", hello);
    cover.dataset.state = "waiting";
    frame.inert = true;
    frame.src = src + "#voxaPlay=" + encodeURIComponent(JSON.stringify(config));
  }

  // 7. Fullscreen on /g/{releaseId} and /p/{slug}, without replacing the live iframe.
  var fsBtn = qs("[data-fullscreen-target]");
  var fsTargetEl = fsBtn && document.getElementById(fsBtn.getAttribute("data-fullscreen-target"));
  var fsExitBar = qs("[data-expanded-bar]");
  var fsExitBtn = qs("[data-exit-expanded]");
  var isExpandedFs = false;
  var isNativeFs = false;
  var fullscreenAttempt = null;
  var nativeScroll = null;
  var savedScrollX = 0;
  var savedScrollY = 0;
  var expandedBackground = playShell ? qsa(".pm-play-nav, .pm-cinema-meta") : [];
  var savedBackgroundInert = [];
  var reportedGameOrientation = "";
  var lockedOrientationByShell = false;

  function isCoarseTouchDevice() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(any-pointer: coarse)").matches);
    } catch (_err) {
      return false;
    }
  }

  function tryLockFullscreenLandscape() {
    if (reportedGameOrientation === "portrait") return;
    if (reportedGameOrientation !== "landscape" && !isCoarseTouchDevice()) return;
    try {
      var so = window.screen && window.screen.orientation;
      if (so && typeof so.lock === "function") {
        var locked = so.lock("landscape");
        lockedOrientationByShell = true;
        if (locked && typeof locked.catch === "function") {
          locked.catch(function () { lockedOrientationByShell = false; });
        }
      }
    } catch (_err) {
      lockedOrientationByShell = false;
    }
  }

  function tryUnlockFullscreenOrientation() {
    if (!lockedOrientationByShell) return;
    lockedOrientationByShell = false;
    try {
      var so = window.screen && window.screen.orientation;
      if (so && typeof so.unlock === "function") so.unlock();
    } catch (_err) {}
  }

  function getNativeFullscreenEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function isPlayerNativeFullscreen() {
    var active = getNativeFullscreenEl();
    return active && (active === playShell || active === fsTargetEl);
  }

  function setFullscreenState(mode) {
    playShell.setAttribute("data-fullscreen-state", mode);
    fsBtn.setAttribute("aria-pressed", mode === "idle" ? "false" : "true");
    var zh = isZhLocale();
    var labelText = zh
      ? (mode === "idle" ? "全屏" : "退出全屏")
      : (mode === "idle" ? "Fullscreen" : "Exit fullscreen");
    fsBtn.setAttribute("aria-label", labelText);
    var label = qs("[data-fullscreen-label]", fsBtn);
    if (label) label.textContent = labelText;
    qsa("[data-fullscreen-label]").forEach(function (el) { el.textContent = labelText; });
  }

  function enterExpandedFullscreen() {
    if (isExpandedFs || (reportModal && !reportModal.hidden)) return;
    closeAllPopovers(null);
    savedScrollX = window.scrollX;
    savedScrollY = window.scrollY;
    savedBackgroundInert = expandedBackground.map(function (el) {
      var wasInert = el.inert;
      el.inert = true;
      return wasInert;
    });
    isExpandedFs = true;
    document.documentElement.classList.add("pm-fs-open");
    document.body.classList.add("pm-fs-open");
    playShell.classList.add("is-expanded");
    fsExitBar.hidden = false;
    setFullscreenState("expanded");
    fsExitBtn.focus({ preventScroll: true });
  }

  function exitExpandedFullscreen(restoreFocus) {
    if (!isExpandedFs) return;
    isExpandedFs = false;
    playShell.classList.remove("is-expanded");
    fsExitBar.hidden = true;
    document.documentElement.classList.remove("pm-fs-open");
    document.body.classList.remove("pm-fs-open");
    expandedBackground.forEach(function (el, i) { el.inert = savedBackgroundInert[i]; });
    savedBackgroundInert = [];
    setFullscreenState("idle");
    window.scrollTo(savedScrollX, savedScrollY);
    if (restoreFocus) fsBtn.focus({ preventScroll: true });
  }

  function clearFullscreenAttempt(attempt) {
    if (!attempt || fullscreenAttempt !== attempt) return false;
    fullscreenAttempt = null;
    clearTimeout(attempt.timer);
    return true;
  }

  function exitNativeFullscreen() {
    var exit = document.fullscreenElement ? document.exitFullscreen : document.webkitExitFullscreen;
    if (!exit) return;
    try {
      var result = exit.call(document);
      if (result) result.catch(function () {});
    } catch (_err) {}
  }

  function onNativeFullscreenChange() {
    if (isPlayerNativeFullscreen()) {
      if (fullscreenAttempt) nativeScroll = fullscreenAttempt.scroll;
      clearFullscreenAttempt(fullscreenAttempt);
      exitExpandedFullscreen(false);
      if (reportModal && !reportModal.hidden) {
        exitNativeFullscreen();
        return;
      }
      var stageIsFullscreen = getNativeFullscreenEl() === playShell;
      playShell.classList.toggle("is-native-stage", stageIsFullscreen);
      fsExitBar.hidden = !stageIsFullscreen;
      if (stageIsFullscreen && !isNativeFs) fsExitBtn.focus({ preventScroll: true });
      isNativeFs = true;
      setFullscreenState("native");
      tryLockFullscreenLandscape();
    } else if (isNativeFs) {
      isNativeFs = false;
      tryUnlockFullscreenOrientation();
      playShell.classList.remove("is-native-stage");
      fsExitBar.hidden = true;
      setFullscreenState("idle");
      if (nativeScroll) window.scrollTo(nativeScroll.x, nativeScroll.y);
      nativeScroll = null;
      if (!reportModal || reportModal.hidden) fsBtn.focus({ preventScroll: true });
    }
  }

  function finishFullscreenAttempt(attempt) {
    if (fullscreenAttempt !== attempt) return;
    if (isPlayerNativeFullscreen()) onNativeFullscreenChange();
    else if (clearFullscreenAttempt(attempt)) enterExpandedFullscreen();
  }

  if (playShell && fsBtn && fsTargetEl && fsExitBar && fsExitBtn) {
    document.addEventListener("fullscreenchange", onNativeFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onNativeFullscreenChange);
    document.addEventListener("webkitfullscreenerror", function (ev) {
      if (fullscreenAttempt && fullscreenAttempt.prefixed && ev.target === fullscreenAttempt.target) {
        finishFullscreenAttempt(fullscreenAttempt);
      }
    });

    fsExitBtn.addEventListener("click", function () {
      if (isExpandedFs) exitExpandedFullscreen(true);
      else if (isPlayerNativeFullscreen()) exitNativeFullscreen();
    });

    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (isExpandedFs) {
        ev.preventDefault();
        exitExpandedFullscreen(true);
      } else {
        clearFullscreenAttempt(fullscreenAttempt);
      }
    });

    function triggerFullscreenToggle() {
      if (fullscreenAttempt || (reportModal && !reportModal.hidden)) return;
      if (isExpandedFs) {
        exitExpandedFullscreen(true);
        return;
      }
      if (isPlayerNativeFullscreen()) {
        exitNativeFullscreen();
        return;
      }
      // Fullscreen iframes cannot have padding, so on touch devices the stage owns the safe area and exit.
      var target = isCoarseTouchDevice() ? playShell : fsTargetEl;
      var standard = document.fullscreenEnabled !== false && target.requestFullscreen;
      var prefixed = document.webkitFullscreenEnabled !== false && target.webkitRequestFullscreen;
      var request = standard || prefixed;
      if (typeof request !== "function") {
        enterExpandedFullscreen();
        return;
      }
      var attempt = { target: target, prefixed: !standard, timer: null, scroll: { x: window.scrollX, y: window.scrollY } };
      fullscreenAttempt = attempt;
      try {
        var result = request.call(target);
        var settle = function () { finishFullscreenAttempt(attempt); };
        if (result && typeof result.then === "function") {
          result.then(settle, settle);
        } else if (isPlayerNativeFullscreen()) {
          settle();
        } else if (fullscreenAttempt === attempt) {
          // Older WebKit returns void and can fail without a fullscreen event.
          attempt.timer = setTimeout(settle, 180);
        }
      } catch (_err) {
        finishFullscreenAttempt(attempt);
      }
    }

    fsBtn.addEventListener("click", triggerFullscreenToggle);
    document.addEventListener("click", function (ev) {
      var menuAct = ev.target && ev.target.closest ? ev.target.closest("[data-menu-action]") : null;
      if (!menuAct) return;
      var action = menuAct.getAttribute("data-menu-action");
      closeAllPopovers(null);
      if (action === "fullscreen") {
        triggerFullscreenToggle();
      } else if (action === "report") {
        openReportModal();
      }
    });
  }

  if (playShell && typeof window.addEventListener === "function") {
    window.addEventListener("message", function (ev) {
      var data = ev && ev.data;
      if (!data || data.type !== "pressmake:orientation") return;
      if (data.orientation === "landscape" || data.orientation === "portrait") {
        reportedGameOrientation = data.orientation;
      }
    });
    function postGameLocale(rawLocale) {
      if (!fsTargetEl || !fsTargetEl.contentWindow || typeof fsTargetEl.contentWindow.postMessage !== "function") return;
      var loc = normalizeGameLocale(rawLocale);
      if (!loc) return;
      var targetOrigin = "*";
      try {
        if (fsTargetEl.src) targetOrigin = new URL(fsTargetEl.src).origin;
      } catch (_err) {}
      fsTargetEl.contentWindow.postMessage({ type: "pressmake:set-locale", locale: loc }, targetOrigin);
    }
    if (fsTargetEl && typeof fsTargetEl.addEventListener === "function") {
      fsTargetEl.addEventListener("load", function () {
        try {
          var search = window.location && typeof window.location.search === "string" ? window.location.search : "";
          var m = /(?:^|[?&])lang=([^&]+)/i.exec(search);
          var raw = m && m[1] ? decodeURIComponent(m[1]) : (document.documentElement && document.documentElement.lang);
          postGameLocale(raw);
        } catch (_err) {}
      });
    }
    window.addEventListener("vg-locale", function (ev) {
      if (ev && typeof ev.detail === "string") postGameLocale(ev.detail);
    });
  }

  // 8. Report modal & submission on /g/{releaseId} (supports auto-open via #report)
  var reportModal = document.getElementById("pm-report-modal");
  var openReportBtn = qs("[data-open-report]");
  var closeReportBtn = qs("[data-close-report]");
  var reportForm = document.getElementById("pm-report-form");
  var reportStatus = document.getElementById("pm-report-status");
  var reportWidget = reportForm ? qs("[data-report-turnstile]", reportForm) : null;
  var reportSubmit = reportForm ? qs("button[type='submit']", reportForm) : null;
  var reportBackground = reportModal ? qsa(".pm-play-nav, .pm-play-main") : [];
  var reportScript = null;
  var reportWidgetId = null;
  var reportPending = false;

  function loadReportTurnstile() {
    if (reportScript) return;
    if (reportStatus) reportStatus.hidden = true;
    var script = document.createElement("script");
    reportScript = script;
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    function onScriptFailure() {
      script.remove();
      reportScript = null;
      showStatus(reportStatus, "Verification could not load. Reopen the report to try again.", true);
    }
    script.addEventListener("error", onScriptFailure);
    script.addEventListener("load", function () {
      if (!window.turnstile) onScriptFailure();
      else if (!reportModal.hidden) mountReportWidget();
    });
    document.head.appendChild(script);
  }

  function mountReportWidget() {
    if (!reportWidget || reportWidgetId !== null) return;
    var turnstile = window.turnstile;
    if (!turnstile) {
      loadReportTurnstile();
      return;
    }
    turnstile.ready(function () {
      if (reportModal.hidden || reportWidgetId !== null) return;
      try {
        reportWidgetId = turnstile.render(reportWidget, {
          sitekey: reportWidget.getAttribute("data-sitekey"),
          size: reportWidget.clientWidth < 300 ? "compact" : "normal"
        }) || null;
      } catch (_err) {
        showStatus(reportStatus, "Verification could not load. Refresh the page and try again.", true);
      }
    });
  }
  function openReportModal() {
    if (!reportModal || !reportModal.hidden) return;
    clearFullscreenAttempt(fullscreenAttempt);
    exitExpandedFullscreen(false);
    if (isPlayerNativeFullscreen()) exitNativeFullscreen();
    closeAllPopovers(null);
    reportModal.hidden = false;
    reportBackground.forEach(function (el) { el.inert = true; });
    if (closeReportBtn) closeReportBtn.focus();
    mountReportWidget();
  }
  function closeReportModal() {
    if (!reportModal || reportModal.hidden) return;
    reportModal.hidden = true;
    if (reportWidgetId !== null) {
      window.turnstile.remove(reportWidgetId);
      reportWidgetId = null;
    }
    reportBackground.forEach(function (el) { el.inert = false; });
    if (openReportBtn) openReportBtn.focus();
  }
  if (reportModal && openReportBtn) {
    openReportBtn.addEventListener("click", openReportModal);
  }
  if (reportModal && closeReportBtn) {
    closeReportBtn.addEventListener("click", closeReportModal);
  }
  if (reportModal) {
    reportModal.addEventListener("click", function (ev) {
      if (ev.target === reportModal) closeReportModal();
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !reportModal.hidden) closeReportModal();
    });
    if (window.location.hash === "#report") {
      openReportModal();
    }
    window.addEventListener("hashchange", function () {
      if (window.location.hash === "#report") openReportModal();
    });
  }

  if (reportForm) {
    reportForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (reportPending) return;
      var endpoint = reportForm.getAttribute("data-endpoint");
      var reasonEl = qs("[name='reason']", reportForm);
      var detailsEl = qs("[name='details']", reportForm);
      var tokenEl = qs("[name='cf-turnstile-response']", reportForm) || qs("[name='turnstileToken']", reportForm);
      var token = tokenEl ? String(tokenEl.value || "").trim() : "";
      if (!endpoint) return;
      if (!token) {
        showStatus(reportStatus, "Complete the verification before submitting.", true);
        return;
      }
      var submittedWidgetId = reportWidgetId;
      reportPending = true;
      if (reportSubmit) reportSubmit.disabled = true;
      showStatus(reportStatus, "Submitting report...", false);
      fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reason: reasonEl ? reasonEl.value : "other",
          details: detailsEl ? detailsEl.value : "",
          turnstileToken: token
        })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data && data.ok) {
            showStatus(
              reportStatus,
              data.data && data.data.autoHidden
                ? "Report received. This game has been automatically hidden pending review."
                : "Report received. Thank you for helping keep VoxaGame Cloud safe.",
              false
            );
            reportForm.reset();
          } else {
            showStatus(reportStatus, (data && data.error && data.error.message) || "Failed to submit report.", true);
          }
        })
        .catch(function () {
          showStatus(reportStatus, "Network error while submitting report.", true);
        })
        .finally(function () {
          reportPending = false;
          if (reportSubmit) reportSubmit.disabled = false;
          if (submittedWidgetId !== null && submittedWidgetId === reportWidgetId) {
            window.turnstile.reset(submittedWidgetId);
          }
        });
    });
  }

  // 9. Desktop Sign-In Email OTP flow on /auth/desktop
  var authRoot = document.getElementById("pm-desktop-auth");
  if (authRoot) {
    var intent = authRoot.getAttribute("data-intent") || "desktop";
    var desktopState = authRoot.getAttribute("data-desktop-state") || "";
    var codeChallenge = authRoot.getAttribute("data-code-challenge") || "";
    var callbackPortRaw = authRoot.getAttribute("data-callback-port") || "";
    var callbackPort = callbackPortRaw ? Number(callbackPortRaw) : undefined;

    var reqForm = document.getElementById("pm-otp-request-form");
    var verifyForm = document.getElementById("pm-otp-verify-form");
    var authStatus = document.getElementById("pm-auth-status");
    var codePanel = document.getElementById("pm-manual-code-panel");
    var codeDisplay = document.getElementById("pm-desktop-code-value");
    var verifiedEmail = "";

    if (reqForm) {
      reqForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var emailInput = qs("[name='email']", reqForm);
        var tokenInput = qs("[name='cf-turnstile-response']", reqForm) || qs("[name='turnstileToken']", reqForm);
        var email = emailInput ? String(emailInput.value || "").trim() : "";
        var turnstileToken = tokenInput ? String(tokenInput.value || "").trim() : "";
        var payload = {
          email: email,
          turnstileToken: turnstileToken,
          intent: intent
        };
        if (intent === "desktop") {
          payload.desktopState = desktopState;
          payload.codeChallenge = codeChallenge;
          if (callbackPort) payload.desktopCallbackPort = callbackPort;
        }
        showStatus(authStatus, "Sending 6-digit verification code...", false);
        fetch("/api/v1/auth/email/request-otp", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (r) { return r.json(); })
          .then(function (res) {
            if (res && res.ok) {
              verifiedEmail = email;
              showStatus(authStatus, "Code sent! Check your inbox and enter the 6-digit code below.", false);
              if (verifyForm) verifyForm.hidden = false;
            } else {
              showStatus(authStatus, (res && res.error && res.error.message) || "Could not send code.", true);
            }
          })
          .catch(function () {
            showStatus(authStatus, "Network error while requesting code.", true);
          });
      });
    }

    if (verifyForm) {
      verifyForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var codeInput = qs("[name='code']", verifyForm);
        var emailInput = reqForm ? qs("[name='email']", reqForm) : null;
        var email = verifiedEmail || (emailInput ? String(emailInput.value || "").trim() : "");
        var code = codeInput ? String(codeInput.value || "").trim() : "";
        var payload = {
          email: email,
          code: code,
          intent: intent
        };
        if (intent === "desktop") {
          payload.desktopState = desktopState;
          payload.codeChallenge = codeChallenge;
          if (callbackPort) payload.desktopCallbackPort = callbackPort;
        }
        showStatus(authStatus, "Verifying code...", false);
        fetch("/api/v1/auth/email/verify-otp", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (r) { return r.json(); })
          .then(function (res) {
            if (res && res.ok && res.data) {
              if (res.data.desktopAuthCode && codePanel && codeDisplay) {
                codeDisplay.textContent = res.data.desktopAuthCode;
                codePanel.hidden = false;
              }
              if (res.data.desktopRedirectUrl) {
                showStatus(authStatus, "Signed in! Returning to VoxaGame Desktop...", false);
                window.location.assign(res.data.desktopRedirectUrl);
              } else if (intent === "desktop") {
                showStatus(authStatus, "Signed in! Copy your one-time code below into VoxaGame Desktop.", false);
              } else {
                showStatus(authStatus, "Signed in! Redirecting...", false);
                window.location.assign("/");
              }
            } else {
              showStatus(authStatus, (res && res.error && res.error.message) || "Verification failed.", true);
            }
          })
          .catch(function () {
            showStatus(authStatus, "Network error while verifying code.", true);
          });
      });
    }
  }
  // 10. Mobile play shell anti-zoom guard (prevents iOS pinch/double-tap zoom on play pages)
  if (document.body && document.body.classList && document.body.classList.contains("pm-page-play")) {
    var isEditablePlayTarget = function (t) {
      if (!t || typeof t !== "object") return false;
      var tag = typeof t.tagName === "string" ? t.tagName.toUpperCase() : "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(t.isContentEditable);
    };
    var preventPlayGesture = function (ev) {
      if (ev && ev.cancelable) ev.preventDefault();
    };
    document.addEventListener("gesturestart", preventPlayGesture, { passive: false });
    document.addEventListener("gesturechange", preventPlayGesture, { passive: false });
    document.addEventListener("gestureend", preventPlayGesture, { passive: false });
    var preventPlayMultiTouch = function (ev) {
      if (ev && ev.touches && ev.touches.length >= 2 && ev.cancelable && !isEditablePlayTarget(ev.target)) {
        ev.preventDefault();
      }
    };
    document.addEventListener("touchstart", preventPlayMultiTouch, { passive: false });
    document.addEventListener("touchmove", preventPlayMultiTouch, { passive: false });
    document.addEventListener("dblclick", function (ev) {
      if (ev && ev.cancelable && !isEditablePlayTarget(ev.target)) ev.preventDefault();
    }, { passive: false });
  }
})();
`.replace(/^ *\/\/.*$/gm, "").replace(/^ +/gm, "");

// Only the English gallery requests these translations.
export const GALLERY_EN_JS = `(function () {
  "use strict";
  // Translate only fixed community chrome. Project titles, author names and
  // descriptions are untrusted user text and are never traversed here.
  if (document.documentElement && document.documentElement.lang === "en-US" && document.querySelector(".pm-gallery-stage")) {
    var words = {
      "登录":"Sign in","我的发布":"My releases","全部社区作品":"All games","退出登录":"Sign out",
      "使用 GitHub 登录":"Continue with GitHub","登录 VoxaGame":"Sign in to VoxaGame",
      "同步你的发布作品与点赞收藏":"Sync your games and likes",
      "支持在 VoxaGame 桌面端一键发布 2D / 3D 作品":"Publish 2D and 3D games from VoxaGame Desktop",
      "最新":"Latest","最多浏览":"Most viewed","最多点赞":"Most liked","全部时间":"All time","本周":"This week","本月":"This month",
      "全部类型":"All types","仅看 3D":"3D only","仅看 2D":"2D only","试玩":"Play","可改编":"Remixable","加载更多":"Load more",
      "仅看我的发布":"My releases","显示全部历史版本":"All versions","只看最新版":"Latest only",
      "登录查看我的发布":"Sign in to view your games","登录 VoxaGame 账号后，可管理并预览你发布的所有公开与私密（Unlisted）作品。":"Manage your public and unlisted games after signing in.",
      "返回全部社区作品":"Back to all games","还没有发布的作品":"No published games yet","没有找到符合条件的作品":"No matching games",
      "在 VoxaGame 桌面端一键发布你的第一个 2D / 3D 网页游戏，即可在此浏览与分享。":"Publish your first game to see it here.",
      "试试切换时间范围、作品类型或清空搜索关键词。":"Try another time range or game type, or clear your search.",
      "查看全部社区作品":"Browse all games"
    };
    document.querySelectorAll(".pm-signin-btn,.pm-pop-cta span,.pm-pop-foot,#pm-login-pop .pm-pop-name,#pm-login-pop .pm-pop-sub,.pm-sort-tab,.pm-pop-item span,.pm-ghost-btn span,.pm-play-glass span,.pm-card-remixable span,.pm-load-more a,.pm-empty h2,.pm-empty p,.pm-empty a:not(.primary),.pm-empty a span,.pm-mine-controls a span,.pm-history").forEach(function(el){
      var value=el.textContent.trim();
      if(Object.prototype.hasOwnProperty.call(words,value))el.textContent=words[value];
    });
    var searchField=document.querySelector(".pm-search-input");
    if(searchField){
      searchField.placeholder="Search games or creators";
      searchField.setAttribute("aria-label",searchField.placeholder);
    }
  }
})();`;

// Minimal same-origin locale relay for chromeless desktop embed shells (`/g/:id?embed=1`).
export const EMBED_LOCALE_JS = `(function () {
  "use strict";
  var frame = document.getElementById("pm-embed-iframe");
  if (!frame) return;
  function normalize(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (s.indexOf("zh") === 0) return "zh-CN";
    if (s.indexOf("en") === 0) return "en";
    return "";
  }
  function sandboxOrigin() {
    try {
      return frame.src ? new URL(frame.src).origin : "";
    } catch (_err) {
      return "";
    }
  }
  function forward(loc) {
    var origin = sandboxOrigin();
    if (!loc || !origin || !frame.contentWindow || typeof frame.contentWindow.postMessage !== "function") return;
    try {
      frame.contentWindow.postMessage({ type: "pressmake:set-locale", locale: loc }, origin);
    } catch (_err) {}
  }
  var m = /(?:^|[?&])lang=([^&]+)/i.exec((window.location && window.location.search) || "");
  var current = normalize(m && m[1] ? decodeURIComponent(m[1]) : (document.documentElement && document.documentElement.lang));
  if (typeof frame.addEventListener === "function") {
    frame.addEventListener("load", function () { forward(current); });
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("message", function (ev) {
      if (!ev || ev.source !== window.parent) return;
      var data = ev.data;
      if (!data || data.type !== "pressmake:set-locale" || typeof data.locale !== "string") return;
      var next = normalize(data.locale);
      if (!next) return;
      current = next;
      if (document.documentElement) {
        document.documentElement.lang = next === "zh-CN" ? "zh-CN" : "en-US";
      }
      forward(next);
    });
  }
})();`;
