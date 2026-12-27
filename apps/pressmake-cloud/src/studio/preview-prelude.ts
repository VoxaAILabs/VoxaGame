import {
  FAULT_BUNDLE_PATH, FAULT_TEXT, SENSITIVE_FAULT_PATH, SENSITIVE_FAULT_TEXT,
  MAX_PRIVATE_COVER_BYTES, MAX_RUNTIME_FAULTS, STUDIO_PREVIEW_CHANNEL, type PrivatePreviewIdentity,
} from "@pressmake/protocol/studio";

// validateSafeRelativeArtifactPath reserves api/v1/ at seal time. Only the
// authenticated preview file handler can answer this nested path.
export const PRELUDE_PATH = "api/v1/studio-preview-prelude.js";

export function injectPreviewPrelude(body: ReadableStream<Uint8Array>) {
  // A parser-blocking script before every byte of game markup (including
  // scripts outside <head>). Keep standards mode and the original byte stream.
  const tag = new TextEncoder().encode('<!doctype html><script src="./' + PRELUDE_PATH + '"></script>');
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(controller) { controller.enqueue(tag); },
  }));
}

interface Bootstrap {
  identity: PrivatePreviewIdentity;
  slots?: string[];
  challenge: string;
  expiresAt: string;
  parentOrigin: string;
  origin: string;
}

// Static source, separate from user HTML. The grant values are all validated
// by the Worker and contain neither a capability nor its path.
export function previewPrelude(binding: Bootstrap): string {
  return "(" + install + ")(" + JSON.stringify(binding) + ");";
}

const install = String.raw`function install(binding) {
  "use strict";
  const { identity, parentOrigin, challenge, expiresAt, origin } = binding;
  const expires = Date.parse(expiresAt);
  if (window === parent || location.origin !== origin || location.search ||
      !location.hash.startsWith("#voxaPlay=") || location.hash.length > 4096 ||
      !(expires > Date.now())) return;
  function matches(id) {
    return id && Object.keys(id).length === 4 && id.buildId === identity.buildId &&
      id.artifactDigest === identity.artifactDigest && id.mountId === identity.mountId &&
      id.generation === identity.generation;
  }
  let config;
  try { config = JSON.parse(decodeURIComponent(location.hash.slice("#voxaPlay=".length))); }
  catch { return; }
  if (!config || Object.keys(config).length !== 6 || !matches(config.identity) ||
      config.contractVersion !== 1 || config.inputOwner !== false || config.muted !== true ||
      config.parentOrigin !== parentOrigin || config.challenge !== challenge) return;

  // The canvas is in the private frame's document. A parent iframe rule cannot
  // style its UA focus indicator. Leave authored controls and public builds alone.
  if (typeof document !== "undefined" && document.head) {
    const style = document.createElement("style");
    style.textContent = ":where(canvas):focus{outline:none}:where(canvas):focus-visible{outline:1px solid #ffffff40;outline-offset:-1px}";
    document.head.appendChild(style);
  }

  const channel = "${STUDIO_PREVIEW_CHANNEL}";
  const root = new URL(".", location.href).href;
  const pending = [];
  const seen = new Set();
  let port, sdk, closed = false, ready = false, used = false, inbound = 1, seq = 0;
  const active = () => !closed && Date.now() < expires;
  const timer = setTimeout(close, expires - Date.now());
  const base = {channel, identity, challenge, expiresAt};
  function emit(data, transfer = []) {
    if (!active()) return;
    const message = {...base, ...data, seq: ++seq};
    if (data.type === "hello") parent.postMessage(message, parentOrigin);
    else if (port) port.postMessage(message, transfer);
    else if (pending.length <= ${MAX_RUNTIME_FAULTS}) pending.push(message);
  }

  // Only a game canvas can be copied. An authored deterministic action probe
  // calls this hook immediately after drawing each real active/control frame.
  const phases = new Set(["before", "peak", "after", "no_input"]);
  const interrupts = ["pointerdown", "touchstart", "keydown", "wheel", "blur"];
  let interrupted = false;
  function yieldDevice() {
    if (interrupted) return;
    interrupted = true;
    phases.clear();
    emit({type:"device_yield"});
  }
  function interrupt(event) { if (event.isTrusted) yieldDevice(); }
  function visibility() { if (document.hidden) yieldDevice(); }
  for (const name of interrupts) addEventListener(name, interrupt, true);
  if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", visibility);
  const draws = new Map();
  // Diagnostic only. Require a completed same-mount resource load and a
  // visible draw under the live scene root in this render turn.
  window.__VOXA_REVIEW_DRAW__ = (path, mesh, scene, renderer) => {
    if (!active() || !phases.size || !port || typeof path !== "string" || path.length > 256 ||
        !mesh?.isMesh || !mesh.geometry?.attributes?.position?.count || !scene?.isScene ||
        !renderer?.info?.render?.calls || draws.size >= 8) return;
    let parent = mesh;
    for (let i = 0; i < 64 && parent && parent !== scene; i++) {
      if (!parent.visible) return;
      parent = parent.parent;
    }
    if (parent !== scene || !scene.visible) return;
    const url = new URL(path, root);
    if (!url.href.startsWith(root) || !performance.getEntriesByName(url.href, "resource")
        .some(entry => entry.responseEnd && entry.decodedBodySize > 0)) return;
    draws.set(path, renderer.domElement);
    queueMicrotask(() => draws.delete(path));
  };
  window.__VOXA_REVIEW_FRAME__ = (canvas, sample) => {
    if (!active() || !ready || !port || !phases.has(sample?.phase) || document.hidden ||
        !(canvas instanceof HTMLCanvasElement) || canvas.ownerDocument !== document || !canvas.isConnected) return false;
    const {width,height} = canvas;
    if (!width || !height || width > 4096 || height > 4096 || width * height > 2097152) return false;
    try {
      const copy = document.createElement("canvas");
      copy.width = width;
      copy.height = height;
      const context = copy.getContext("2d");
      context.drawImage(canvas, 0, 0);
      const pixels = context.getImageData(0, 0, width, height).data.buffer;
      phases.delete(sample.phase);
      const rendered = Array.from(draws).filter(entry => entry[1] === canvas).map(entry => entry[0]);
      emit({type:"device_pixels", sample:{...sample,width,height,rendered}, pixels}, [pixels]);
      return true;
    } catch { return false; }
  };

  // Keep only the most recent real pointer gesture, inside this mount. No
  // typing, DOM text, game labels or images. Read only on a parent request.
  let down, recent, forgetTimer, sampleTimer;
  function forget() {
    clearTimeout(forgetTimer);
    clearTimeout(sampleTimer);
    down = recent = undefined;
  }
  const selectors = new Map();
  async function declared(out, metrics) {
    if (!binding.slots?.length || !metrics || !crypto.subtle) return;
    const values = binding.slots.map(() => null);
    const names = Object.keys(metrics).slice(0, 64).filter(k => /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(k));
    await Promise.all(names.map(async name => {
      // Resolve only fixed selectors. Never send game-provided keys.
      if (!selectors.has(name)) {
        if (selectors.size >= 128) return;
        const bytes = new TextEncoder().encode(challenge + ":" + name);
        selectors.set(name, crypto.subtle.digest("SHA-256", bytes).then(buffer =>
          binding.slots.indexOf(Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2,"0")).join(""))));
      }
      // Take the scalar now, before an asynchronous lookup can cross the
      // game handler. A game may return the same mutable metrics each time.
      const descriptor = Object.getOwnPropertyDescriptor(metrics, name);
      const value = descriptor?.value;
      if (typeof value !== "boolean" && typeof value !== "number") return;
      const index = await selectors.get(name);
      if (index < 0) return;
      if (typeof value === "boolean") values[index] = value;
      else if (Number.isFinite(value) && Math.abs(value) <= 1e8) values[index] = Math.round(value * 100) / 100;
    }));
    if (values.some(v => v !== null)) out.declared = values;
  }
  function snapshot() {
    try {
      const s = window.__PRESSMAKE__?.getSnapshot?.();
      if (!s || typeof s !== "object") return;
      const out = {};
      if (["menu","title","playing","paused","won","lost","cleared","failed","gameover"].includes(s.phase))
        out.phase = s.phase;
      if (Number.isSafeInteger(s.tick) && s.tick >= 0) out.tick = s.tick;
      for (const key of ["score","hull","playerX","playerY"]) {
        const v = s.metrics?.[key];
        if (Number.isFinite(v) && Math.abs(v) <= 1e8) out[key] = Math.round(v * 100) / 100;
      }
      if (binding.slots?.length) declared(out, s.metrics).catch(() => {});
      if (binding.slots?.length || Object.keys(out).length) return out;
    } catch {}
  }
  function point(e) {
    return {x:Math.round(e.clientX / innerWidth * 1000) / 1000, y:Math.round(e.clientY / innerHeight * 1000) / 1000};
  }
  function pointer(e) {
    if (!e.isTrusted || !active() || !ready || !port || document.hidden) return;
    if (e.type === "pointercancel" || !e.isPrimary || e.button !== 0 ||
        e.composedPath().some(el => el.isContentEditable || el.matches?.("input,textarea,select,[role=textbox]"))) return forget();
    if (e.type === "pointerdown") {
      forget();
      down = {id:e.pointerId, start:performance.now(), from:point(e), before:snapshot(),
        viewport:{width:innerWidth,height:innerHeight}};
      forgetTimer = setTimeout(forget, 10000);
    } else if (down && down.id === e.pointerId) {
      const {from, start, before, viewport} = down;
      forget();
      if (viewport.width !== innerWidth || viewport.height !== innerHeight) return;
      const to = point(e);
      const action = Math.hypot((to.x-from.x)*innerWidth,(to.y-from.y)*innerHeight) > 6 ? "drag" : "tap";
      const durationMs = Math.round(performance.now() - start);
      const entry = recent = {start, gesture:{action, pointer:e.pointerType, from, to, viewport,
        durationMs, elapsedMs:durationMs, ...(before ? {before} : {})}};
      sampleTimer = setTimeout(() => {
        if (recent !== entry || document.hidden || !active()) return;
        const after = snapshot();
        if (after) Object.assign(entry.gesture, {after, elapsedMs:Math.round(performance.now() - start)});
      }, 180);
      forgetTimer = setTimeout(forget, 15000);
    }
  }
  const pointers = ["pointerdown","pointerup","pointercancel"];
  for (const name of pointers) addEventListener(name, pointer, true);
  addEventListener("resize", forget);
  if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", forget);

  function report(kind, text, error, event) {
    if (!active() || seen.size >= ${MAX_RUNTIME_FAULTS}) return;
    const frames = [];
    function add(url, line, col) {
      if (typeof url !== "string" || !url.startsWith(root) || frames.length >= 6) return;
      const file = url.slice(root.length);
      if (file.length > 200 || file.startsWith("api/v1/") ||
          !${FAULT_BUNDLE_PATH}.test(file) || ${SENSITIVE_FAULT_PATH}.test(file) ||
          !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(col) || col < 1) return;
      if (!frames.some(f => f.file === file && f.line === line && f.col === col)) frames.push({file, line, col});
    }
    if (event) add(event.filename, event.lineno, event.colno);
    try {
      if (typeof error?.stack === "string") {
        for (const row of error.stack.slice(0, 8192).split("\n").slice(0, 20)) {
          const match = /(https:\/\/[^\s()]+):(\d+):(\d+)\)?$/.exec(row);
          if (match) add(match[1], Number(match[2]), Number(match[3]));
        }
      }
    } catch {}
    let message = {error:"Runtime error", rejection:"Unhandled rejection",
      resource:"Resource load failed", webgl:"WebGL context lost"}[kind];
    if (typeof text === "string" && text.length <= 320 && text.trim() &&
        ${FAULT_TEXT}.test(text) && new TextEncoder().encode(text).length <= 320 &&
        !${SENSITIVE_FAULT_TEXT}.test(text)) {
      message = text.trim();
    }
    const key = JSON.stringify([kind, message, frames[0]]);
    if (seen.has(key)) return;
    seen.add(key);
    emit({type:"fault", phase:ready ? "playing" : "boot", kind, message, frames});
  }
  function failure(e) {
    if (e.target !== window) report("resource");
    else report("error", e.message, e.error, e);
  }
  function rejected(e) {
    try { report("rejection", typeof e.reason === "string" ? e.reason : e.reason?.message, e.reason); }
    catch { report("rejection"); }
  }
  function lost() { report("webgl"); }
  function valid(msg) {
    return msg && msg.channel === channel && matches(msg.identity) && msg.challenge === challenge &&
      msg.expiresAt === expiresAt && Number.isSafeInteger(msg.seq);
  }
  async function control(event) {
    const msg = event.data;
    if (!active()) return close();
    if (!valid(msg) || msg.seq <= inbound || event.ports.length) return;
    if (msg.type === "dispose" && Object.keys(msg).length === 6) return close();
    if (msg.type === "read_moment" && Object.keys(msg).length === 7 && ready &&
        typeof msg.requestId === "string" && /^[a-zA-Z0-9][\w-]{0,127}$/.test(msg.requestId)) {
      inbound = msg.seq;
      const selected = recent;
      if (selected) {
        const wait = selected.start + selected.gesture.durationMs + 200 - performance.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      }
      const gesture = selected && recent === selected && !document.hidden &&
        performance.now() - selected.start < 15000 ? selected.gesture : null;
      if (selected === recent) forget();
      return emit({type:"moment", requestId:msg.requestId, gesture});
    }
    if (msg.type !== "capture_cover" || Object.keys(msg).length !== 7 || used ||
        typeof msg.requestId !== "string" || !/^[a-zA-Z0-9][\w-]{0,127}$/.test(msg.requestId)) return;
    inbound = msg.seq;
    used = true;
    const requestId = msg.requestId;
    // Already sealed games can pair an older SDK hidden flag with a template that expects active.
    function coverToggle(event) {
      const detail = event.detail;
      if (detail?.requestId === requestId && typeof detail.hidden === "boolean" &&
          detail.active === undefined && Object.isExtensible(detail)) detail.active = detail.hidden;
    }
    addEventListener("pressmake:capture-clean-cover", coverToggle, true);
    try {
      const blob = ready && await sdk?.capture(requestId);
      if (blob && blob.size > 0 && blob.size <= ${MAX_PRIVATE_COVER_BYTES} && /^image\/(webp|jpeg|png)$/.test(blob.type)) {
        const bytes = await blob.arrayBuffer();
        return emit({type:"cover", requestId, mimeType:blob.type, bytes}, [bytes]);
      }
    } catch {} finally {
      removeEventListener("pressmake:capture-clean-cover", coverToggle, true);
    }
    emit({type:"capture_failed", requestId});
  }
  function connect(event) {
    const msg = event.data;
    if (!active() || port || event.source !== parent || event.origin !== parentOrigin ||
        !valid(msg) || msg.type !== "connect" || msg.seq !== 1 ||
        Object.keys(msg).length !== 6 || event.ports.length !== 1) return;
    removeEventListener("message", connect);
    port = event.ports[0];
    port.onmessage = control;
    for (const message of pending.splice(0)) port.postMessage(message);
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    removeEventListener("message", connect);
    removeEventListener("error", failure, true);
    removeEventListener("unhandledrejection", rejected);
    removeEventListener("webglcontextlost", lost, true);
    removeEventListener("pagehide", close);
    for (const name of interrupts) removeEventListener(name, interrupt, true);
    if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", visibility);
    forget();
    for (const name of pointers) removeEventListener(name, pointer, true);
    removeEventListener("resize", forget);
    if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", forget);
    draws.clear();
    delete window.__VOXA_REVIEW_DRAW__;
    delete window.__VOXA_REVIEW_FRAME__;
    delete window.__VOXA_PRIVATE_PREVIEW__;
    pending.length = 0;
    port?.close();
    sdk?.cancel();
    sdk = null;
  }
  addEventListener("message", connect);
  addEventListener("error", failure, true);
  addEventListener("unhandledrejection", rejected);
  addEventListener("webglcontextlost", lost, true);
  addEventListener("pagehide", close);
  window.__VOXA_PRIVATE_PREVIEW__ = (id, nonce, portal, hooks) => {
    if (!active() || sdk || !matches(id) || challenge !== nonce || portal !== parentOrigin) return;
    sdk = hooks;
    return {
      frame() {
        if (ready || !active()) return;
        ready = true;
        emit({type:"ready"});
      },
      fault(code) { code === "CONTEXT_LOST" ? lost() : report("error", code); },
      close,
    };
  };
  emit({type:"hello"});
}`;
