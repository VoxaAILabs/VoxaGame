// EARLY module of /play. tools/play/build_play.mjs copies this file to
// .build/assets/fb-early.js and the page loads it BEFORE the third-party application script,
// so it runs first (module scripts run in document order). Not bundled; no imports from our
// code. Everything it does has to exist before their code evaluates:
//   1. the path their router reads must be /skate (riding), whatever URL the page came from
//   2. their renderer never does GPU work: render/compute/compile are no-ops on the class
//      prototype from frame 0 (their shader warm-up captures the prototype method at its first
//      frame, so a later prototype wrap would be ignored; docs/game-shell.md section 2)
//   3. key and event filters that must be registered before their listeners
import { indexTerrainFacets } from '../../../../fb/terrain-facets.js';
const signal = window.__PM_ALPINE_BOOT__?.signal;
signal?.throwIfAborted();
const boot = (window.__fbBoot = { t0: performance.now(), events: {}, skipped: {}, renderer: null, blockedRewinds: 0, error: null });

// 0. Nothing their code sends leaves this site. Their build reports to an analytics endpoint and
// asks its own servers for a multiplayer session; neither belongs in this game. A request to any
// other origin fails here, the way a blocked one does, before the browser makes it (the page's
// policy blocks it as well wherever one is set). OpenGame's API is the page's own SDK and passes.
const OURS = new Set([location.origin]);
const foreign = (url) => {
  try {
    const u = new URL(typeof Request === 'function' && url instanceof Request ? url.url : String(url), location.href);
    return /^(?:https?|wss?):$/.test(u.protocol) && !OURS.has(u.origin);
  } catch { return false; }
};
boot.blockedRequests = [];
if (typeof window.WebSocket === 'function') {
  const RealWS = window.WebSocket;
  window.WebSocket = function (url, protocols) {
    if (foreign(url)) {
      boot.blockedRequests.push(String(url).slice(0, 80));
      const stub = new EventTarget();
      stub.readyState = 3;
      stub.url = String(url);
      stub.send = () => {};
      stub.close = () => {};
      setTimeout(() => stub.dispatchEvent(new Event('close')), 0);
      return stub;
    }
    return protocols !== undefined ? new RealWS(url, protocols) : new RealWS(url);
  };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
}
if (typeof window.WebTransport === 'function') {
  const RealWT = window.WebTransport;
  window.WebTransport = function (url, options) {
    if (foreign(url)) {
      boot.blockedRequests.push(String(url).slice(0, 80));
      const blockedErr = new DOMException('Blocked offline WebTransport', 'NetworkError');
      const rejected = Promise.reject(blockedErr);
      rejected.catch(() => {});
      return {
        ready: rejected,
        closed: Promise.resolve({ closeCode: 0, reason: 'offline' }),
        close: () => {},
        datagrams: { readable: new ReadableStream(), writable: new WritableStream() },
        incomingBidirectionalStreams: new ReadableStream(),
        incomingUnidirectionalStreams: new ReadableStream(),
        createBidirectionalStream: () => rejected,
        createUnidirectionalStream: () => rejected,
      };
    }
    return new RealWT(url, options);
  };
}
const realFetch = window.fetch;
// Their loaders read four data files (.bin, .u8z) through a gzip stream. A host that takes such files only
// unpacked (OpenGame's upload check) gets them unpacked (tools/share/build_share.py), and they are
// packed again here on the way in, so their loaders read what they always did.
const repack = async (r) => {
  if (!r.ok) return r;
  const b = new Uint8Array(await r.arrayBuffer());
  const packed = b.length < 2 || (b[0] === 0x1f && b[1] === 0x8b);
  return new Response(packed ? b : new Blob([b]).stream().pipeThrough(new CompressionStream('gzip')), { status: r.status, statusText: r.statusText, headers: { 'content-type': 'application/octet-stream' } });
};
window.fetch = (input, init) => {
  if (!foreign(input)) {
    const url = String(typeof Request === 'function' && input instanceof Request ? input.url : input);
    const response = realFetch.call(window, input, init);
    if (/\.glb\.u8z(?:[?#]|$)/.test(url)) {
      return response.then((result) => {
        if (!result.ok || !result.body) return result;
        return new Response(result.body.pipeThrough(new DecompressionStream('gzip')), {
          headers: { 'content-type': 'model/gltf-binary' },
        });
      });
    }
    return /\.(?:bin|u8z)(?:[?#]|$)/.test(url) ? response.then(repack) : response;
  }
  boot.blockedRequests.push(String(input instanceof Request ? input.url : input).slice(0, 80));
  return Promise.reject(new TypeError('Failed to fetch'));
};
if (navigator.sendBeacon) {
  const realBeacon = navigator.sendBeacon;
  navigator.sendBeacon = (url, data) => { if (!foreign(url)) return realBeacon.call(navigator, url, data); boot.blockedRequests.push(String(url).slice(0, 80)); return false; };
}

// 1. route
const initialUrl = location.href;
const skateUrl = new URL(initialUrl);
skateUrl.pathname = new URL('./skate', location.href).pathname;
// The hidden physics scene has its own virtual shadow work. The visible Press Make
// scene uses a separate device and shadow rig, so its loading gate only needs the physics scene.
if (!skateUrl.searchParams.has('theirgpu')) skateUrl.searchParams.set('vsm', 'false');
if (skateUrl.href !== initialUrl) {
  history.replaceState(history.state, '', skateUrl);
  signal?.addEventListener('abort', () => {
    if (signal.reason !== 'pagehide' && location.href === skateUrl.href) history.replaceState(history.state, '', initialUrl);
  }, { once: true });
}

// 3a. boot progress, so late listeners can ask what already happened
for (const n of ['skate-dash-ready', 'skate-level-ready', 'skate-shadows-ready', 'skate-shaders-ready', 'skate-loader-done'])
  window.addEventListener(n, () => { boot.events[n] = performance.now() - boot.t0; }, { once: true, signal });

// 3b. Escape would put their app into menu mode (URL to "/", audio paused). Ours instead.
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Escape') return;
  e.stopImmediatePropagation();
  if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
  if (!window.dispatchEvent(new Event('fb:escape', { cancelable: true }))) e.preventDefault();
}, { capture: true, signal });
// 3c. Their water/kill-plane rewind arrives as a teleport flagged `rewind`; their respawn
// event sends the rider to spawn_main. We never want either by accident: the adapter owns
// respawns (sim.teleport / sim.respawn) and lets its own through with detail.fb = true.
for (const type of ['skate-teleport', 'skate-respawn'])
  window.addEventListener(type, (e) => {
    if (e.detail && e.detail.fb) return;
    e.stopImmediatePropagation();
    boot.blockedRewinds++;
    window.dispatchEvent(new CustomEvent('fb:rewind-blocked', { detail: { type, detail: e.detail || null } }));
  }, { capture: true, signal });

// 2. their renderer class: the export whose prototype chain owns setAnimationLoop + renderAsync
// (?theirgpu leaves their renderer running, hidden: only for measuring what skipping it saves)
boot.keepGpu = new URLSearchParams(location.search).has('theirgpu');
// One immutable level description and one normal grid per collision world.
const terrainGrids = new WeakMap();
let level;
boot.level = fetch(new URL('./fb-level.json', import.meta.url), { signal }).then(response => response.json()).then(meta => (level = meta));
boot.level.catch(() => {});
boot.indexTerrain = (world, collider) => {
  if (!level || boot.keepGpu) return null;
  const current = terrainGrids.get(world);
  if (current?.handle === collider.handle) return current.grid;
  const grid = indexTerrainFacets(collider.shape, level);
  if (grid) terrainGrids.set(world, {handle: collider.handle, grid});
  return grid;
};
if (!boot.keepGpu) try {
  const W = await import('./three.webgpu-CvSfWbSx.js');
  signal?.throwIfAborted();
  let Renderer = null;
  for (const v of Object.values(W)) {
    if (typeof v !== 'function' || !v.prototype) continue;
    let p = v.prototype, a = false, b = false;
    for (; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) { a ||= Object.hasOwn(p, 'setAnimationLoop'); b ||= Object.hasOwn(p, 'renderAsync'); }
    if (a && b) Renderer = v;
  }
  let base = Renderer.prototype;
  while (!Object.hasOwn(base, 'render')) base = Object.getPrototypeOf(base);
  for (const m of ['render', 'renderAsync', 'compute', 'computeAsync', 'compileAsync', 'clear', 'clearAsync']) {
    if (typeof base[m] !== 'function') continue;
    const original = base[m];
    const isAsync = m.endsWith('Async');
    base[m] = function () { boot.renderer ??= this; boot.skipped[m] = (boot.skipped[m] || 0) + 1; return isAsync ? Promise.resolve() : undefined; };
    signal?.addEventListener('abort', () => { base[m] = original; }, { once: true });
  }
} catch (e) {
  if (!signal?.aborted) {
    boot.error = String(e && e.stack || e);
    console.error('[frostburn] early: could not reach their renderer class', e);
  }
}
