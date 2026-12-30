import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createVoxaPlayAudioManager } from "./audio.js";
import { chromium, chromiumRenderingArgs, resolveChromiumBinary } from "../../../playtest/src/browser.js";
import { installObservers, monitorBrowser } from "../../../playtest/src/voxa-play/observe.js";

it("suspends and closes a previous mixer after its owner swaps graphs", async () => {
  function context() {
    return { state: "running", async suspend() { this.state = "suspended"; },
      async resume() { this.state = "running"; }, async close() { this.state = "closed"; } };
  }
  const first = context(), second = context();
  let current = first;
  const audio = createVoxaPlayAudioManager({ initialMuted: false, getAudioContext: () => current });
  audio.refreshState();
  current = second;
  await audio.pause();
  expect([first.state, second.state]).toEqual(["suspended", "suspended"]);
  await audio.teardown();
  expect([first.state, second.state]).toEqual(["closed", "closed"]);
});

it("cuts real PCM on mute, pause and disposal while the independent monitor catches an extra graph", async () => {
  const { build } = createRequire(new URL("../../../engines/three-3d/package.json", import.meta.url))("esbuild");
  const bundle = await build({
    stdin: { contents: 'export * from "./audio.ts"; export { createOriginalThreeGame } from "../../../three-runtime/src/original-game.ts";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
    bundle: true, write: false, globalName: "sdk",
  });
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: chromiumRenderingArgs(true),
    ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const monitor = await monitorBrowser(page, () => { throw Error("CSP violation"); });
    await page.addInitScript(installObservers);
    await page.setContent('<iframe srcdoc="<main></main>"></iframe>');
    const frame = page.frames()[1]!;
    await frame.addScriptTag({ content: bundle.outputFiles[0].text });
    await frame.evaluate(() => {
      const { sdk } = window as unknown as {
        sdk: typeof import("./audio.js") & typeof import("../../../three-runtime/src/original-game.js");
      };
      // The second graph is a local meter only. Neither graph connects to speakers.
      const ctx = new AudioContext(), meter = new AudioContext();
      const gate = ctx.createGain(), source = ctx.createConstantSource(), sink = ctx.createMediaStreamDestination();
      source.offset.value = 0.25;
      source.connect(gate).connect(sink);
      source.start();
      const capture = meter.createMediaStreamSource(sink.stream);
      const analyser = meter.createAnalyser();
      analyser.fftSize = 512;
      capture.connect(analyser);
      const audio = sdk.createVoxaPlayAudioManager({ getAudioContext: () => ctx, getOutputGate: () => gate });
      const game = sdk.createOriginalThreeGame({
        container: document.querySelector("main")!, title: "Mixer", selfManagedWorld: true,
        starterAudio: false, externalAudio: audio,
      });
      game.start();
      game.setMuted(false);
      const samples = new Float32Array(512);
      function peak() {
        analyser.getFloatTimeDomainData(samples);
        return Math.max(...samples.map(Math.abs));
      }
      Object.assign(window, { ctx, meter, game, peak, capture, sink });
    });
    const sample = async (state: string, playing: boolean) => {
      await frame.waitForFunction(`ctx.state === "${state}" && peak() ${playing ? "> 0.1" : "=== 0"}`, undefined,
        { timeout: 5000 });
      return frame.evaluate<number>("peak()");
    };
    await page.keyboard.press("Space");
    await frame.locator("main").click({ position: { x: 5, y: 5 }, force: true });
    const peaks = [await sample("running", true)];
    await frame.evaluate("game.setMuted(true)");
    peaks.push(await sample("suspended", false));
    await frame.evaluate("game.setMuted(false)");
    await frame.locator("main").click({ position: { x: 5, y: 5 }, force: true });
    peaks.push(await sample("running", true));
    await frame.evaluate("game.pause()");
    peaks.push(await sample("suspended", false));
    await frame.evaluate("game.resume()");
    await frame.locator("main").click({ position: { x: 5, y: 5 }, force: true });
    peaks.push(await sample("running", true));
    await frame.evaluate("game.dispose()");
    peaks.push(await sample("closed", false));
    await frame.evaluate("meter.close()");
    await expect.poll(() => monitor.sample(frame)).toMatchObject({ disposed: true });
    monitor.observe();
    expect(await monitor.sample(frame)).toEqual({ audible: false, disposed: true });
    await frame.evaluate("window.rogue = new AudioContext(); rogue.resume()");
    await expect.poll(() => monitor.sample(frame)).toEqual({ audible: true, disposed: false });
    await frame.evaluate("rogue.close()");
    expect(peaks.filter((_, i) => i % 2)).toEqual([0, 0, 0]);
    console.info("Mixer PCM peaks", peaks);
  } finally { await browser.close(); }
}, 35_000);
