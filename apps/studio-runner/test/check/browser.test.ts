import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { PlayDeclarationsSchema } from "@pressmake/protocol/play";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { checkPolicies, collectVoxaPlayEvidence, voxaPlayChromiumArgs, type CheckPolicy } from "@pressmake/playtest/voxa-play";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { digest } from "../../src/author/tools.js";
import { compile } from "../../src/build/isolated.js";
import { scaffoldOfficial } from "../../src/catalog.js";
import { sealedArtifact } from "../../src/check/contract.js";
import { observeRule } from "../../src/check/device-rule.js";
import { RulePlanSchema } from "@pressmake/cloud-contract/studio/device-rule";

for (const templateId of ["blank-phaser-2d", "blank-three-3d"] as const) {
  it.runIf(process.env.VOXA_CHECK_BROWSER_SMOKE === "1")("boots the sealed " + templateId + " through Voxa Play", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxa-blank-"));
    try {
      const inputDir = join(dir, "input");
      await mkdir(inputDir);
      const source = await scaffoldOfficial(templateId, inputDir);
      const outDir = join(dir, "out");
      const { play } = await compile({
        projectId: "blank", revision: 1, source, policyVersion: "v1",
        request: { jobId: "boot", toolchainDigest: "a".repeat(64), manifestDigest: digest(source) },
      }, inputDir, outDir, new AbortController().signal);
      const browser = await chromium.launch({
        ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
        headless: true, chromiumSandbox: true, env: {},
        args: [...voxaPlayChromiumArgs, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      });
      try {
        const evidence = await collectVoxaPlayEvidence(browser, { ...sealedArtifact(play), outDir }, {
          artifactDigest: play.artifactDigest, policy: "publish_boot", deviceProfile: "desktop_pointer",
          challenge: "z".repeat(32), policyVersion: "v1", releaseId: play.releaseId,
          declarations: PlayDeclarationsSchema.strip().parse(play),
        });
        expect(evidence.boot.nonBlank).toBe(true);
      } finally {
        await browser.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
}

const template = starterManifests[0];
const declarations = PlayDeclarationsSchema.strip().parse({ ...template, graphics: { backend: "canvas2d", memoryRisk: "low" } });

function game(mode: string, profile: typeof declarations) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}canvas{display:block;width:100vw;height:100vh;touch-action:none}button{position:absolute;top:45%;left:40%;padding:24px}</style>
<canvas width="390" height="844"></canvas><button>Start</button>
<script>
const mode = ${JSON.stringify(mode)};
const {parentOrigin, identity, challenge} = JSON.parse(new URLSearchParams(location.hash.slice(1)).get("voxaPlay"));
const canvas = document.querySelector("canvas"), button = document.querySelector("button");
const ctx = canvas.getContext("2d");
let seq = 0, port, startId, tick = 0, score = 0, running = false, disposed = false;
let denied = false;
function act() {
  if (score && (mode === "limited" || mode === "lost-coin")) denied = true;
  else score++;
}
window.__PRESSMAKE__ = {getSnapshot: () => ["limited", "overspend", "lost-coin", "idle", "swallowed"].includes(mode)
  ? {tick, score, metrics: {bought: score, denied, coins: 1-score-(denied && mode === "lost-coin" ? 1 : 0)}}
  : {tick, score}};
function message(type, payload, requestId = "boot") {
  return {...identity, version:1, seq:++seq, type, payload, requestId};
}
function draw() {
  ctx.fillStyle = score ? "#fc8" : startId && button.hidden ? "#56d" : "#284";
  ctx.fillRect(0, 0, 390, 844);
  ctx.fillStyle = "#eee";
  ctx.fillRect(30 + tick, 50, 40, 40);
}
function step() {
  if (running) { tick++; draw(); }
  if (!disposed) requestAnimationFrame(step);
}
draw();
step();
if (mode === "overlay") document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0">Rotate</div>');
if (mode === "missing") fetch("absent.png");
if (mode === "outbound") fetch("https://example.invalid/").catch(() => {});
if (mode === "stale") identity.artifactDigest = "a".repeat(64);
if (mode === "console-error") console.error("fixture failure");
if (mode === "exception") setTimeout(() => { throw Error("failure"); }, 5);
if (mode === "blank") { canvas.hidden = button.hidden = true; ctx.clearRect(0, 0, 390, 844); }
button.onclick = () => {
  button.hidden = true;
  running = true;
  draw();
  port.postMessage(message("STARTED", {roundId: "round"}, startId));
  if (mode === "idle") setTimeout(act, 200);
  if (mode === "swallowed") {
    for (const name of ["keyup", "pointerup"]) addEventListener(name, e => e.stopImmediatePropagation(), true);
  }
  if (mode === "audio" || mode === "hidden-audio") {
    const audio = new AudioContext(), oscillator = audio.createOscillator();
    oscillator.connect(audio.destination);
    const leak = () => { oscillator.start(); audio.resume(); };
    if (mode === "audio") leak();
    else {
      audio.suspend();
      document.addEventListener("visibilitychange", () => { if (document.hidden) leak(); }, {once:true});
    }
  }
};
canvas.onpointerdown = () => { if (mode !== "fake" && mode !== "multi" && mode !== "idle") act(); };
canvas.ontouchmove = e => { if (mode === "multi" && e.touches.length === 2) score++; };
addEventListener("keydown", e => { if (e.code === "Space" && mode !== "idle") act(); });
addEventListener("message", e => {
  if (e.source !== parent || e.origin !== parentOrigin || e.data.type !== "READY" || e.data.payload.challenge !== challenge) return;
  port = e.ports[0];
  port.onmessage = ({ data: {type, requestId} }) => {
    if (type === "START") startId = requestId;
    if (type === "SET_MUTED") port.postMessage(message("AUDIO_STATE", {state:"muted"}, requestId));
    if (type === "PAUSE") { running = mode === "drift";
      if (mode === "hud-drift") setTimeout(() => { ctx.fillRect(90, 100, 20, 20); }, 480);
      port.postMessage(message("PAUSED", {}, requestId)); }
    if (type === "RESUME") { running = true; port.postMessage(message("RESUMED", {}, requestId)); }
    if (type === "TEARDOWN" && mode !== "timeout") {
      disposed = mode !== "retained";
      running = !disposed;
      port.postMessage(message("DISPOSED", {}, requestId));
    }
  };
  if (mode !== "no-frame") port.postMessage(message("FIRST_FRAME", {width: mode === "wide" ? 980 : innerWidth, height: innerHeight}));
  if (mode === "duplicate") seq--;
  port.postMessage(message("INPUT_READY", {}));
});
parent.postMessage(message("HELLO", {challenge:mode === "forged" ? "z".repeat(32) : challenge, declarations: ${JSON.stringify(profile)}}), parentOrigin);
</script>`;
}

it.runIf(process.env.VOXA_CHECK_BROWSER_SMOKE === "1")("replays an explicit spending limit in fresh desktop and touch mounts", async () => {
  const browser = await chromium.launch({
    ...(process.platform === "darwin" ? {channel: "chrome"} : {}),
    headless: true, chromiumSandbox: true, env: {},
    args: [...voxaPlayChromiumArgs, "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const outDir = await mkdtemp(join(tmpdir(), "voxa-rule-"));
  const buy = {type: "key", code: "Space"};
  const tap = {type: "tap", at: {x: 0.5, y: 0.5}};
  const plan = RulePlanSchema.parse({
    primary: {desktop: [buy], mobile: [tap], metric: {name: "bought", equals: 1}},
    contrast: {desktop: [buy, buy], mobile: [tap, tap], metric: {name: "denied", equals: true},
      finalState: {name: "coins", equals: 0}},
  });
  try {
    const cases = ["limited", "overspend", "missing-metric", "idle", "swallowed"];
    if ("finalState" in plan.contrast) cases.push("lost-coin");
    for (const mode of cases) {
      const html = game(mode, declarations);
      await writeFile(join(outDir, "index.html"), html);
      const bytes = Buffer.byteLength(html);
      const { canonicalManifest, ...identity } = normalizeAndHashManifest({
        schemaVersion: 1, engineId: template.engine, entry: "index.html", servingProfile: "standard-static",
        files: [{ path: "index.html", bytes, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
        totalBytes: bytes,
      });
      const artifact = {...identity, manifest: canonicalManifest, outDir, durationMs: 0, warnings: []};
      for (const policy of ["feed_desktop", "feed_portrait"] as const) {
        const profile = checkPolicies[policy].deviceProfile;
        const input = {artifactDigest: identity.artifactDigestHex, policy, deviceProfile: profile,
          challenge: "z".repeat(32), policyVersion: "test", releaseId: template.releaseId, declarations};
        const observation = await observeRule(browser, artifact, input, plan, async () => {});
        expect(observation, mode).toEqual(mode === "limited" ? {profile, result: "matched"} :
          mode === "overspend" || mode === "lost-coin" ? {profile, result: "mismatch", phase: "contrast"} :
          {profile, result: "unverified", phase: "primary"});
        if (mode === "limited" && policy === "feed_desktop") {
          for (const controls of [
            { desktop: [{type: "chord", codes: ["KeyA", "Space"]}] },
            { concurrent: {heldCode: "KeyA", actionCode: "Space", heldMetric: "held"} },
          ]) {
            const unsupported = RulePlanSchema.parse({...plan, primary: {...plan.primary, ...controls}});
            expect(await observeRule(browser, artifact, input, unsupported, async () => {}))
              .toEqual({profile, result: "unverified", phase: "primary"});
          }
        }
      }
    }
  } finally {
    await browser.close();
    await rm(outDir, {recursive: true, force: true});
  }
}, 60_000);

// Only local fixture bytes run here. This smoke test has no access to a signing key.
it.runIf(process.env.VOXA_CHECK_BROWSER_SMOKE === "1")("measures real Chromium touch, controls, errors and audio", async () => {
  const browser = await chromium.launch({
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
    headless: true, chromiumSandbox: true, env: {},
    args: [...voxaPlayChromiumArgs, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const outDir = await mkdtemp(join(tmpdir(), "voxa-smoke-"));
  try {
    async function observe(mode: string, policy: CheckPolicy = "feed_portrait", softwareRendering = false) {
      const profile = mode === "multi" ? { ...declarations, inputCapabilities: starterManifests[1].inputCapabilities } : declarations;
      const html = game(mode, profile);
      await writeFile(join(outDir, "index.html"), mode === "tamper" ? html.replace("Start", "Bogus") : html);
      const bytes = Buffer.byteLength(html);
      const { canonicalManifest, ...identity } = normalizeAndHashManifest({
        schemaVersion: 1, engineId: template.engine, entry: "index.html", servingProfile: "standard-static",
        files: [{ path: "index.html", bytes, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8" }],
        totalBytes: bytes,
      });
      return collectVoxaPlayEvidence(browser, {
        ...identity, manifest: canonicalManifest, outDir, durationMs: 0, warnings: [],
      }, {
        artifactDigest: identity.artifactDigestHex, challenge: "z".repeat(32), policyVersion: "test",
        deviceProfile: checkPolicies[policy].deviceProfile, declarations: profile, releaseId: template.releaseId, policy,
        softwareRendering,
        ...(mode === "multi" ? { action: {
          x: 0.25, y: 0.4, dragTo: { x: 0.45, y: 0.6 }, second: { x: 0.75, y: 0.6 },
        } } : {}),
        ...(policy === "feed_desktop" ? { action: { x: 0.5, y: 0.5, key: "Space" } } : {}),
      });
    }
    expect((await observe("good")).feed?.action.changedPixels).toBeGreaterThan(16);
    expect((await observe("good", "publish_boot")).feed).toBeUndefined();
    expect((await observe("good", "feed_desktop")).feed?.action.inputObserved).toBe(true);
    expect((await observe("multi", "feed_landscape")).feed?.action.inputObserved).toBe(true);
    await expect(observe("tamper")).rejects.toThrow(/SHA-256 mismatch/);
    await expect(observe("timeout", "feed_portrait", true)).rejects.toThrow("TIMEOUT_DISPOSED");
    await expect(observe("hud-drift", "feed_portrait", true)).rejects.toThrow("PAUSE_DRIFT");
    for (const [mode, reason] of Object.entries({
      wide: "VIEWPORT_MISMATCH", overlay: "BLOCKED_INPUT", blank: "BLANK_FRAME",
      fake: "NO_INPUT_DELTA", drift: "PAUSE_DRIFT", "hud-drift": "PAUSE_DRIFT", audio: "AUDIO_LEAK",
      missing: "PAGE_OR_RESOURCE_ERROR", "console-error": "PAGE_OR_RESOURCE_ERROR", exception: "PAGE_OR_RESOURCE_ERROR",
      outbound: "PAGE_OR_RESOURCE_ERROR", "hidden-audio": "AUDIO_LEAK", retained: "TEARDOWN_FAILED",
      forged: "INVALID_HELLO", stale: "INVALID_ENVELOPE", duplicate: "INVALID_ENVELOPE",
      "no-frame": "UNEXPECTED_MESSAGE", timeout: "TIMEOUT_DISPOSED",
    })) {
      const error = await observe(mode).then(() => null, error => error);
      expect(error?.message, mode).toBe(reason);
    }
  } finally {
    await browser.close();
    await rm(outDir, { recursive: true, force: true });
  }
}, 60_000);
