import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Frame, Page, Route } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { chromium, chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { mount, renderTimeout } from "./voxa-play/mount.js";
import type { ProbeInput } from "./voxa-play/policy.js";

export const assets = ["paddock.glb", "roan.webp", "nap.webp", "occlusion.webp", "karst.webp", "pinea.webp"];
const template = fileURLToPath(new URL("../../engines/three-3d/templates/citrus-circuit/", import.meta.url));
const parent = "https://host.test";
export const entry = "https://citrus.test/index.html";

export type Snapshot = {
  tick: number; seed: number; phase: string;
  metrics: { steering: boolean; lateral: number; progress: number; lap: number; speed: number;
    impacts: number; kartPaint: number; rivals: number; steer: number; rank: number };
};
export type Game = Window & {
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

export function snapshot(frame: Frame) {
  return frame.evaluate(() => (window as unknown as Game).__PRESSMAKE__.getSnapshot());
}

// Linux SwiftShader can spend nearly four minutes on the three drives alone
// with full driver models. Reserve the separate final GPU fence budget too.
export const driveTimeout = 240_000;

// Each suite registers its own hooks and owns its scratch build and browser.
export function createCitrusFixture() {
  let out: string;
  let input: ProbeInput;
  let browser: Browser;
  let currentPage: Page;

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

  afterEach(async () => { await currentPage?.close(); });
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      if (out) await rm(out, { recursive: true, force: true });
    }
  });

  async function preparePage(normal: boolean) {
    const errors: string[] = [];
    // Use the declared minimum height in landscape. This cuts the number of
    // pixels in every HDR pass by a third while retaining the full scene.
    const page = await browser.newPage({ viewport: { width: 480, height: 320 }, hasTouch: true, locale: "en-US" });
    currentPage = page;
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
    return { routes, statuses, page, errors };
  }

  async function openGame(normal = false) {
    const { routes, statuses, page, errors } = await preparePage(normal);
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
    return { ...game, stats, scan, reply, statuses, page, errors, input };
  }
  type Visit = Awaited<ReturnType<typeof openGame>>;

  async function start(game: Visit) {
    await game.send("START", { mode: "title" });
    const box = (await game.child.locator("#btn-start").boundingBox())!;
    await game.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await game.receive("STARTED");
    expect((await snapshot(game.child)).phase).toBe("playing");
  }

  async function drive(game: Visit, control: "idle" | "keyboard" | "touch", frames = 5) {
    const { page } = game;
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
    await game.page.clock.fastForward(96);
    const stats = await game.stats();
    expect(stats).toMatchObject({
      listeners: [], peak: 1, mounted: false, canvases: 0, mutations: 0, unbalanced: [],
      memory: { geometries: 0, textures: 0 },
    });
    expect(game.errors).toEqual([]);
    return stats;
  }

  return { preparePage, openGame, start, drive, waitForRenderedFrame, dispose };
}
