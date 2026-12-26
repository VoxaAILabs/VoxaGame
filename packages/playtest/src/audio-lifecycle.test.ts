import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

it("resets the race audio graph per run without releasing permission or leaking effects on suspension", async () => {
  const engine = new URL("../../engines/three-3d/", import.meta.url);
  const { build } = createRequire(new URL("package.json", engine))("esbuild");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("templates/unbound-nightline/src/audio.ts", engine))],
    bundle: true, write: false, globalName: "fixture",
  });
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(`(() => {
      // Tap the real graph without sending a second copy to the output.
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function(target, ...args) {
        if (target === this.context.destination) {
          window.context = this.context;
          window.meter = this.context.createAnalyser();
          connect.call(this, meter);
        }
        return connect.call(this, target, ...args);
      };
      window.peak = () => {
        const values = new Float32Array(meter.fftSize);
        meter.getFloatTimeDomainData(values);
        return Math.max(...values.map(Math.abs));
      };
      window.sound = fixture.createRacingAudioEngine();
      sound.playCountdownBeep(false);
      window.addEventListener("keydown", () => sound.unlock());
      window.drive = () => sound.updateContinuous({ speedKmh: 80, throttle: true,
        driftAmount: 0.8, nitroAmount: 0.8, gear: 3, isCountdown: false, revBoost: 1 });
    })()`);
    await page.keyboard.press("Space");
    await page.waitForFunction("sound.getTelemetry().audioCueCount === 1 && peak() > 0.001");
    await page.evaluate("drive(); sound.playLapComplete(); sound.resetRun()");
    expect(await page.evaluate("sound.getTelemetry()")).toMatchObject({
      audioCueCount: 0, audioPeakDelta: 0, audioUnlocked: true, audioContextState: "running",
    });
    await page.evaluate("drive(); sound.playFinish(true); sound.suspend(); drive(); sound.playCollision(1)");
    // Allow the last scheduled effect to elapse on the audio clock, then check
    // that the engine and the delayed effects are both silent.
    await page.evaluate("window.silentAt = context.currentTime + 0.75");
    await page.waitForFunction("context.currentTime > window.silentAt");
    expect(await page.evaluate("peak()")).toBe(0);
    expect(await page.evaluate("sound.getTelemetry().audioCueCount")).toBe(4);
    await page.keyboard.press("Space");
    await page.evaluate("drive()");
    await page.waitForFunction("peak() > 0.001");
    await page.evaluate("sound.setMuted(true); sound.resetRun(); drive(); sound.playCollision(1)");
    expect(await page.evaluate("sound.getTelemetry()")).toMatchObject({ audioCueCount: 0, audioMuted: true });
    await page.evaluate("sound.dispose(); sound.dispose()");
    await page.waitForFunction("context.state === 'closed'");
  } finally {
    await browser.close();
  }
});
