import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import {
  UiCraftReportSchema, VisualCriticDimensionIdSchema, VisualCriticVerdictSchema, isVisuallyDeliverable,
  resolveVisualDeliveryStatus, type GameSnapshot, type PlaytestProfile, type UiCraftReport,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { resolveChromiumBinary } from "./browser.js";
import { verifyCardPaint, type PaintProbe } from "./card-paint.js";
import { runTerminalPlaytestForViewport } from "./terminal-probe.js";
import { createCardCapture } from "./ui-craft-capture.js";
import { assessUiCraftEvidence, collectViewportQuality, persistViewportQualityFrames } from "./quality-gate.js";

const digest = "d".repeat(64);
const screens = [
  { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
  { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
] as const;
let browser: Browser;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}, 60_000);

afterAll(async () => { await browser?.close(); });

it("distinguishes rounded-edge raster noise from faint badge paint and restored-frame drift", () => {
  const width = 280, height = 180;
  const probe: PaintProbe = {
    size: [width, height],
    regions: [{
      rect: [8, 8, 262, 158], masks: [], uncertain: false,
      sources: [{ kind: "detail", rect: [21, 23, 48, 48], badge: true }],
    }],
  };
  const frame = (points: [number, number][], delta = 1) => {
    const rgba = Buffer.alloc(width * height * 4, 255);
    for (const [x, y] of points) rgba[(y * width + x) * 4] = 255 - delta;
    return encodePngRgba({ width, height, rgba });
  };
  const original = frame([]);
  // Headless Shell can shift these rounded corners by one level when the covered image is hidden.
  const corners = frame([[17, 9], [11, 13], [9, 23], [9, 155]]);
  expect(verifyCardPaint(probe, original, corners, original)).toEqual(["placeholder"]);
  expect(verifyCardPaint(probe, original, frame([[45, 27]]), original)).toEqual(["unknown"]);
  expect(verifyCardPaint(probe, original, corners, frame([[17, 9]], 4))).toEqual(["unknown"]);
});

function blindPass(uiCraft: UiCraftReport) {
  const artifactDigestHex = uiCraft.artifactDigestHex!;
  const evidence = {
    uiCraft, artifactDigestHex, visualGateMode: "visual-review-v2" as const, playabilityStatus: "verified" as const,
    verificationLevel: "gameplay_verified" as const, promotable: true,
    visualCriticVerdict: VisualCriticVerdictSchema.parse({
      reviewVersion: 1, reviewerModelId: "independent", evidenceManifestHash: "b".repeat(64), artifactDigestHex,
      blindIsolationVerified: true, overallScore: 86, minCriticalScore: 86,
      dimensionScores: VisualCriticDimensionIdSchema.options.map(dimension =>
        ({ dimension, score: 86, rationale: "Observed in motion" })),
      confidence: 0.9, defects: [], unmetUserRequirements: [], decision: "visual_passed", reviewedAtIso: new Date().toISOString(),
    }),
  };
  return [resolveVisualDeliveryStatus(evidence), isVisuallyDeliverable(evidence)];
}

const phases = [
  ["playing", "shop", "shop-card"], ["upgrade", "upgrade", "upgrade-card"],
  ["cleared", "settlement", "result-card"], ["failed", "settlement", "pm-ui-panel"],
] as const;

async function fixture(page: Page, style: string, phase: GameSnapshot["phase"] = "upgrade", role = "choice-card") {
  await page.setContent(`<!doctype html><style>
    body{background:#35344b} article{position:relative;width:260px;height:156px;color:white;
    border-radius:16px;border:1px solid rgba(255,255,255,.18);background:#0f172a;overflow:hidden}
    img,canvas{position:absolute;top:14px;left:12px;width:48px;height:48px}
    svg{position:absolute;left:76px;top:25px} h3,p{position:relative;left:14px;top:60px} p{color:#94a3b8}
    .cover{position:absolute;inset:0;background:#0f172a}
    .frame{position:absolute;inset:0;pointer-events:none;border:12px solid transparent;border-image-slice:12}
  </style>
  <section ${role === "pm-ui-panel" ? 'data-pm-outcome="true" role="dialog"' : ""}>
    <article class="${role}">
      <svg width="24" height="24" stroke="white" fill="none"><circle cx="12" cy="12" r="8"/></svg>
      <h3>Moon shard</h3><p>Boost armor</p>
    </article>
  </section>`, { waitUntil: "domcontentloaded" });
  await page.evaluate(async ({ style, phase }) => {
    const card = document.querySelector("article")!;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    const n = style.startsWith("1px") ? 1 : style === "pixel" ? 8 : 96;
    canvas.width = canvas.height = n;
    ctx.fillStyle = "red";
    if (style !== "transparent" && style !== "empty") ctx.fillRect(0, 0, n, n);
    if (["9slice", "hollow", "pseudo", "illustration"].includes(style)) {
      ctx.fillStyle = "#ffdc75";
      ctx.fillRect(4, 4, 88, 88);
      ctx.clearRect(10, 10, 76, 76);
      if (style === "illustration") {
        const sky = ctx.createLinearGradient(0, 0, 96, 96);
        sky.addColorStop(0, "#5353de");
        sky.addColorStop(1, "#ffd267");
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, 96, 96);
        ctx.fillStyle = "#35344b";
        ctx.beginPath();
        ctx.arc(72, 40, 21, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    if (["mono", "occluded", "pixel"].includes(style)) {
      ctx.clearRect(0, 0, n, n);
      ctx.fillStyle = "#ffe775";
      if (style === "pixel") {
        for (let i = 0; i < 8; i++) ctx.fillRect(i, i % 3, 1, 4);
      } else {
        ctx.beginPath();
        ctx.arc(48, 48, 42, 0, 2 * Math.PI);
        ctx.fill();
        ctx.clearRect(26, 26, 44, 44);
      }
    }
    const url = canvas.toDataURL();
    const badge = (src: string) => {
      const img = new Image();
      img.src = src;
      card.prepend(img);
    };
    switch (style) {
      case "1px-bg": case "hollow": case "illustration": case "1px-both":
        card.style.backgroundImage = "url(" + url + ")";
        card.style.backgroundSize = "100% 100%";
        if (style === "1px-both") badge(url);
        break;
      case "empty": case "pixel": card.prepend(canvas); break;
      case "occluded":
        badge(url);
        card.insertAdjacentHTML("beforeend", '<span class="cover" style="width:64px"></span>');
        break;
      case "bad": card.style.backgroundImage = "url(data:image/png;base64,AAAA)"; break;
      case "pseudo":
        document.querySelector("style")!.textContent += "article::before{background-image:url(" + url + ")}";
        break;
      case "inset": card.style.clipPath = "inset(0)"; break;
      case "wire":
        card.style.backgroundImage = 'url("data:image/svg+xml,' + encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle fill="none" stroke="white" cx="12" cy="12" r="8"/></svg>') + '")';
        break;
      case "9slice": {
        const layer = document.createElement("span");
        layer.className = "frame";
        layer.style.borderImageSource = "url(" + url + ")";
        card.prepend(layer);
        break;
      }
      case "polygon": badge(url); card.style.clipPath = "polygon(18% 0,100% 0,100% 75%,80% 100%,0 100%,0 25%)"; break;
      case "hud": card.setAttribute("data-pm-hud", "score"); card.style.background = "transparent"; break;
      case "pause": card.className = "pm-ui-panel"; card.parentElement!.setAttribute("role", "dialog"); break;
      case "start": card.setAttribute("data-pressmake-start", ""); card.after(card.cloneNode(true));
        card.nextElementSibling!.removeAttribute("data-pressmake-start");
        card.nextElementSibling!.setAttribute("data-pressmake-restart", ""); break;
      case "text": card.querySelector("svg")!.remove(); card.setAttribute("aria-label", "Buy moon shard"); break;
      case "unloaded": badge("https://fixture.test/pending.png"); badge(url); break;
      case "cross-origin": badge("https://other.test/paint.png"); badge(url); break;
      default: badge(url);
    }
    const snapshot = { schemaVersion: 1, phase, sceneId: "arena", seed: 1, tick: 30, recentEvents: [], objects: [], metrics: {} };
    Object.assign(window, { __PRESSMAKE__: { getSnapshot: () => snapshot } });
    if (style !== "unloaded") await Promise.all(Array.from(document.images, img => img.decode()));
  }, { style, phase });
}

for (const screen of screens) describe(`card paint on ${screen.id}`, () => {
  const viewport = screen.id;
  let page: Page;
  let dir: string;
  let releaseImage: (() => Promise<void>) | undefined;
  const evaluate = (script: string) => page.evaluate(script);
  const profile: PlaytestProfile = {
    engineId: "phaser-2d", skeletonId: "blank", visualGateMode: "visual-review-v2",
    viewports: [screen], defaultSceneId: "arena", defaultSeed: 1, requiresWebGL: false, requiresPressMakeHook: true,
    mandatoryAssertions: ["boot_no_errors"], bootTimeoutMs: 500,
  };
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "voxa-card-"));
    page = await browser.newPage({ viewport: screen });
    await page.route("https://fixture.test/", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("https://fixture.test/");
    const png = await page.screenshot();
    await page.route("https://other.test/paint.png", route => route.fulfill({ contentType: "image/png", body: png }));
    await page.route("https://fixture.test/pending.png", route => { releaseImage = () => route.abort(); });
  });
  afterAll(async () => {
    await page?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  for (const engineId of ["phaser-2d", "three-3d"] as const) {
    it.each(phases)(engineId + " captures %s as %s (%s) before reset", async (phase, kind, role) => {
      await fixture(page, "1px-both", phase, role);
      await evaluate(`window.__PRESSMAKE__.restart = () => {
        document.querySelector("article")?.remove();
        window.__PRESSMAKE__.getSnapshot().phase = "playing";
      }`);
      const run = await collectViewportQuality({
        profile: { ...profile, engineId }, viewport, seed: 1, artifactDigestHex: digest,
        evaluate, capture: () => page.screenshot(),
      });
      expect(run.uiCraftViewports?.[0]).toMatchObject({ phase, tick: 30, cardSurfaces: [{ kind, paint: "placeholder" }] });
      await persistViewportQualityFrames(run, dir, dir);
      const report = UiCraftReportSchema.parse(assessUiCraftEvidence(profile, digest, [run]));
      const frame = report.viewports[0]!.frames![0]!;
      expect(frame.role).toBe("card");
      expect(sha256Hex(await readFile(join(dir, frame.path)))).toBe(frame.sha256Hex);
      expect(report.findings[0]).toMatchObject({
        code: "IN_GAME_SAAS_CARD_SLOP", confidence: "confirmed", severity: "blocking",
        viewportId: viewport, phase, tick: 30, screenshotRef: frame.path, screenshotSha256Hex: frame.sha256Hex,
      });
      expect(blindPass(report)).toEqual(["visual_needs_refinement", false]);
      expect(assessUiCraftEvidence(profile, "c".repeat(64), [run])?.findings[0]?.severity).toBe("advisory");
    });
  }

  it("takes no extra screenshots without cards and samples the action that leaves playing", async () => {
    await fixture(page, "hud", "paused");
    let shots = 0;
    const capture = () => { shots++; return page.screenshot(); };
    const empty = await collectViewportQuality({ viewport, seed: 1, profile, evaluate, capture });
    expect(shots).toBe(0);
    expect(empty.uiCraftFrames).toBeUndefined();
    await fixture(page, "solid96", "playing");
    await evaluate("document.querySelector('section').hidden = true");
    const run = await collectViewportQuality({
      viewport, seed: 1, evaluate, capture, artifactDigestHex: digest,
      profile: { ...profile, experienceProbe: { action: "Unlock", expected: "Choose upgrade",
        desktop: [{ type: "key", code: "Space", holdMs: 60 }], mobile: [{ type: "tap", at: { x: .5, y: .5 }, holdMs: 60 }] } },
      replayRepresentativeAction: async () => {
        await evaluate(`document.querySelector("section").hidden = false;
          Object.assign(window.__PRESSMAKE__.getSnapshot(), { phase: "upgrade", tick: 60 })`);
      },
    });
    expect(run.uiCraftViewports).toMatchObject([{ phase: "upgrade", tick: 60, cardSurfaces: [{ kind: "choice" }] }]);
    expect(run.uiCraftFrames).toHaveLength(1);
  });

  it("batches sibling cards, verifies real same-origin CSS, and clears the defect on a painted revision", async () => {
    await fixture(page, "hollow");
    const bytes = await page.evaluate(() => document.querySelector("article")!.style.backgroundImage.slice(5, -2).split(",")[1]);
    await page.route("https://fixture.test/frame.png", route => route.fulfill({
      contentType: "image/png", body: Buffer.from(bytes!, "base64"),
    }));
    await evaluate(`(() => {
      const card = document.querySelector("article");
      card.style.backgroundImage = "none";
      card.querySelector("svg").remove();
      card.append(document.createElement("canvas"));
      card.after(card.cloneNode(true));
    })()`);
    const inspect = async (hash: string) => {
      let shots = 0;
      const group = createCardCapture(viewport, 1, hash);
      await group.sample({ evaluate, capture: () => { shots++; return page.screenshot(); } });
      const run = { viewport, frames: {}, runtime: { rendererBackend: "unknown", degraded: false },
        uiCraftViewports: group.viewports, uiCraftFrames: group.frames };
      await persistViewportQualityFrames(run, dir, dir);
      expect(shots).toBe(3);
      return assessUiCraftEvidence(profile, hash, [run])!;
    };
    const empty = await inspect(digest);
    expect(empty.findings.map(f => f.severity)).toEqual(["blocking", "blocking"]);
    expect(blindPass(empty)).toEqual(["visual_needs_refinement", false]);
    await evaluate(`(async () => {
      const image = new Image();
      image.src = "/frame.png";
      await image.decode();
      for (const el of document.querySelectorAll("article")) {
        el.querySelector("canvas").remove();
        el.style.backgroundImage = "url(/frame.png)";
      }
    })()`);
    const fixed = await inspect("f".repeat(64));
    expect(fixed.findings).toEqual([]);
    expect(blindPass(fixed)).toEqual(["visual_passed", true]);
  });

  it("reuses the terminal outcome before a trusted restart with only two verification captures", async () => {
    const group = createCardCapture(viewport, 1, digest);
    const labels: string[] = [];
    const frames: string[] = [];
    let sessions = 0;
    const result = await runTerminalPlaytestForViewport({
      viewport: screen, seed: 1, startSceneId: "arena", bootTimeoutMs: 4000,
      url: "https://fixture.test/", framesDir: dir, evidenceBaseDir: dir, frames,
      parentConsoleErrors: [], parentWaivedConsoleErrors: [], parentPageErrors: [], trace: [],
      terminalPlaytest: { kind: "finite", requireRestartAfterOutcome: true, outcomes: [{
        outcome: "cleared", action: "Collect the shard", expected: "The round ends",
        metric: { name: "found", equals: true }, settleMs: 80,
        desktop: [{ type: "key", code: "Space", holdMs: 80 }],
        mobile: [{ type: "tap", at: { x: .5, y: .5 }, holdMs: 80 }],
      }] },
      hosts: {
        openIsolatedSession: async () => {
          sessions++;
          const p = await browser.newPage({ viewport: screen, hasTouch: screen.hasTouch });
          const cdp = await p.context().newCDPSession(p);
          return {
            pageErrors: [], consoleErrors: [], waivedConsoleErrors: [],
            navigate: async () => {
              await fixture(p, "1px-badge", "menu", "pm-ui-panel");
              await p.evaluate(`(() => {
                const section = document.querySelector("section");
                section.hidden = true;
                section.insertAdjacentHTML("beforeend", '<button id="btn-restart" style="height:44px">Restart</button>');
                document.body.insertAdjacentHTML("beforeend", '<button id="start">Start</button>');
                const state = window.__PRESSMAKE__.getSnapshot();
                const play = () => {
                  section.hidden = true;
                  state.phase = "playing";
                  state.tick = 0;
                  state.metrics.found = false;
                };
                const finish = () => {
                  if (state.phase !== "playing") return;
                  state.tick = Math.max(12, state.tick + 1);
                  state.phase = "cleared";
                  state.metrics.found = true;
                  section.hidden = false;
                };
                document.querySelector("#start").onclick = e => { e.target.hidden = true; play(); };
                document.querySelector("#btn-restart").onclick = play;
                addEventListener("keydown", e => { if (e.code === "Space") finish(); });
                addEventListener("pointerdown", e => { if (e.target === document.documentElement || e.target === document.body) finish(); });
                setInterval(() => { if (state.phase === "playing") state.tick++; }, 16);
              })()`);
            },
            waitForBootReady: async () => { await p.waitForSelector("#start"); },
            triggerRealStart: () => p.click("#start"),
            evaluate: <T>(script: string) => p.evaluate<T>(script),
            readSnapshot: () => p.evaluate<GameSnapshot>("window.__PRESSMAKE__.getSnapshot()"),
            sendCdp: (method, args) => cdp.send(method as "Page.captureScreenshot", args),
            pause: ms => p.waitForTimeout(ms),
            clickPoint: (x, y) => p.mouse.click(x, y),
            tapPoint: (x, y) => p.touchscreen.tap(x, y),
            capturePngBytes: label => { labels.push(label); return p.screenshot(); },
            close: () => p.close(),
          };
        },
        observeOutcome: async (session, outcome) => {
          await group.sample({ evaluate: session.evaluate, capture: () => session.capturePngBytes("outcome") }, outcome);
        },
      },
    });
    expect(result.assertion?.passed, result.assertion?.message).toBe(true);
    expect(sessions).toBe(2); // Existing active and idle runs.
    expect(frames).toHaveLength(3);
    expect(labels).toEqual(["before", "outcome", "outcome", "outcome", "restart"]);
    expect(group.frames).toHaveLength(0);
    const run = result.runs[0]!;
    expect(group.viewports[0]).toMatchObject({
      phase: "cleared", screenshotRef: run.outcomeScreenshotPath, screenshotSha256Hex: run.outcomeScreenshotSha256Hex,
      tick: run.transitionTick, cardSurfaces: [{ kind: "settlement", paint: "placeholder" }],
    });
    expect(run.restartedCleanly).toBe(true);
  });

  it("preserves three distinct card references and never captures a fourth group", async () => {
    const group = createCardCapture(viewport, 1, digest);
    let shots = 0;
    for (const [phase, , role] of phases) {
      await fixture(page, "solid96", phase, role);
      await group.sample({ evaluate, capture: () => { shots++; return page.screenshot(); } });
    }
    const run = { viewport, frames: {}, runtime: { rendererBackend: "unknown", degraded: false },
      uiCraftViewports: group.viewports, uiCraftFrames: group.frames };
    await persistViewportQualityFrames(run, dir, dir);
    expect(shots).toBe(9);
    expect(new Set(run.uiCraftViewports.map(v => v.screenshotRef)).size).toBe(3);
    for (const input of run.uiCraftViewports) {
      expect(sha256Hex(await readFile(join(dir, input.screenshotRef!)))).toBe(input.screenshotSha256Hex);
    }
  });

  it("restores decoration after a failed readback and downgrades a changing tick", async () => {
    for (const changeTick of [false, true]) {
      await fixture(page, "1px-both");
      let shots = 0;
      const group = createCardCapture(viewport, 1, digest);
      const input = await group.sample({ evaluate, capture: async () => {
        if (++shots === 2) {
          if (!changeTick) throw new Error("Simulated capture failure");
          await evaluate("window.__PRESSMAKE__.getSnapshot().tick++");
        }
        return page.screenshot();
      } });
      expect(input?.cardSurfaces?.[0]?.paint).toBe("unknown");
      expect(await evaluate('getComputedStyle(document.querySelector("img")).visibility')).toBe("visible");
      expect(await evaluate("document.adoptedStyleSheets.length")).toBe(0);
    }
  });

  it("distinguishes full and partial badge covers at fractional coordinates and 125% scale", async () => {
    const scaled = await browser.newPage({ viewport: screen, deviceScaleFactor: 1.25 });
    try {
      await fixture(scaled, "occluded");
      await scaled.addStyleTag({ content: `
        html { overflow-y: scroll; scrollbar-gutter: stable }
        body { margin: 8.375px; font: 16px/1.15 "Segoe UI", Arial, sans-serif }
        .cover { pointer-events: none }
      ` });
      for (const [width, paint] of [[60.25, "placeholder"], [36, "painted"]] as const) {
        await scaled.locator(".cover").evaluate((el, w) => { el.style.width = w + "px"; }, width);
        const input = await createCardCapture(viewport, 1, digest).sample({
          evaluate: script => scaled.evaluate(script), capture: () => scaled.screenshot(),
        });
        expect(input?.cardSurfaces?.[0]?.paint).toBe(paint);
      }
    } finally { await scaled.close(); }
  });

  async function observe(style: string) {
    await fixture(page, style);
    const seed = 1;
    const group = createCardCapture(viewport, seed, digest);
    let shots = 0;
    const capture = async () => {
      shots++;
      if (style === "drift" && shots === 3) await evaluate('document.querySelector("article").style.boxShadow = "inset 0 0 0 10px lime"');
      return page.screenshot();
    };
    await group.sample({ evaluate, capture });
    await group.sample({ evaluate, capture });
    if (style === "unloaded") await releaseImage?.();
    expect(shots).toBeLessThanOrEqual(3);
    const run = { viewport, frames: {}, runtime: { rendererBackend: "unknown", degraded: false },
      uiCraftViewports: group.viewports, uiCraftFrames: group.frames };
    await persistViewportQualityFrames(run, dir, dir);
    const report = assessUiCraftEvidence(profile, digest, [run]);
    return { shots, report, card: run.uiCraftViewports[0]?.cardSurfaces?.[0] };
  }

  it.each(["1px-bg", "1px-badge", "1px-both", "transparent", "solid96", "empty", "occluded", "bad", "pseudo", "inset", "wire"])(
    "never exempts %s", async style => {
      const { report, card } = await observe(style);
      const advisory = ["pseudo", "inset", "wire"].includes(style);
      expect(card?.paint).toBe(advisory ? "unknown" : "placeholder");
      expect(report?.findings[0]).toMatchObject({
        code: "IN_GAME_SAAS_CARD_SLOP", severity: advisory ? "advisory" : "blocking", confidence: advisory ? "probable" : "confirmed",
      });
      expect(blindPass(report!)[1]).toBe(advisory);
    });

  it.each(["pixel", "hollow", "mono", "9slice", "illustration", "polygon", "hud", "pause", "start", "text", "unloaded", "cross-origin", "drift"])(
    "protects %s", async style => {
      const { report, card, shots } = await observe(style);
      if (["hud", "pause", "start"].includes(style)) {
        expect(shots).toBe(0);
        expect(report).toBeUndefined();
        return;
      }
      if (["unloaded", "cross-origin", "drift", "text"].includes(style)) {
        expect(report?.findings[0]).toMatchObject({ severity: "advisory", confidence: "probable" });
        expect(card?.paint).toBe("unknown");
      } else {
        if (style === "polygon") expect(card?.shapedContour).toBe(true);
        else expect(card?.paint).toBe("painted");
        expect(report?.findings).toEqual([]);
      }
      expect(blindPass(report!)).toEqual(["visual_passed", true]);
    });
});
