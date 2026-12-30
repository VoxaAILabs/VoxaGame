import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Frame, Page, Route } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { chromium, chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { mount, renderTimeout, type Mount } from "./voxa-play/mount.js";
import type { ProbeInput } from "./voxa-play/policy.js";

const assets = ["paddock.glb", "roan.webp", "nap.webp", "occlusion.webp", "karst.webp", "pinea.webp"];
const template = fileURLToPath(new URL("../../engines/three-3d/templates/citrus-circuit/", import.meta.url));
const parent = "https://host.test";
const entry = "https://citrus.test/index.html";
let out: string;
let input: ProbeInput;
let browser: Browser;
let page: Page;
let errors: string[];

beforeAll(async () => {
  const { Three3DEngineAdapter } = await import(new URL("../../engines/three-3d/dist/index.js", import.meta.url).href);
  out = await mkdtemp(path.join(tmpdir(), "citrus-chromium-"));
  const artifact = await new Three3DEngineAdapter().build(template, out, { timeoutMs: 90_000 });
  input = {
    policy: "feed_landscape", deviceProfile: "touch_landscape", policyVersion: "citrus",
    releaseId: "citrus000101", challenge: "c".repeat(32), softwareRendering: true,
    declarations: JSON.parse(await readFile(path.join(template, "src/voxa-play.json"), "utf8")),
    artifactDigest: artifact.artifactDigestHex,
  };
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: [...chromiumPlatformArgs(), ...chromiumRenderingArgs(true)],
  });
}, 120_000);

afterEach(async () => { await page?.close(); });
afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

type Snapshot = {
  tick: number; seed: number; phase: string;
  metrics: { steering: boolean; lateral: number; progress: number; lap: number; speed: number;
    impacts: number; kartPaint: number; rivals: number; steer: number; rank: number };
};
type Game = Window & {
  __PRESSMAKE__: { isReady(): boolean; getSnapshot(): Snapshot; restart(seed: number): void; setTuning(patch: object): void };
  __CITRUS_DEBUG__: { postFxActive: boolean };
  __THREE_DEVTOOLS__: EventTarget;
  loss: WEBGL_lose_context;
  audit: ReturnType<typeof observe>;
};

// Observe the sealed game through Three's devtools events. No replacement
// renderer, driver factory, lifecycle hooks or special production test API.
function observe() {
  const win = window as unknown as Game;
  const tools = win.__THREE_DEVTOOLS__ = new EventTarget();
  // Three is bundled inside the artifact and is not a playtest dependency.
  let scene: any, renderer: any;
  let registered = false;
  tools.addEventListener("register", () => { registered = true; });
  tools.addEventListener("observe", event => {
    const value = (event as CustomEvent).detail;
    if (value.isScene) scene = value;
    if (value.isWebGLRenderer) renderer = value;
  });

  const listeners: { target: EventTarget; type: string; fn: unknown; capture: boolean; signal?: AbortSignal }[] = [];
  const proto = EventTarget.prototype;
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  proto.addEventListener = function(type, fn, options) {
    // Exclude the shell's document-wide viewport guard and Playwright's own input monitors.
    if (registered && (this === window || this === document || this instanceof HTMLElement)
      && new Error().stack?.includes("/assets/main.js")) {
      const config = typeof options === "boolean" ? { capture: options } : options;
      listeners.push({ target: this, type, fn, capture: !!config?.capture,
        ...(config?.signal ? { signal: config.signal } : {}) });
    }
    add.call(this, type, fn, options);
  };
  proto.removeEventListener = function(type, fn, options) {
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    const i = listeners.findIndex(l => l.target === this && l.type === type && l.fn === fn && l.capture === capture);
    if (i !== -1) listeners.splice(i, 1);
    remove.call(this, type, fn, options);
  };

  const owned = new Map<object, { kind: string; disposed: number; label: string }>();
  function track(value: any, kind: string, label = "") {
    if (!value || owned.has(value) || value.isRenderTargetTexture) return;
    const count = { kind, disposed: 0, label };
    owned.set(value, count);
    value.addEventListener("dispose", () => count.disposed++);
  }
  const observedNodes = new Set<any>();
  function scan() {
    const rigs: number[] = [], paint: number[][] = [], poses: number[][] = [];
    let drivers = 0, vertices = 0, terrain = 0, rock = 0, wall = 0, pine = 0;
    scene.traverse((node: any) => {
      observedNodes.add(node);
      if (node.name === "body-roll") {
        rigs.push(node.id);
        const enamel = node.getObjectByName("Enamel");
        const i = rigs.length - 1;
        poses.push([enamel ? "Pelt" : "Helmet", "Helm", "Tail"]
          .flatMap(k => node.getObjectByName(k + i).quaternion.toArray()));
        if (enamel) {
          drivers++;
          paint.push(enamel.material.color.toArray());
          vertices += node.getObjectByName("Pelt" + i).geometry.attributes.position.count;
        }
      }
      track(node.geometry, "geometry");
      const mat = node.material;
      if (!mat) return;
      track(mat, "material", [node.name, node.parent?.name, mat.type, mat.name].join("/"));
      for (const value of Object.values<any>(mat)) if (value?.isTexture) track(value, "texture");
      for (const uniform of Object.values<any>(mat.uniforms ?? {})) {
        if (uniform.value?.isTexture) track(uniform.value, "texture");
      }
      const u = renderer.properties.get(mat).uniforms;
      if (u?.uKarst) {
        terrain = u.uKarst.value.image.width;
        track(u.uKarst.value, "texture");
      }
      if (u?.uRockMap) rock = u.uRockMap.value.image.width;
      if (mat.roughness === 0.91 && mat.side === 2 && mat.map) wall = mat.map.image.width;
      if (mat.alphaTest === 0.31) pine = mat.map.image.width;
    });
    return { rigs, drivers, paint, poses, vertices, terrain, rock, wall, pine };
  }

  let decoded = 0, closed = 0, mutations = 0, peak = 0;
  const bitmap = window.createImageBitmap.bind(window);
  let resumeDecode: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
    const image = await bitmap(...args);
    decoded++;
    const close = image.close.bind(image);
    image.close = () => { closed++; close(); };
    await gate;
    return image;
  }) as typeof createImageBitmap;
  let startedReady = true;
  const requests: AbortSignal[] = [];
  const request = window.fetch;
  window.fetch = (url, options) => {
    if (String(url).includes("high-detail/")) {
      if (!requests.length) scan();
      startedReady &&= !!win.__PRESSMAKE__?.isReady() && !!document.querySelector("#btn-start") && renderer.info.render.frame > 0;
      requests.push(options!.signal!);
    }
    return request(url, options);
  };
  new MutationObserver(() => { peak = Math.max(peak, document.querySelectorAll("#three-root canvas").length); })
    .observe(document, { subtree: true, childList: true });
  function watchAfterTeardown() {
    new MutationObserver(records => { mutations += records.length; })
      .observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    // Keep watching rigs even after they have been detached from the scene.
    for (const node of observedNodes) {
      node.addEventListener("childadded", () => mutations++);
      node.addEventListener("childremoved", () => mutations++);
    }
  }
  return {
    scan, watchAfterTeardown,
    hold() { gate = new Promise<void>(resolve => { resumeDecode = resolve; }); },
    release() { resumeDecode?.(); },
    stats() {
      const ledger: Record<string, [number, number]> = {};
      for (const { kind, disposed } of owned.values()) {
        const pair = ledger[kind] ??= [0, 0];
        pair[0]++;
        pair[1] += disposed;
      }
      return { ledger, memory: renderer?.info.memory, unbalanced: [...owned.values()].filter(c => c.disposed !== 1),
        listeners: listeners.filter(l => !l.signal?.aborted).map(l => l.type),
        startedReady, aborted: requests.filter(s => s.aborted).length, decoded, closed, mutations, peak,
        canvases: document.querySelectorAll("canvas").length,
        mounted: !!(win.__PRESSMAKE__ || win.__CITRUS_DEBUG__ || document.querySelector("#ui")),
      };
    },
  };
}

async function preparePage(normal: boolean) {
  errors = [];
  // Use the declared minimum height in landscape. This cuts the number of
  // pixels in every HDR pass by a third while retaining the full scene.
  page = await browser.newPage({ viewport: { width: 480, height: 320 }, hasTouch: true, locale: "en-US" });
  page.on("pageerror", e => errors.push(e.message));
  page.on("crash", () => errors.push("crash"));
  page.on("console", message => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) errors.push(message.text());
  });
  await page.addInitScript({ content: "if (location.origin === 'https://citrus.test') window.audit = (" + observe.toString() + ")()" });
  const routes = new Map<string, Route>();
  const statuses = new Map<string, number>();
  page.on("response", response => statuses.set(path.basename(response.url()), response.status()));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === parent) return route.fulfill({
      contentType: "text/html", body: "<style>body{margin:0}iframe{width:100vw;height:100vh;border:0}</style><body>",
    });
    const name = path.basename(url.pathname);
    if (assets.includes(name)) {
      routes.set(name, route);
      if (!normal) return;
    }
    await route.fulfill({ path: path.join(out, url.pathname) });
  });
  return { routes, statuses };
}

async function openGame(normal = false) {
  const { routes, statuses } = await preparePage(normal);
  const game = await mount(page, input, parent, entry, false);
  await expect.poll(() => routes.size, { timeout: 15_000 }).toBe(6);
  const stats = () => game.child.evaluate(() => (window as unknown as Game).audit.stats());
  const scan = () => game.child.evaluate(() => (window as unknown as Game).audit.scan());
  expect((await stats()).startedReady).toBe(true);
  expect((await stats()).listeners).toEqual(expect.arrayContaining(["pagehide", "webglcontextlost", "keydown"]));
  expect(await game.child.locator('#three-root[role="alert"],[role="alert"]:visible').count()).toBe(0);
  expect(await game.child.locator("#btn-start").isVisible()).toBe(true);
  expect(await game.child.locator("#intro #emblem").isVisible()).toBe(true);
  expect(await snapshot(game.child)).toMatchObject({ phase: "menu", metrics: { rivals: 3 } });
  const reply = async (name: string, result = "ok") => {
    const route = routes.get(name)!;
    if (result === "404") return route.fulfill({ status: 404, body: "Missing" });
    if (result === "corrupt") return route.fulfill({ body: "Invalid GLB" });
    await route.fulfill({ path: path.join(out, "assets/high-detail", name) });
  };
  return { ...game, stats, scan, reply, statuses };
}
type Visit = Awaited<ReturnType<typeof openGame>>;

function snapshot(frame: Frame) {
  return frame.evaluate(() => (window as unknown as Game).__PRESSMAKE__.getSnapshot());
}

async function start(game: Mount) {
  await game.send("START", { mode: "title" });
  const box = (await game.child.locator("#btn-start").boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await game.receive("STARTED");
  expect((await snapshot(game.child)).phase).toBe("playing");
}

async function drive(game: Mount, control: "idle" | "keyboard" | "touch", frames = 5) {
  await game.child.evaluate(() => (window as unknown as Game).__PRESSMAKE__.restart(42));
  await game.receive("STARTED");
  const session = await page.context().newCDPSession(page);
  if (control === "keyboard") await page.keyboard.down("ArrowLeft");
  if (control === "touch") {
    const box = (await game.child.locator("#right").boundingBox())!;
    await session.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    expect(await game.child.locator("#right.on").count()).toBe(1);
  }
  for (let i = 0; i < frames; i++) await page.clock.fastForward(96);
  const state = await snapshot(game.child);
  expect(state.metrics.steering).toBe(control !== "idle");
  expect(state.metrics.steer).toBe(control === "idle" ? 0 : control === "keyboard" ? -1 : 1);
  if (control === "keyboard") await page.keyboard.up("ArrowLeft");
  if (control === "touch") await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.detach();
  return state;
}

// A virtual RAF can return with seconds of SwiftShader work still queued.
// Wait for that frame on the host clock before starting the protocol deadline.
// This neither advances the race nor releases any intercepted assets.
async function waitForRenderedFrame(frame: Frame) {
  const pending = await frame.evaluateHandle(() => {
    const gl = document.querySelector<HTMLCanvasElement>("#three-root canvas")!.getContext("webgl2")!;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw new Error("Could not fence the Citrus frame");
    gl.flush();
    return { gl, fence };
  });
  try {
    await expect.poll(() => pending.evaluate(({ gl, fence }) =>
      gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED
    ), { timeout: renderTimeout(input) }).toBe(true);
  } finally {
    await pending.evaluate(({ gl, fence }) => gl.deleteSync(fence));
    await pending.dispose();
  }
}

async function dispose(game: Visit) {
  await waitForRenderedFrame(game.child);
  await game.receive("DISPOSED", await game.send("TEARDOWN", {}));
  await game.child.evaluate(() => (window as unknown as Game).audit.watchAfterTeardown());
  await page.clock.fastForward(96);
  const stats = await game.stats();
  expect(stats).toMatchObject({
    listeners: [], peak: 1, mounted: false, canvases: 0, mutations: 0, unbalanced: [],
    memory: { geometries: 0, textures: 0 },
  });
  expect(errors).toEqual([]);
  return stats;
}

// Linux SwiftShader can spend nearly four minutes on the three drives alone
// with full driver models. Reserve the separate final GPU fence budget too.
const driveTimeout = 240_000;
it.each([...assets, "stalled", "corrupt"])("drives from the real title with %s unavailable", async fault => {
  const game = await openGame();
  if (fault !== "stalled") {
    const target = fault === "corrupt" ? "paddock.glb" : fault;
    await game.reply(target, fault === "corrupt" ? "corrupt" : "404");
    await expect.poll(() => game.statuses.get(target)).toBe(fault === "corrupt" ? 200 : 404);
    await Promise.all(assets.filter(name => name !== target).map(name => game.reply(name)));
    const drivers = ["karst.webp", "pinea.webp"].includes(fault) ? 4 : 0;
    const karst = fault === "karst.webp" ? 128 : 2048;
    await expect.poll(game.scan, { timeout: 20_000 }).toMatchObject({
      drivers, terrain: karst, rock: karst, wall: karst, pine: fault === "pinea.webp" ? 128 : 1024,
    });
  }
  await start(game);
  const idle = await drive(game, "idle");
  const keyboard = await drive(game, "keyboard");
  const touch = await drive(game, "touch");
  for (const state of [idle, keyboard, touch]) {
    expect(state).toMatchObject({ phase: "playing", seed: 42, tick: idle.tick });
    expect(state.metrics.progress).toBeGreaterThan(0);
  }
  expect(keyboard.metrics.lateral).toBeLessThan(idle.metrics.lateral - 1);
  expect(touch.metrics.lateral).toBeGreaterThan(idle.metrics.lateral + 1);
  console.info(fault, idle.tick, ...[idle, keyboard, touch].map(s => s.metrics.lateral));
  const final = await dispose(game);
  if (fault === "stalled") expect(final.aborted).toBe(6);
  await game.close();
}, driveTimeout + 60_000);

const full = { drivers: 4, terrain: 2048, rock: 2048, wall: 2048, pine: 1024 };

function raceState({ seed, tick, metrics }: Snapshot) {
  const { progress, lateral, speed, lap, rank, impacts } = metrics;
  return { seed, tick, progress, lateral, speed, lap, rank, impacts };
}

it("stages the full upgrade during PAUSE, then preserves paint, pose and the race on RESUME", async () => {
  const game = await openGame();
  await start(game);
  await game.child.evaluate(() => (window as unknown as Game).__PRESSMAKE__.setTuning({ kartPaint: 3 }));
  await page.keyboard.down("ArrowRight");
  for (let i = 0; i < 5; i++) await page.clock.fastForward(96);
  const before = await snapshot(game.child);
  expect(before.metrics).toMatchObject({ kartPaint: 3, steering: true });
  expect(before.metrics.progress).toBeGreaterThan(0);
  await game.receive("PAUSED", await game.send("PAUSE", {}));
  await page.keyboard.up("ArrowRight");
  const paused = await snapshot(game.child);
  expect(paused).toMatchObject({ phase: "paused", metrics: { steering: false } });
  const fallback = await game.scan();
  expect(fallback).toMatchObject({ drivers: 0, terrain: 128, rock: 128, wall: 128, pine: 128 });
  // PAUSED stops submissions, but the last SwiftShader frame can still be
  // in flight. Wait for GPU completion and a stable compositor image while
  // every upgrade request is held. Never retry the comparison after release.
  await waitForRenderedFrame(game.child);
  let pixels = await page.screenshot();
  await expect.poll(async () => {
    const next = await page.screenshot();
    const stable = next.equals(pixels);
    pixels = next;
    return stable;
  }, { timeout: renderTimeout(input) }).toBe(true);
  await Promise.all(assets.map(name => game.reply(name)));
  await expect.poll(async () => (await game.stats()).decoded, { timeout: 15_000 }).toBe(5);
  await page.clock.fastForward(1_000);
  expect(await game.scan()).toEqual(fallback);
  expect(raceState(await snapshot(game.child))).toEqual(raceState(paused));
  expect((await page.screenshot()).equals(pixels)).toBe(true);
  await game.receive("RESUMED", await game.send("RESUME", {}));
  const upgraded = await game.scan();
  expect(upgraded).toMatchObject(full);
  expect(upgraded.rigs).toEqual(fallback.rigs);
  expect(upgraded.poses).toEqual(fallback.poses);
  expect(upgraded.paint[0]).toEqual([0x76, 0x41, 0xd1].map(channel => (channel / 255) ** 2.2));
  expect(raceState(await snapshot(game.child))).toEqual(raceState(paused));
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.progress).toBeGreaterThan(paused.metrics.progress);
  await game.receive("REPLAYED", await game.send("REQUEST_REPLAY", { roundId: "second" }));
  expect((await game.scan()).paint).toEqual(upgraded.paint);
  expect(await snapshot(game.child)).toMatchObject({ phase: "playing", metrics: { lap: 1, kartPaint: 3 } });
  await dispose(game);
  await game.close();
}, 120_000);

it("uses the original full-detail render path and the same collision trace as the stalled grid", async () => {
  const stalled = await openGame();
  await start(stalled);
  const control = await drive(stalled, "keyboard", 20);
  expect(control.metrics.impacts).toBeGreaterThan(0);
  await dispose(stalled);
  await stalled.close();
  await page.close();

  const loaded = await openGame(true);
  await expect.poll(loaded.scan, { timeout: 15_000 }).toMatchObject(full);
  await page.clock.fastForward(96);
  const grid = await loaded.scan();
  expect(grid.rigs).toHaveLength(4);
  expect(grid.vertices).toBeGreaterThan(50_000);
  expect(new Set(grid.paint.map(color => color.join())).size).toBe(4);
  expect(await loaded.child.evaluate(() => (window as unknown as Game).__CITRUS_DEBUG__.postFxActive)).toBe(true);
  await start(loaded);
  const driven = await drive(loaded, "keyboard", 20);
  expect(raceState(driven)).toEqual(raceState(control));
  console.info("matched collision state", raceState(driven));
  expect((await loaded.scan()).poses).not.toEqual(grid.poses);
  await dispose(loaded);
  await loaded.close();
}, 2 * driveTimeout);

it("clears input and waits for both WebGL restoration and host resume", async () => {
  const game = await openGame();
  await start(game);
  await page.keyboard.down("ArrowLeft");
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.steering).toBe(true);
  const canvas = game.child.locator("#three-root canvas");
  await canvas.evaluate(node => {
    const loss = (node as HTMLCanvasElement).getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
    (window as unknown as Game).loss = loss;
    loss.loseContext();
  });
  await game.receive("CONTEXT_LOST");
  const lost = await snapshot(game.child);
  expect(lost).toMatchObject({ phase: "paused", metrics: { steering: false } });
  await page.keyboard.up("ArrowLeft");
  await canvas.evaluate(node => new Promise<void>(resolve => {
    node.addEventListener("webglcontextrestored", () => resolve(), { once: true });
    (window as unknown as Game).loss.restoreContext();
  }));
  await page.clock.fastForward(96);
  expect(raceState(await snapshot(game.child))).toEqual(raceState(lost));
  await game.receive("RESUMED", await game.send("RESUME", {}));
  await page.clock.fastForward(96);
  expect((await snapshot(game.child)).metrics.progress).toBeGreaterThan(lost.metrics.progress);
  expect(await canvas.count()).toBe(1);
  expect(await game.child.evaluate(() => (window as unknown as Game).__CITRUS_DEBUG__.postFxActive)).toBe(true);
  expect(await game.scan()).toMatchObject({ terrain: 128, rock: 128 });
  await dispose(game);
  await game.close();
}, 60_000);

const mountCount = 10;
it("balances scene resources over ten mounts with seeded response, rejection and late decode ordering", async () => {
  let seed = 311;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  for (let i = 0; i < mountCount; i++) {
    const game = await openGame();
    const order = assets.map(name => ({ name, n: random() })).sort((a, b) => a.n - b.n).map(x => x.name);
    const late = i % 3 === 1;
    if (late) await game.child.evaluate(() => (window as unknown as Game).audit.hold());
    const cut = i % 3 === 2 ? 1 + Math.floor(random() * 5) : 6;
    const reject = i % 3 === 2 ? Math.floor(random() * 6) : -1;
    const deliver = (name: string) => game.reply(name, name === order[reject] ? "404" : "ok");
    for (const name of order.slice(0, cut)) await deliver(name);
    if (late) {
      await expect.poll(async () => (await game.stats()).decoded, { timeout: 15_000 }).toBe(5);
    } else if (cut === 6) {
      await expect.poll(game.scan, { timeout: 15_000 }).toMatchObject(full);
      await page.clock.fastForward(96);
    }
    await game.scan();
    await dispose(game);
    for (const name of order.slice(cut)) await deliver(name);
    if (late) await game.child.evaluate(() => (window as unknown as Game).audit.release());
    await page.clock.fastForward(500);
    await expect.poll(async () => {
      const { decoded, closed } = await game.stats();
      return decoded - closed;
    }).toBe(0);
    const final = await game.stats();
    expect(final).toMatchObject({ unbalanced: [], listeners: [], mutations: 0, canvases: 0, peak: 1, mounted: false });
    expect(errors).toEqual([]);
    console.info("cycle", i + 1, JSON.stringify({ order, cut, reject, late, ...final }));
    await game.close();
    await page.close();
  }
}, mountCount * 60_000);

it("cancels a pending renderer mount before onInit and starts no optional requests", async () => {
  const { routes } = await preparePage(false);
  await page.addInitScript(() => {
    const win = window as unknown as Game;
    win.__THREE_DEVTOOLS__?.addEventListener("observe", event => {
      if ((event as CustomEvent).detail.isWebGLRenderer) {
        document.body.dataset.cancelled = "yes";
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
      }
    });
  });
  await page.goto(entry);
  expect(await page.locator("body").getAttribute("data-cancelled")).toBe("yes");
  await expect.poll(() => page.evaluate(() => (window as unknown as Game).audit.stats())).toMatchObject({
    mounted: false, listeners: [], canvases: 0, decoded: 0,
  });
  expect(await page.locator("#three-root[role=alert]").count()).toBe(0);
  expect(routes.size).toBe(0);
  expect(errors).toEqual([]);
}, 60_000);
