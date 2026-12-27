import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { GameSnapshot } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { inspectAction } from "./action-evidence.js";
import { hostAudioProbeScript, type ReviewSource } from "./experience-review.js";
import { compareDifferentialPixels, createReviewStore, idleMotion, readActionMedia } from "./review-media.js";

const viewport = { id: "desktop" as const, width: 480, height: 300, isMobile: false, hasTouch: false };
const game = `<style>body{margin:0}</style><canvas width="480" height="300"></canvas><script>
  const ctx = document.querySelector("canvas").getContext("2d");
  let tick = 0, claimed = 0, color = "#445566";
  window.trustedKeys = [];
  onkeydown = e => {
    if (!e.isTrusted) return;
    window.trustedKeys.push(e.code);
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
  { deliveryMs: 270, idleLagMs: 0, ackMs: 0, peakMs: 150 },
  { deliveryMs: 0, idleLagMs: 175, ackMs: 0, peakMs: 255 },
  // Nearly matching completion times can hide very different pictures.
  { deliveryMs: 0, idleLagMs: 175, ackMs: 145, peakMs: 255 },
])("separates drift from a 2x2 response with delivery=$deliveryMs, idle lag=$idleLagMs and ACK lag=$ackMs",
async ({ deliveryMs, idleLagMs, ackMs, peakMs }) => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  const root = await mkdtemp(path.join(os.tmpdir(), "action-timing-"));
  try {
    const store = await createReviewStore(root);
    const check = async (code: string) => {
      const sessions: string[][] = [];
      const source: ReviewSource = {
        url: "data:text/html," + encodeURIComponent(game), viewport, bootTimeoutMs: 5000,
        open: async mode => {
          const page = await browser.newPage({ viewport, offline: true });
          await page.addInitScript(hostAudioProbeScript(mode));
          const cdp = await page.context().newCDPSession(page);
          let baseline = true, pressed = false, stalled = false;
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
              if (capture && pressed && ackMs && !stalled && await page.evaluate("performance.now() - window.start > 120")) {
                stalled = true;
                await page.waitForTimeout(ackMs);
              }
              if (capture && baseline) {
                baseline = false;
                await page.evaluate("window.start = performance.now()");
              }
              return result;
            },
            pause: ms => page.waitForTimeout(ms),
            close: async () => {
              try { sessions.push(await page.evaluate<string[]>("window.trustedKeys")); }
              finally { await page.close(); }
            },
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
      expect(sessions.flat()).toEqual([code]);
      expect(sessions).toContainEqual([]);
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

it("discounts a displaced monochrome sprite without erasing an unrelated same-row response", () => {
  const frame = (x: number, marker = false) => {
    const width = 320, height = 240, pixels = new Uint8Array(width * height * 3);
    const paint = (left: number, side: number) => {
      for (let y = 60; y < 60 + side; y++) {
        const start = (y * width + left) * 3;
        pixels.fill(255, start, start + side * 3);
      }
    };
    if (x >= 0) paint(x, 12);
    if (marker) paint(287, 2);
    return { width, height, pixels, channels: 3 };
  };
  const before = frame(0);
  for (const [start, peak, end] of [[0, 80, 128], [28, 115, 165]] as const) {
    const idle = frame(start), moved = frame(peak);
    const motion = idleMotion(before, [idle, moved, frame(end)]);
    const compare = (marker: boolean) => compareDifferentialPixels(before, frame(41, marker), idle, moved, before, idle, motion);
    expect(compare(false)?.distinct).toBe(false);
    expect(compare(true)).toMatchObject({ distinct: true, contrastingPixels: 4 });
  }
  const blank = frame(-1), blink = frame(15);
  expect(compareDifferentialPixels(blank, frame(-1, true), blank, blink, blank, blank,
    idleMotion(blank, [blank, blink, blank]))?.distinct).toBe(true);
});
