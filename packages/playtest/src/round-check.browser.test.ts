import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { buildPlaytestProfileWithDesignProbes, createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  DesignConstraintsSchema, type GameSnapshot, type InputTraceStep, type PlaytestProfile, type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { chromium, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { inspectAction } from "./action-evidence.js";
import { actionPlans } from "./action-plan.js";
import { hostAudioProbeScript, type ReviewSource } from "./experience-review.js";
import { replayExperience } from "./experience-replay.js";
import { createReviewStore } from "./review-media.js";
import { runTerminalPlaytestForViewport, type TerminalProbeSession } from "./terminal-probe.js";

// Load the author surface in the test only. The playtest kernel has no agent dependency.
const { executeUnifiedHostTool } = await import(new URL("../../agent/src/host-tools.ts", import.meta.url).href);
const views: ViewportPreset[] = [
  { id: "desktop", width: 480, height: 320, hasTouch: false, isMobile: false },
  { id: "mobile", width: 320, height: 480, hasTouch: true, isMobile: true },
];
const games = [
  { name: "rhythm", code: "KeyD", finish: "KeyF", action: "Hit the downbeat", cue: "First note lights", state: "streak", result: "perfectBars" },
  { name: "puzzle", code: "ArrowRight", finish: "ArrowDown", action: "Slide the tile", cue: "Tile enters the gap", state: "column", result: "solved" },
  { name: "management", code: "KeyH", finish: "KeyS", action: "Harvest wheat", cue: "Grain fills the cart", state: "grain", result: "orders" },
  { name: "rescue", code: "KeyR", finish: "KeyL", action: "Hoist the swimmer", cue: "Swimmer rises to the deck", state: "aboard", result: "rescued" },
  { name: "boomerang", code: "KeyT", finish: "KeyC", action: "Throw the blade", cue: "Blade tags the far ring", state: "tagged", result: "catches" },
  { name: "build", code: "KeyB", finish: "Space", action: "Raise a pier", cue: "A support rises", state: "piers", result: "bridges" },
  { name: "sandbox", code: "KeyP", finish: "KeyU", action: "Plant a tree", cue: "A tree grows", state: "trees", result: "undos" },
  { name: "shortcut", code: "KeyJ", finish: "KeyX", action: "Jump the fence", cue: "Runner crosses the fence", state: "over", result: "escapes" },
] as const;
type Game = typeof games[number];
const faults = ["valid", "broken final step", "HUD only", "duplicate settlement", "dirty restart", "idle auto-win"] as const;
type Fault = typeof faults[number];
type RestartFault = "lost keys" | "lost touch" | "lost both" | "broken click" | "fake setup" |
  "late timer" | "stale event" | "duplicate after restart" | "error overlay";
const three = (game: Game) => ["rescue", "boomerang", "build"].includes(game.name);

let browser: Browser;
const modules = new Map<string, Buffer>();
beforeAll(async () => {
  const require = createRequire(new URL("../../three-runtime/package.json", import.meta.url));
  for (const file of ["three.module.js", "three.core.js"])
    modules.set("/" + file, await readFile(join(dirname(require.resolve("three")), file)));
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: chromiumRenderingArgs(true),
    ...(executablePath ? { executablePath } : {}) });
}, 30000);
afterAll(async () => { await browser?.close(); });

const render3D = `
  import * as T from "/three.module.js";
  const renderer = new T.WebGLRenderer({canvas, antialias: true});
  renderer.setSize(innerWidth, innerHeight);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(45, innerWidth/innerHeight, .1, 30);
  camera.position.set(0, 2, 6);
  camera.lookAt(0,0,0);
  function mesh(shape, color) {
    const object = new T.Mesh(shape, new T.MeshNormalMaterial());
    if (color) object.material = new T.MeshBasicMaterial({color});
    scene.add(object);
    return object;
  }
  const base = mesh(new T.BoxGeometry(3,.18,1),0x247f91);
  base.position.y = -1;
  const subject = mesh(game.name === "rescue" ? new T.SphereGeometry(.42) :
    game.name === "boomerang" ? new T.TorusGeometry(.48,.15,12,32,4.5) : new T.BoxGeometry(.65,1.6,.65));
  const target = mesh(new T.BoxGeometry(1,.2,1), 0xedb343);
  function draw() {
    if (game.name === "rescue") {
      target.position.set(.6,.25,0);
      subject.position.set(aboard ? .6 : -.7, aboard ? .77 : -.6, won ? -2 : 0);
    } else if (game.name === "boomerang") {
      target.position.set(.75,.3,-.6);
      subject.position.set(inFlight ? 0 : tagged && !won ? .72 : -.68,inFlight ? 1 : .42,tagged && !won ? -.35 : .5);
      subject.rotation.z = inFlight ? 1.1 : tagged ? 2.4 : 0;
    } else {
      subject.position.y = piers ? -.1 : -1.6;
      target.visible = !!won;
      target.position.set(0,.8,0);
      target.scale.x = 3;
    }
    renderer.render(scene, camera);
  }`;

const render2D = `
  canvas.width = 320; canvas.height = 240;
  const ctx = canvas.getContext("2d");
  function draw() {
    const rect = (x,y,w,h,color) => { ctx.fillStyle = color; ctx.fillRect(x,y,w,h); };
    rect(0,0,320,240,"#153040");
    const gold="#ffba22", white="#fcfcfe", teal="#15e8ae";
    switch(game.name) {
      case "rhythm":
        rect(30,75,90,90,streak ? gold : "#467"); rect(200,75,90,90,won ? gold : "#467"); break;
      case "puzzle":
        rect(142,140,76,76,teal); rect(column ? 145 : 60,won ? 143 : 60,70,70,gold); break;
      case "management":
        rect(185,135,95,30,white); rect(grain ? 195 : 45,75,75,60,gold); break;
      case "sandbox":
        if(trees) { rect(150,100,20,80,gold); rect(110,55,100,80,teal); } break;
      case "shortcut":
        rect(140,80,16,115,white); rect(over ? 220 : 40,130,50,65,gold); break;
    }
  }`;

function documentFor(game: Game, fault: Fault | RestartFault, lose: boolean) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>*{margin:0;touch-action:none}canvas{width:100vw;height:100vh;display:block}
    button,section{position:fixed;top:35%;left:25%;width:50%;height:30%;background:white}
    section{background:#c45;text-align:center}small{position:fixed;top:5%;color:white}</style>
    <canvas></canvas><small>0</small><button id="start">Start</button>
    <section role="dialog" hidden>Round complete<button id="btn-restart">Restart</button></section>
    <script type="module">
    const game=${JSON.stringify(game)}, fault=${JSON.stringify(fault)}, canvas=document.querySelector("canvas");
    const start=document.querySelector("#start"), dialog=document.querySelector("section");
    let phase="menu", tick=0, won=0, streak=0, column=0, grain=0, aboard=0, tagged=0, piers=0, trees=0, over=0, undos=0;
    let beat=0, inFlight=false;
    let restarted=false, preparedAt, pending=false, recentEvents=[];
    ${three(game) ? render3D : render2D}
    function reset() {
      phase="playing"; tick=0; dialog.hidden=true; start.hidden=true;
      if(fault!=="dirty restart") won=0;
      streak=column=grain=aboard=tagged=piers=trees=over=undos=0;
      inFlight=false;
      preparedAt=undefined; pending=false; recentEvents=[];
      draw();
    }
    start.onclick=reset;
    document.querySelector("#btn-restart").onclick=()=>{
      if(fault==="broken click") return;
      restarted=true; reset();
    };
    function settle() {
      phase=${lose ? '"failed"' : '"cleared"'}; won++; dialog.hidden=false;
      if(preparedAt!==undefined && !(restarted && fault==="stale event")) recentEvents=["solved"];
      if(fault==="duplicate settlement" || restarted && fault==="duplicate after restart")
        document.body.append(dialog.cloneNode(true));
      if(restarted && fault==="error overlay") dialog.className="pm-orig-error";
    }
    function act(first) {
      if(phase!=="playing") return;
      if(preparedAt!==undefined) {
        if(!first && column===1 && !(restarted && fault==="late timer")) pending=true;
        return;
      }
      if(first) {
        document.querySelector("small").textContent="Score +100";
        if(fault==="HUD only") return;
        switch(game.name) {
          case "rhythm": beat=tick; streak++; break;
          case "puzzle": column=(column+1)%2; break;
          case "management": grain++; break;
          case "rescue": aboard=1; break;
          case "boomerang": inFlight=true; break;
          case "build": piers++; break;
          case "sandbox": trees++; break;
          case "shortcut": over=1; if(fault!=="broken final step" && fault!=="idle auto-win") settle(); break;
        }
      } else if(fault!=="broken final step" && (fault!=="idle auto-win" || game.name==="sandbox")) {
        if(game.name==="shortcut") {
          // Walking around the fence is legal too. Jumping need not spend two moves.
          if(over) settle(); else over=1;
        } else if(game.name==="sandbox" && trees) {
          if(trees && fault!=="dirty restart") trees--;
          undos+=fault==="duplicate settlement" ? 2 : 1;
        } else if(streak===1 && tick-beat<120 || column===1 || grain>0 || aboard || tagged || piers===1) {
          if(grain) grain--;
          settle();
        }
      }
      draw();
    }
    function release(e) {
      if(e.isTrusted && inFlight) { inFlight=false; tagged=1; draw(); }
    }
    onkeyup=release;
    canvas.onpointerup=release;
    onkeydown=e=>{
      if(restarted && (fault==="lost keys" || fault==="lost both")) return;
      if(e.isTrusted && [game.code,game.finish].includes(e.code)) act(e.code===game.code);
    };
    canvas.onpointerdown=e=>{
      if(restarted && (fault==="lost touch" || fault==="lost both")) return;
      if(e.isTrusted && e.pointerType==="touch") act(e.clientX<innerWidth/2);
    };
    setInterval(()=>{
      if(phase!=="playing") return;
      tick++;
      if(pending || fault==="late timer" && tick-preparedAt>=32) { settle(); draw(); }
      // Give the mobile compositor time for the before-input capture. Only
      // the timer can end this variant, including in the isolated idle run.
      if(fault==="idle auto-win" && tick===50) settle();
    },16);
    window.__PRESSMAKE__={prepareTerminalScenario(id,params) {
      if(id!=="near_finish" || params.column!==1 || preparedAt!==undefined) return false;
      preparedAt=tick; column=params.column; recentEvents=["prepared"]; draw();
      if(restarted && fault==="fake setup") settle();
      return true;
    },getSnapshot:()=>({schemaVersion:1,tick,sceneId:"main",seed:42,phase,
      metrics:{streak,column,grain,aboard,tagged,inFlight,piers,trees,over,undos,
        restored:trees===0 && undos===1 && phase==="playing", [game.result]:game.name==="sandbox"?undos:won},
      recentEvents,objects:[]})};
    draw();
    </script>`;
}

function sourceFor(viewport: ViewportPreset, html: string, visits: string[]): ReviewSource {
  return {
    viewport, url: "https://round.invalid/", bootTimeoutMs: 5000,
    async open(mode): Promise<TerminalProbeSession> {
      const page = await browser.newPage({ viewport, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch });
      const pageErrors: string[] = [], consoleErrors: string[] = [];
      page.on("pageerror", e => pageErrors.push(e.message));
      page.on("console", e => { if (e.type() === "error") consoleErrors.push(e.text()); });
      await page.addInitScript(hostAudioProbeScript(mode));
      await page.route("**/*", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/") {
          visits.push(viewport.id);
          await route.fulfill({ contentType: "text/html", body: html });
        } else if (modules.has(path)) await route.fulfill({ contentType: "text/javascript", body: modules.get(path)! });
        else await route.fulfill({ status: 204 });
      });
      const cdp = await page.context().newCDPSession(page);
      return {
        consoleErrors, pageErrors, waivedConsoleErrors: [],
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async timeout => {
          await page.waitForFunction("!!window.__PRESSMAKE__", null, { timeout });
          // The hook can be ready while Chromium is still presenting the
          // initial document surface. Wait for layout and paint before Start.
          await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        },
        triggerRealStart: async () => { if (viewport.hasTouch) await page.tap("#start"); else await page.click("#start"); },
        evaluate: <T>(expr: string) => page.evaluate<T>(expr),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.__PRESSMAKE__.getSnapshot()"),
        sendCdp: (method, args) => cdp.send(method as "Page.captureScreenshot", args),
        pause: ms => page.waitForTimeout(ms),
        clickPoint: (x,y) => page.mouse.click(x,y),
        tapPoint: (x,y) => page.touchscreen.tap(x,y),
        capturePngBytes: () => page.screenshot({ type: "png" }),
        close: () => page.close(),
      };
    },
  };
}

function declaration(game: Game, lose: boolean) {
  const motion = game.name === "boomerang";
  const controls = (code: string, x: number, holdMs = 80) => ({
    desktop: [{ type: "key", code, holdMs }],
    mobile: [{ type: "tap", at: { x, y: 0.6 }, holdMs }],
  });
  const experienceProbe = { action: game.action, expected: game.cue, metric: { name: game.state, equals: 1 },
    ...controls(game.code, 0.2, motion ? 480 : 80) };
  const append = controls(game.finish, 0.8);
  const terminal = game.name === "sandbox" ? {
    outcome: "endless", recovery: { id: "undo", action: "Undo planting", expected: "The plot is empty again",
      metric: { name: "restored", equals: true }, mode: "discrete", observeMs: 1100, append },
  } : {
    outcome: lose ? "lose" : "win", action: game.name === "shortcut" ? game.action : "Finish " + game.name,
    expected: lose ? "The order fails" : "Complete the round", metric: { name: game.result, equals: 1 }, settleMs: 300,
    ...(game.name === "shortcut" ? {} : { append }),
  };
  return {
    gameplayCheck: JSON.stringify({ experienceProbe, gameplayRule: { kind: "open" } }),
    roundCheck: JSON.stringify({ path: "primary", moment: {
      id: game.name, action: game.action, expected: game.cue, observeMs: 120,
      ...(motion ? { mode: "motion", anchor: "held", contact: { operator: "eq", metric: "inFlight", value: true } }
        : { mode: "discrete" }),
    }, terminal }),
  };
}

async function run(game: Game, fault: Fault, mode: "round" | "ordinary" | "lose" = "round") {
  const withRound = mode !== "ordinary";
  const workspaceDir = await mkdtemp(join(tmpdir(), "round-check-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const engineId = three(game) ? "three-3d" : "phaser-2d";
    const profile: PlaytestProfile = {
      engineId, viewports: views, requiresWebGL: three(game), requiresPressMakeHook: true,
      mandatoryAssertions: ["real_input_moves_player"], bootTimeoutMs: 5000, defaultSeed: 42, defaultSceneId: "main",
    };
    const file = "design-constraints.json";
    await ops.writeText(file, JSON.stringify({
      schemaVersion: 1, gameTitle: game.name, engineId, creatorRequest: game.action,
      coreFantasy: game.action, coreLoop: game.cue, keyChoices: ["first", "second"], lockedRules: [],
      visualDirection: { palette: [], camera: "fixed", readabilityHierarchy: ["player"], uiSafeZones: "edges" },
      audioDirection: { mood: "silent" },
    }));
    const { gameplayCheck, roundCheck } = declaration(game, mode === "lose");
    const visits: string[] = [];
    const html = documentFor(game, fault, mode === "lose");
    const store = await createReviewStore(workspaceDir);
    const binding = { seed: 42, startSceneId: "main", artifact: { builtFromSourceRev: sha256Hex(html) } };
    // The adapter uses the production replay kernels directly. Keep the combined
    // observation independent of the host's aggregate promotion verdict.
    const records: Array<{
      viewport: ViewportPreset;
      actions: Awaited<ReturnType<typeof inspectAction>>[];
      terminal: Awaited<ReturnType<typeof runTerminalPlaytestForViewport>> | undefined;
      trace: InputTraceStep[];
    }> = [];
    let calls = 0;
    const result = await executeUnifiedHostTool({
      workspaceDir, ops, mode: "execute", toolSurface: "unified", engineId,
      callbacks: { async playtestCandidate() {
        calls++;
        const bytes = await ops.readText(file);
        const raw = JSON.parse(bytes);
        const design = DesignConstraintsSchema.parse(raw);
        const effective = buildPlaytestProfileWithDesignProbes(profile, design);
        const observedActions = [];
        const gateReasons = [];
        expect(effective.regressionProbes).toBeUndefined();
        for (const viewport of views) {
          const source = sourceFor(viewport, html, visits);
          const plans = actionPlans({ audio: "unavailable", actionProbes: design.actionProbes }, viewport,
            effective.experienceProbe, [], []);
          const actions = [];
          for (const plan of plans)
            actions.push(await inspectAction(source, binding, plan, store, new Set()));
          const trace: InputTraceStep[] = [];
          const terminal = effective.terminalPlaytest && await runTerminalPlaytestForViewport({
            viewport, terminalPlaytest: effective.terminalPlaytest, ...binding, trace, framesDir: workspaceDir,
            url: source.url, bootTimeoutMs: source.bootTimeoutMs, frames: [], parentPageErrors: [],
            parentConsoleErrors: [], parentWaivedConsoleErrors: [],
            hosts: { openIsolatedSession: () => source.open("unavailable") },
          });
          for (const end of terminal?.runs ?? []) if (!end.passed)
            gateReasons.push(`Terminal reachability failed for "${end.outcome}" on "${viewport.id}": ${end.failureReason}`);
          if (fault === "valid") {
            const page = await source.open("unavailable");
            try {
              await page.navigate(source.url, source.bootTimeoutMs);
              await page.waitForBootReady(source.bootTimeoutMs);
              await page.triggerRealStart(trace);
              const detail = await replayExperience(effective.experienceProbe!, viewport, { ...page, send: page.sendCdp }, []);
              observedActions.push({ viewport: viewport.id, passed: true, detail });
            } finally { await page.close(); }
          }
          records.push({ viewport, actions, terminal, trace });
        }
        const assertions = records.flatMap(r => r.terminal?.assertion ?? []);
        const failures = assertions.filter(a => !a.passed);
        const totalCount = observedActions.length + assertions.length;
        return { ok: true, promotable: false, totalCount, passedCount: totalCount - failures.length,
          candidateSourceDigest: sha256Hex(bytes), artifactDigestHex: sha256Hex(html),
          requiredViewports: views.map(v => v.id), evaluatedViewports: views.map(v => v.id),
          reviewContext: { frames: [], observedActions }, gateReasons, failedAssertions: failures.map(a => a.message),
          summary: "Kernel observations only", consoleErrors: [], screenshotDataUrls: [] };
      } },
    }, "pressmake_verify", { action: "playtest_candidate", gameplayCheck, ...(withRound ? { roundCheck } : {}) });
    expect(result.ok, result.text).toBe(true);
    const receipt = result.details.roundCheck;
    if (!withRound) expect(receipt).toBeUndefined();
    else if (fault === "valid") expect(receipt).toMatchObject({ execution: "executed", selectedPath: "passed",
      terminal: { scope: game.name === "sandbox" ? "endless_sandbox" : mode === "lose" ? "lose_only" : "start_to_win" } });
    else if (game.name !== "sandbox") {
      expect(receipt.terminal.status).toBe("failed");
      if (fault === "idle auto-win") expect(receipt.terminal.scope).toBe("timer_auto_clear");
    }
    expect(calls).toBe(1);
    expect(records).toHaveLength(views.length);
    expect(browser.contexts()).toHaveLength(0);
    return { records, visits };
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
}

describe.each(games)("$name", game => {
  it.each(faults)("%s on desktop and touch", async fault => {
    const { records } = await run(game, fault);
    for (const { actions, terminal, viewport, trace } of records) {
      const [action, recovery] = actions;
      const touch = viewport.hasTouch;
      const detail = [viewport.id, action?.reason, recovery?.reason, terminal?.assertion?.message].join(" ");
      expect(actions.length, detail).toBe(game.name === "sandbox" ? 2 : 1);
      expect(action?.inputs.some(e => e.down && (touch ? e.control.startsWith("touch") : e.control === game.code)), detail).toBe(true);
      if (fault === "HUD only") expect(action?.diagnostics?.outcome, detail).toBe("missing");
      else {
        expect(action?.status, detail).toBe("observed");
        expect(action?.idleCompared).toBe(true);
        expect(action?.frames.map(f => f.role)).toEqual(game.name === "boomerang" ?
          ["before", "peak", "after"] : ["before", "after"]);
      }
      if (game.name === "sandbox") {
        expect(terminal?.runs).toEqual([]);
        expect(terminal?.assertion).toBeNull();
        if (fault === "valid") expect(recovery?.status, detail).toBe("observed");
        else expect(recovery?.status, detail).not.toBe("observed");
        if (fault === "idle auto-win") expect(recovery?.frames.at(-1)?.phase, detail).toBe("cleared");
      } else {
        const end = terminal?.runs[0];
        expect(terminal?.assertion?.passed, detail).toBe(fault === "valid");
        const rounds = fault === "valid" || fault === "idle auto-win" ? 2 : 1;
        expect(trace.filter(s => s.action === (touch ? "pointer_tap" : "key_down")), detail)
          .toHaveLength(rounds * (game.name === "shortcut" ? 1 : 2));
        if (fault === "valid") {
          expect(end).toMatchObject({ passed: true, restartedCleanly: true, visibleOutcomeDialogCount: 1, reachedPhase: "cleared",
            postRestartReplay: { phase: "cleared", metric: { name: game.result, before: 0, after: 1 } } });
          expect(end!.idleComparedTicks).toBeGreaterThanOrEqual(Math.max(end!.transitionTick, end!.postRestartReplay!.endTick));
        } else {
          const errors = {
            "broken final step": /transitioned 0 .* 0/,
            "HUD only": /transitioned 0 .* 0/,
            "duplicate settlement": /Duplicate visible outcome dialogs/,
            "dirty restart": /retained terminal gameplay metric/,
            "idle auto-win": /without (real gameplay )?input/,
          };
          expect(end?.failureReason, detail).toMatch(errors[fault]);
        }
      }
    }
  }, 45000);
});

it("checks a declared loss and restart independently of any win", async () => {
  const { records } = await run(games[2], "valid", "lose");
  for (const record of records) expect(record.terminal?.runs[0]).toMatchObject({
    reachedPhase: "failed", passed: true, restartedCleanly: true, postRestartReplay: { phase: "failed" },
  });
});

it("keeps the ordinary representative replay at one visit per device with no round declaration", async () => {
  const { visits, records } = await run(games[1], "valid", "ordinary");
  expect(visits).toEqual(["desktop", "mobile"]);
  for (const record of records) {
    expect(record.actions).toEqual([]);
    expect(record.terminal).toBeUndefined();
  }
});

async function runPrepared(viewport: ViewportPreset, fault: RestartFault | "valid",
  options: { eventOnly?: boolean; cancel?: "replay" | "idle" } = {}) {
  const framesDir = await mkdtemp(join(tmpdir(), "restart-check-"));
  const visits: string[] = [], stages: string[] = [];
  const source = sourceFor(viewport, documentFor(games[1], fault, false), visits);
  const controller = new AbortController();
  try {
    const result = await runTerminalPlaytestForViewport({
      viewport, seed: 42, startSceneId: "main", framesDir, trace: [], frames: [],
      url: source.url, bootTimeoutMs: source.bootTimeoutMs, signal: controller.signal,
      parentConsoleErrors: [], parentPageErrors: [], parentWaivedConsoleErrors: [],
      terminalPlaytest: { kind: "finite", requireRestartAfterOutcome: true, outcomes: [{
        outcome: "cleared", action: "Slide down", expected: "Solved", settleMs: 120,
        setup: { hookId: "near_finish", params: { column: 1 } },
        ...(!options.eventOnly ? { metric: { name: "solved", equals: 1 } } : {}),
        desktop: [{ type: "key", code: "ArrowDown", holdMs: 80 }],
        mobile: [{ type: "tap", at: { x: 0.8, y: 0.6 }, holdMs: 80 }],
      }] },
      hosts: { async openIsolatedSession(_, role) {
        const page = await source.open("unavailable");
        stages.push(role);
        return {
          ...page,
          capturePngBytes: label => { stages.push(label); return page.capturePngBytes(label); },
          async sendCdp(method, args) {
            const result = await page.sendCdp(method, args);
            if (args.type === "rawKeyDown" || args.type === "touchStart") {
              stages.push("input");
              if (options.cancel === "replay" && stages.includes("restart")) controller.abort();
            }
            return result;
          },
          async pause(ms) {
            if (options.cancel === "idle" && role === "idle") controller.abort();
            await page.pause(ms);
          },
          async close() { await page.close(); stages.push("close " + role); },
        };
      } },
    });
    expect(result.runs).toHaveLength(1);
    expect(result.assertion?.passed).toBe(result.runs[0]!.passed);
    return { run: result.runs[0]!, stages, visits };
  } finally {
    await rm(framesDir, { recursive: true, force: true });
    expect(browser.contexts()).toHaveLength(0);
    if (options.cancel) {
      expect(controller.signal.aborted).toBe(true);
      expect(stages.filter(stage => stage.startsWith("close ")).sort()).toEqual(
        options.cancel === "idle" ? ["close active", "close idle"] : ["close active"]);
    }
  }
}

describe("prepared finite round after a real restart", () => {
  it.each(["valid", "lost keys", "lost touch", "lost both"] as const)("%s on desktop and touch", async fault => {
    for (const viewport of views) {
      const { run, stages, visits } = await runPrepared(viewport, fault);
      const broken = fault === "lost both" || fault === (viewport.hasTouch ? "lost touch" : "lost keys");
      expect(visits).toEqual([viewport.id, viewport.id]);
      expect(stages).toEqual(["active", "before", "input", "outcome", "restart", "input", "idle", "close idle", "close active"]);
      expect(run, run.failureReason).toMatchObject({
        passed: !broken, reachedPhase: "cleared", restartedCleanly: true, setupHookUsed: "near_finish",
        postRestartReplay: {
          seed: 42, sceneId: "main", phase: broken ? "playing" : "cleared",
          inputs: [viewport.hasTouch ? { action: "pointer_tap" } : { action: "key_down", key: "ArrowDown" }],
          metric: { name: "solved", before: 0, after: broken ? 0 : 1 }, newEvents: broken ? [] : ["solved"],
        },
      });
      const replay = run.postRestartReplay!;
      expect(replay.startTick).toBeGreaterThanOrEqual(run.postRestartAdvancedTick!);
      expect(replay.inputTick).toBeGreaterThanOrEqual(replay.startTick);
      expect(replay.endTick).toBeGreaterThan(replay.inputTick);
      expect(run.idleComparedTicks).toBeGreaterThanOrEqual(Math.max(
        run.transitionTick - run.baselineTick, replay.endTick - replay.startTick));
      if (broken) expect(run.failureReason).toMatch(/Post-restart replay failed: .*solved transitioned 0 .* 0/);
    }
  });

  it("rejects a timer that clears only beyond the first round's comparison window", async () => {
    const { run } = await runPrepared(views[0]!, "late timer");
    expect(run.transitionTick - run.baselineTick).toBeLessThan(32);
    expect(run.postRestartReplay).toMatchObject({ phase: "cleared", metric: { before: 0, after: 1 } });
    expect(run.postRestartReplay!.endTick - run.postRestartReplay!.startTick).toBe(32);
    expect(run.passed).toBe(false);
    expect(run.failureReason).toContain("without real gameplay input");
  });

  it("accepts a fresh gameplay event after both near-finish setups", async () => {
    const { run } = await runPrepared(views[1]!, "valid", { eventOnly: true });
    expect(run, run.failureReason).toMatchObject({ passed: true, postRestartReplay: { newEvents: ["solved"] } });
  });

  it.each([
    ["broken click", /did not return to playing/],
    ["fake setup", /Post-restart replay failed: Terminal setup must leave/],
    ["stale event", /requires a changed gameplay metric or a new gameplay event/],
    ["duplicate after restart", /Duplicate visible outcome dialogs/],
    ["error overlay", /Shell error overlay/],
  ] as const)("rejects %s", async (fault, reason) => {
    const { run, stages } = await runPrepared(views[0]!, fault, { eventOnly: true });
    expect(run.passed).toBe(false);
    expect(run.failureReason).toMatch(reason);
    if (fault === "fake setup") expect(stages.filter(stage => stage === "input")).toHaveLength(1);
  });

  it.each(["replay", "idle"] as const)("closes every session on cancellation during %s", async cancel => {
    await expect(runPrepared(views[1]!, "valid", { cancel })).rejects.toMatchObject({ name: "AbortError" });
  });
});
