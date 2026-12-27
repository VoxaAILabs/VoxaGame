import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { GameSnapshot } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { inspectAction } from "./action-evidence.js";
import { hostAudioProbeScript, type ReviewSource } from "./experience-review.js";
import { createReviewStore, readActionMedia } from "./review-media.js";

const viewport = { id: "desktop" as const, width: 480, height: 300, isMobile: false, hasTouch: false };
const game = `<style>body{margin:0}</style><canvas width="480" height="300"></canvas><script>
  const ctx = document.querySelector("canvas").getContext("2d");
  let tick = 0, claimed = 0, color = "#445566";
  onkeydown = e => {
    if (!e.isTrusted) return;
    if (e.code === "KeyN" || e.code === "KeyL") claimed = 1;
    if (e.code === "KeyL") color = "#5588ff";
  };
  onkeyup = e => { if (e.isTrusted && e.code === "KeyL") color = "#44dd66"; };
  function render() {
    tick++;
    ctx.fillStyle = "#111a26";
    ctx.fillRect(0, 0, 480, 300);
    const now = performance.now();
    ctx.fillStyle = "#e6b85c";
    ctx.fillRect(Math.round((now - (window.start ?? now)) * 0.32) % 460, 10, 20, 220);
    ctx.fillStyle = color;
    ctx.fillRect(414, 270, 2, 2);
    requestAnimationFrame(render);
  }
  render();
  window.snapshot = () => ({ schemaVersion: 1, seed: 7, sceneId: "lift", phase: "playing", tick,
    metrics: { claimed }, recentEvents: [], objects: [] });
</script>`;

it.each([
  { deliveryMs: 270, idleLagMs: 0, peakMs: 150 },
  // Leave time for even the delayed idle capture to reach the peak.
  { deliveryMs: 0, idleLagMs: 175, peakMs: 255 },
])("separates background drift from a 2x2 response with delivery=$deliveryMs and idle lag=$idleLagMs",
async ({ deliveryMs, idleLagMs, peakMs }) => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  const root = await mkdtemp(path.join(os.tmpdir(), "action-timing-"));
  try {
    const store = await createReviewStore(root);
    const check = async (code: string) => {
      const source: ReviewSource = {
        url: "data:text/html," + encodeURIComponent(game), viewport, bootTimeoutMs: 5000,
        open: async mode => {
          const page = await browser.newPage({ viewport, offline: true });
          await page.addInitScript(hostAudioProbeScript(mode));
          const cdp = await page.context().newCDPSession(page);
          let baseline = true, pressed = false;
          return {
            navigate: async url => { await page.goto(url); },
            waitForBootReady: async () => { await page.waitForFunction("!!window.snapshot"); },
            evaluate: <T>(expr: string) => page.evaluate<T>(expr),
            readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
            sendCdp: async (method, args) => {
              if (method === "Input.dispatchKeyEvent" && !pressed) {
                pressed = true;
                if (deliveryMs) await page.waitForTimeout(deliveryMs);
              }
              const capture = method === "Page.captureScreenshot";
              if (capture && !baseline && !pressed && idleLagMs) await page.waitForTimeout(idleLagMs);
              const result = await cdp.send(method as "Page.captureScreenshot", args);
              if (capture && baseline) {
                baseline = false;
                await page.evaluate("window.start = performance.now()");
              }
              return result;
            },
            pause: ms => page.waitForTimeout(ms), close: () => page.close(),
            triggerRealStart: async () => {}, clickPoint: async () => {}, tapPoint: async () => {},
            capturePngBytes: async () => undefined, pageErrors: [], consoleErrors: [], waivedConsoleErrors: [],
          };
        },
      };
      const desktop = [{ type: "key" as const, code, holdMs: 300 }];
      const evidence = await inspectAction(source, { seed: 7, startSceneId: "lift", artifact: { builtFromSourceRev: "a".repeat(64) } },
        { basis: "declared", path: desktop, probe: { id: "lift", action: "Lift", expected: "Light changes", desktop,
          outcome: { metric: "claimed", operator: "eq", value: 1 }, peakMs, observeMs: 300 } }, store, new Set());
      expect(evidence.inputs).toMatchObject([{ control: code, down: true, atMs: 0 }, { control: code, down: false }]);
      expect(evidence.idleCompared).toBe(true);
      await readActionMedia(root, evidence, new AbortController().signal);
      return evidence;
    };
    const fake = await check("KeyN");
    expect(fake).toMatchObject({ status: "insufficient", diagnostics: {
      outcome: "confirmed", transition: "indistinct", result: "indistinct",
    } });
    const real = await check("KeyL");
    expect(real).toMatchObject({ status: "observed", diagnostics: {
      outcome: "confirmed", transition: "distinct", result: "distinct",
    } });
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
