import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Frame, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { chromium, chromiumPlatformArgs, resolveChromiumBinary } from "./browser.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

// A route.fulfill parent can lack a loopback address space. Chromium then
// blocks the real iframe with ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS.
const host = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end('<body style="margin:0"><iframe style="border:0;width:100vw;height:100vh" sandbox="allow-scripts allow-same-origin"></iframe>');
});
let parent: string;
const atlas = "/assets/atlas.glb.u8z";
const template = fileURLToPath(new URL("../../engines/three-3d/templates/basalt-cove/", import.meta.url));
// Allow for software rendering on CI without changing the measured WebGPU limits.
const testTimeout = 120_000;
let out: string;
let server: SealedArtifactServer;
let browser: Browser;
let page: Page;
let hardware: boolean;
let errors: string[];
let requests: string[];
let missingAtlas: boolean;

type Snapshot = {
  tick: number; phase: string;
  metrics: { playerX: number; playerZ: number; rendererBackend: string };
};
type Game = Window & {
  __PRESSMAKE__: { isReady(): boolean; getLiveSnapshot(): Snapshot };
  cove: {
    drive: object; race: object; camera: object; world: { children: unknown[] };
    pool?: object; sprayFX?: object; ocean?: { cinema?: object };
    renderer: { shadowMap: { enabled: boolean }; backend: { device: { lost: Promise<{ reason: string }> } } };
  };
  __pmBeginSceneRender: (renderer: object, scene: object) => void;
  audit: ReturnType<typeof observe>;
  atlasSignal?: AbortSignal;
};

beforeAll(async () => {
  const { Three3DEngineAdapter } = await import(new URL("../../engines/three-3d/dist/index.js", import.meta.url).href);
  out = await mkdtemp(path.join(tmpdir(), "basalt-desktop-"));
  const artifact = await new Three3DEngineAdapter().build(template, out, { timeoutMs: 90_000 });
  await once(host.listen(0, "127.0.0.1"), "listening");
  const address = host.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind Basalt parent");
  parent = `http://127.0.0.1:${address.port}`;
  server = await startSealedArtifactServer(artifact, {
    mode: "desktop-preview", frameAncestorsOrigin: parent, bridgeNonce: "basalt-desktop-test",
  });
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : {}),
    args: [...chromiumPlatformArgs(), "--enable-gpu", "--enable-unsafe-swiftshader"],
  });
  const probe = await browser.newPage();
  await probe.goto(server.baseUrl + "/__pm_bridge_nonce");
  hardware = await probe.evaluate(`(async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    return !!adapter && !adapter.info?.isFallbackAdapter && adapter.limits.maxSampledTexturesPerShaderStage >= 24;
  })()`);
  await probe.close();
  if (process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1") expect(hardware).toBe(true);
}, 120_000);

beforeEach(async () => {
  errors = [];
  requests = [];
  missingAtlas = false;
  page = await browser.newPage();
  page.on("pageerror", e => errors.push(e.message));
  page.on("crash", () => errors.push("crash"));
  page.on("console", m => {
    if (missingAtlas && m.location().url.endsWith(atlas) && /Failed to load resource.*404/.test(m.text())) return;
    if (m.type() === "error" || /validation error/i.test(m.text())) errors.push(m.text());
  });
  page.on("request", r => requests.push(new URL(r.url()).pathname));
});

afterEach(async () => {
  await page.close();
  expect(errors).toEqual([]);
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (host.listening) await host[Symbol.asyncDispose]();
  if (out) await rm(out, { recursive: true, force: true });
});

async function open(width: number, query = "pm_bridge=1") {
  await page.setViewportSize({ width, height: width * 9 / 16 });
  await page.goto(parent);
  const frame = page.mainFrame().childFrames()[0];
  if (!frame) throw new Error("Missing Basalt iframe");
  const url = new URL(server.baseUrl + "/?seed=42&scene=main&" + query);
  const deadline = Date.now() + 90_000;
  await Promise.all([
    frame.waitForURL(next => next.origin === url.origin && next.pathname === url.pathname && next.search === url.search,
      { waitUntil: "commit", timeout: 90_000 }),
    page.locator("iframe").evaluate((el, src) => { (el as HTMLIFrameElement).src = src; }, url.href),
  ]);
  await frame.waitForFunction(() => (window as unknown as Game).__PRESSMAKE__?.isReady(), null, {
    timeout: hardware ? 20_000 : Math.max(1, deadline - Date.now()),
  });
  await page.locator("iframe").focus();
  return frame;
}

function snapshot(frame: Frame) {
  return frame.evaluate(() => {
    const win = window as unknown as Game;
    const { tick, phase, metrics } = win.__PRESSMAKE__.getLiveSnapshot();
    return { tick, phase, backend: metrics.rendererBackend, x: metrics.playerX, z: metrics.playerZ, hd: !!win.cove.ocean };
  });
}

async function drive(frame: Frame) {
  const idle = await snapshot(frame);
  expect(idle).toMatchObject({ phase: "menu", tick: 0, hd: false });
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(1050);
  await page.keyboard.up("KeyW");
  const moving = await snapshot(frame);
  expect(moving).toMatchObject({ phase: "playing", hd: false });
  expect(moving.tick).toBeGreaterThan(0);
  expect(Math.hypot(moving.x - idle.x, moving.z - idle.z)).toBeGreaterThan(1);
  return moving;
}

// Measure the game's submissions, including the first real HD draw. Polling from
// Node can miss a hitch or a reset between two snapshots.
function observe() {
  const win = window as unknown as Game;
  const c = win.cove;
  const { drive, race, camera, world } = c;
  const start = performance.now();
  let last = start, tick = 0;
  const audit = { maxGap: 0, reset: false, hdMs: 0, swapTick: 0, hdFrames: 0, released: false };
  win.__pmBeginSceneRender = (_, scene) => {
    const now = performance.now();
    audit.maxGap = Math.max(audit.maxGap, now - last);
    last = now;
    const s = win.__PRESSMAKE__.getLiveSnapshot();
    audit.reset ||= c.drive !== drive || c.race !== race || c.camera !== camera ||
      s.tick < tick || (tick > 0 && s.phase !== "playing");
    tick = s.tick;
    if (scene !== world && scene === c.world && c.ocean?.cinema && c.pool && c.sprayFX && c.renderer.shadowMap.enabled) {
      audit.hdFrames++;
      if (audit.hdFrames === 1) {
        audit.hdMs = now - start;
        audit.swapTick = tick;
        audit.released = world.children.length === 0;
      }
    }
  };
  win.audit = audit;
  return audit;
}

for (const width of [1280, 960]) {
  it(`drives on the lightweight coast and keeps the same run through HD at ${width}px`, async ctx => {
    if (!hardware) ctx.skip();
    const frame = await open(width);
    expect(await frame.evaluate(() => performance.now())).toBeLessThanOrEqual(3500);
    expect(await snapshot(frame)).toMatchObject({ phase: "menu", tick: 0, backend: "webgpu", hd: false });
    expect(requests).toContain("/assets/atlas-lod.glb.u8z");
    expect(requests).not.toContain(atlas);
    await frame.evaluate(observe);
    await page.waitForTimeout(160);
    const moving = await drive(frame);
    await frame.waitForFunction(() => (window as unknown as Game).audit.hdFrames >= 10, null, { timeout: 20_000 });
    const audit = await frame.evaluate(() => (window as unknown as Game).audit);
    expect(requests).toContain(atlas);
    expect(audit.hdMs).toBeLessThanOrEqual(20_000);
    expect(audit.maxGap).toBeLessThan(250);
    expect(audit).toMatchObject({ reset: false, released: true });
    expect(audit.swapTick).toBeGreaterThan(moving.tick);
    expect((await snapshot(frame)).tick).toBeGreaterThan(audit.swapTick);
  }, testTimeout);
}

it("keeps forced compact mode on the menu without scheduling HD", async () => {
  const frame = await open(1280, "pm_bridge=1&compact=1");
  await page.waitForTimeout(2100);
  expect(await snapshot(frame)).toMatchObject({ phase: "menu", tick: 0, hd: false });
  expect(requests).not.toContain(atlas);
}, testTimeout);

for (const mode of ["unbridged visual review", "compact=0", "Save-Data", "missing async pipelines"]) {
  it(`waits for HD before readiness with ${mode}`, async ctx => {
    if (!hardware) ctx.skip();
    if (mode === "Save-Data") await page.addInitScript(() => {
      Object.defineProperty(navigator, "connection", { value: { saveData: true } });
    });
    if (mode === "missing async pipelines") await page.addInitScript(
      "Object.defineProperty(GPUDevice.prototype, 'createRenderPipelineAsync', { value: undefined })",
    );
    const query = mode === "unbridged visual review" ? "" : mode === "compact=0" ? "pm_bridge=1&compact=0" : "pm_bridge=1";
    const frame = await open(960, query);
    expect(await snapshot(frame)).toMatchObject({ phase: "menu", tick: 0, hd: true });
    expect(requests).not.toContain("/assets/atlas-lod.glb.u8z");
  }, testTimeout);
}

it.for([1280, 960])("aborts the HD download and releases the device on close at %ipx", { timeout: testTimeout }, async (width, ctx) => {
  if (!hardware) ctx.skip();
  await page.addInitScript(path => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith(path)) (window as unknown as Game).atlasSignal = options!.signal!;
      return original(url, options);
    };
  }, atlas);
  await page.route("**" + atlas, () => { /* Leave the request in flight until pagehide. */ });
  const frame = await open(width);
  await frame.waitForFunction(() => !!(window as unknown as Game).atlasSignal);
  expect(await snapshot(frame)).toMatchObject({ phase: "menu", tick: 0, hd: false });
  const closed = await frame.evaluate(async () => {
    const win = window as unknown as Game;
    const { world, renderer } = win.cove;
    const signal = win.atlasSignal!;
    if (signal.aborted) throw Error("HD fetch already aborted");
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    return { aborted: signal.aborted, reason: (await renderer.backend.device.lost).reason,
      cleared: !win.cove && !win.__PRESSMAKE__ && !document.querySelector("canvas") && !world.children.length };
  });
  expect(closed).toEqual({ aborted: true, reason: "destroyed", cleared: true });
  await page.waitForTimeout(250);
});

it.for([1280, 960])("keeps driving on the compact coast after an HD 404 at %ipx", { timeout: testTimeout }, async (width, ctx) => {
  if (!hardware) ctx.skip();
  missingAtlas = true;
  await page.route("**" + atlas, route => route.fulfill({ status: 404 }));
  const failed = page.waitForResponse(r => r.url().endsWith(atlas) && r.status() === 404);
  const frame = await open(width);
  await failed;
  await page.waitForTimeout(350);
  await drive(frame);
});
