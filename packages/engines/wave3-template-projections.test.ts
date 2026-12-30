import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Frame, Page } from "../playtest/node_modules/playwright-core/index.js";
import { parseStageProjectionSnapshot } from "../../apps/workbench/src/bridge-client.js";
import { resolveChromiumBinary } from "../playtest/src/browser.js";
import { GameSnapshotSchema } from "../protocol/src/playtest.js";
import { Godot4EngineAdapter } from "./godot-4/src/adapter.js";
import { Phaser2DEngineAdapter } from "./phaser-2d/src/adapter.js";
import { Three3DEngineAdapter } from "./three-3d/src/adapter.js";

const requirePlaytest = createRequire(new URL("../playtest/package.json", import.meta.url));
const { chromium } = requirePlaytest("playwright-core") as typeof import("../playtest/node_modules/playwright-core/index.js");
const ORIGIN = "http://127.0.0.1:31927";
const NONCE = "wave3-template-bridge-nonce";
const phaser = new Phaser2DEngineAdapter();
const three = new Three3DEngineAdapter();
const godot = new Godot4EngineAdapter();

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}),
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
});
afterAll(async () => { await browser?.close(); });

async function withBuiltPreview(
  adapter: Phaser2DEngineAdapter | Three3DEngineAdapter | Godot4EngineAdapter,
  template: string,
  check: (frame: Frame, page: Page) => Promise<void>,
) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3-template-"));
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  try {
    const projectDir = path.join(temp, "workspace");
    const out = path.join(temp, "artifact");
    await adapter.scaffold(projectDir, template, "Wave 3 Preview Fixture");
    const artifact = await adapter.build(projectDir, out, { timeoutMs: 30_000 });
    const files = new Map(artifact.manifest.files.map((file) => [`/${file.path}`, file]));
    const entry = artifact.manifest.entry;
    await page.route(`${ORIGIN}/**`, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/host") return route.fulfill({
        contentType: "text/html",
        body: `<iframe title="Game" src="/${entry}?pm_bridge=1&seed=42" width="850" height="480"></iframe>`,
      });
      if (pathname === "/__pm_bridge_nonce") return route.fulfill({
        json: { protocolVersion: 1, nonce: NONCE, parentOrigin: "pressmake://workbench" },
      });
      const entryFile = files.get(pathname);
      if (!entryFile) return route.fulfill({ status: 404 });
      return route.fulfill({
        contentType: entryFile.contentType ?? "application/octet-stream",
        body: await readFile(path.join(out, entryFile.path)),
      });
    });
    await page.goto(`${ORIGIN}/host`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await page.locator("iframe").waitFor({ state: "attached", timeout: 30_000 });
    const frameUrlRe = new RegExp(`/${entry}\\?`);
    let frame = page.frame({ url: frameUrlRe });
    const frameDeadline = Date.now() + 30_000;
    while (!frame && Date.now() < frameDeadline) {
      await page.waitForTimeout(100);
      frame = page.frame({ url: frameUrlRe });
    }
    expect(frame, `Expected preview iframe matching ${frameUrlRe}`).toBeTruthy();
    await frame!.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    await check(frame!, page);
  } finally {
    await page.close();
    await rm(temp, { recursive: true, force: true });
  }
}

it.for([
  { template: "gate-rush", actor: "hero-squad", adapter: phaser },
  { template: "pixel-dash", actor: "hero-fox", adapter: phaser },
  { template: "lantern-hopper", actor: "hero-lantern", adapter: godot },
  { template: "puzzle-room-3d", actor: "hero-explorer", adapter: godot },
])("$template publishes bounded hierarchy and real metadata from its built game", { timeout: 120_000 }, async ({ template, actor, adapter }, context) => {
  if (adapter === godot) {
    const status = await godot.detectEnvironment();
    if (!status.available) context.skip(true, status.details);
  }
  await withBuiltPreview(adapter, template, async frame => {
    const projectionTimeoutMs = process.env.CI ? 45_000 : 15_000;
    const projection = await frame.evaluate(({ nonce, timeoutMs }) => new Promise<unknown>((resolve, reject) => {
      let receiving: MessagePort | null = null;
      const cleanup = () => {
        clearInterval(retry);
        clearTimeout(timeout);
        receiving?.close();
      };
      const connect = () => {
        receiving?.close();
        const { port1, port2 } = new MessageChannel();
        receiving = port1;
        port1.onmessage = ({ data }) => {
          if (data?.type !== "pm:bridge:projection" || !data.objects?.length) return;
          cleanup();
          resolve(data);
        };
        // This fixture supplies the same authenticated envelope as the desktop
        // parent while exercising the artifact in a real browser document.
        window.dispatchEvent(new MessageEvent("message", {
          data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
          origin: "pressmake://workbench", source: window.parent, ports: [port2],
        }));
      };
      const retry = setInterval(connect, 250);
      const timeout = setTimeout(() => { cleanup(); reject(new Error("No preview bridge projection")); }, timeoutMs);
      connect();
    }), { nonce: NONCE, timeoutMs: projectionTimeoutMs });
    const telemetry = await frame.evaluate(() => (window as unknown as {
      __PRESSMAKE__: { getSnapshot(): unknown };
    }).__PRESSMAKE__.getSnapshot());
    expect(GameSnapshotSchema.safeParse(telemetry)).toMatchObject({ success: true });
    const parsed = parseStageProjectionSnapshot(projection);
    expect(parsed?.objects.length).toBeLessThanOrEqual(128);
    const root = parsed?.objects.find((node) => node.objectId === "scene-root");
    const children = parsed?.objects.filter((node) => node.parentId === root?.objectId);
    expect(root).toMatchObject({ kind: "scene", visible: true, props: expect.any(Object) });
    expect(children?.length).toBeGreaterThan(0);
    const child = actor === "scene-root" ? children?.[0] : children?.find((node) => node.objectId === actor);
    expect(child).toMatchObject({
      parentId: "scene-root",
      worldPos: { x: expect.any(Number), y: expect.any(Number) },
      visible: expect.any(Boolean),
      props: expect.any(Object),
    });
    if (adapter !== phaser && template !== "lantern-hopper") {
      expect(child?.worldPos?.z).toEqual(expect.any(Number));
    }
  });
});

it.for([
  { engine: "Phaser", template: "blank", adapter: phaser },
  { engine: "Three", template: "blank", adapter: three },
  { engine: "legacy", template: "pixel-dash", adapter: phaser },
])("starter recording in the built $engine $template preview", { timeout: 120_000 }, async ({ engine, template, adapter }) => {
  await withBuiltPreview(adapter, template, async (frame, page) => {
    page.setDefaultTimeout(10_000);
    const binding = { sessionId: "starter-recording-" + engine, epoch: 17 };
    const probe = await frame.evaluateHandle(({ nonce, binding }) => {
      let port: MessagePort;
      const result = {
        ready: null as null | { recordingAudio?: typeof binding },
        statuses: [] as string[], packets: 0, invalid: 0, peak: 0, late: 0, tornDown: false, quiet: false,
      };
      const connect = () => {
        port?.close();
        const { port1, port2 } = new MessageChannel();
        port = port1;
        port.onmessage = ({ data }) => {
          if (data.type === "pm:bridge:ready") {
            clearInterval(retry);
            result.ready = data;
          } else if (data.type === "pm:bridge:torn_down") {
            result.tornDown = true;
          } else if (data.type === "pm:bridge:recording_audio_status") {
            if (data.sessionId !== binding.sessionId || data.epoch !== binding.epoch ||
                data.recordingId !== (result.statuses.length ? 2 : 1)) result.invalid++;
            result.statuses.push(data.status);
          } else if (data.type === "pm:bridge:recording_audio_pcm") {
            // The terminal status and PCM share one ordered port.
            if (result.statuses.at(-1) !== "started") result.late++;
            result.packets++;
            const { samples, channels, sampleRate, timestampMs } = data;
            if (data.sessionId !== binding.sessionId || data.epoch !== binding.epoch || data.recordingId !== 2 ||
                ![1, 2].includes(channels) || !(samples instanceof Float32Array) || samples.length !== channels * 1024 ||
                !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000 ||
                !Number.isFinite(timestampMs) || timestampMs < 0) {
              result.invalid++;
              return;
            }
            let peak = 0;
            for (const sample of samples) {
              if (!Number.isFinite(sample) || Math.abs(sample) > 1) result.invalid++;
              peak = Math.max(peak, Math.abs(sample));
            }
            // Ignore the tail of any unlock cue. Require silence before the measured input.
            if (timestampMs >= 300 && peak === 0) result.quiet = true;
            if (result.quiet) result.peak = Math.max(result.peak, peak);
          }
        };
        window.dispatchEvent(new MessageEvent("message", {
          data: { type: "pm:bridge:connect", protocolVersion: 1, nonce, recordingAudio: binding },
          origin: "pressmake://workbench", source: window.parent, ports: [port2],
        }));
      };
      const retry = setInterval(connect, 250);
      connect();
      return {
        result,
        start: (recordingId: number) => port.postMessage({
          type: "pm:bridge:recording_audio", action: "start", ...binding, recordingId,
        }),
        teardown: () => port.postMessage({ type: "pm:bridge:teardown" }),
      };
    }, { nonce: NONCE, binding });
    await frame.waitForFunction(p => p.result.ready !== null, probe, { timeout: 45_000 });
    const ready = await probe.evaluate(p => p.result.ready);
    expect(ready).toMatchObject({ nonce: NONCE, protocolVersion: 1 });
    if (template !== "blank") {
      expect(ready).not.toHaveProperty("recordingAudio");
      return;
    }
    expect(ready?.recordingAudio).toEqual(binding);
    await probe.evaluate(p => p.start(1));
    await frame.waitForFunction(p => p.result.statuses.length > 0, probe);
    expect(await probe.evaluate(p => p.result)).toMatchObject({ statuses: ["unsupported"], packets: 0 });

    await frame.locator("#btn-start").click();
    // Phaser unlocks on the first gameplay cue, Three on the start gesture.
    if (adapter === phaser) await page.keyboard.press("Space");
    await probe.evaluate(p => p.start(2));
    await frame.waitForFunction(p => p.result.statuses.length > 1, probe);
    expect(await probe.evaluate(p => p.result.statuses)).toEqual(["unsupported", "started"]);
    await frame.waitForFunction(p => p.result.quiet, probe, { timeout: 5000 });
    expect(await probe.evaluate(p => p.result.peak)).toBe(0);
    await page.keyboard.press("Space");
    await frame.waitForFunction(p => p.result.peak > 0, probe, { timeout: 5000 });
    if (adapter === three) await frame.locator("#btn-mute").click();
    else await probe.evaluate(p => p.teardown());
    await frame.waitForFunction(p => p.result.statuses.length > 2, probe);
    await page.waitForTimeout(150);
    const { ready: _, ...result } = await probe.evaluate(p => p.result);
    expect(result).toMatchObject({
      statuses: ["unsupported", "started", adapter === three ? "muted" : "cancelled"],
      tornDown: adapter === phaser, invalid: 0, late: 0,
    });
    expect(result.peak).toBeGreaterThan(0);
    expect(result.peak).toBeLessThanOrEqual(1);
    console.info("Starter recording", engine, browser.version(), result);
  });
});
