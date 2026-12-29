import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { Browser } from "playwright-core";
import {
  PlaywrightPlaytestRunner, chromium, chromiumPlatformArgs, resolveChromiumBinary, resolveRunnerWebglPolicy,
} from "@pressmake/playtest";
import type { BootObservation, CodingRunRequest, RuntimeEvent, SessionSnapshot } from "@pressmake/protocol";
import { StudioHost, type SequencedStudioEvent } from "../../host.js";

function gameSource(main: string, three: boolean) {
  if (!three) return main;
  // The blank example handles Space but intentionally draws no world.
  return 'import * as THREE from "three";\n' + main
    .replace('requestedBackend: "auto"', 'requestedBackend: "webgl2"')
    .replace("onInit(_ctx) {", `onInit(ctx) {
      const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1, 0.36, 96, 16), new THREE.MeshNormalMaterial());
      ctx.scene.add(knot);
      ctx.scene.background = new THREE.Color(0x245575);
      ctx.camera.position.set(0, 0, 5);
      ctx.camera.lookAt(0, 0, 0);
    },
    onFrame(ctx) {
      ctx.scene.rotation.y = actionCount * 0.65;`);
}

it.each(["three-3d", "phaser-2d"] as const)("only retains working %s drafts across broken writes", async engineId => {
  const three = engineId === "three-3d";
  const targetDir = await mkdtemp(path.join(os.tmpdir(), "pm-preview-boot-"));
  const runner = new PlaywrightPlaytestRunner({ headless: true });
  const replay = vi.spyOn(runner, "run");
  const observations: BootObservation[] = [];
  const sample = runner.probeBoot.bind(runner);
  const probe = vi.spyOn(runner, "probeBoot").mockImplementation(async params => {
    const observed = await sample(params);
    observations.push(observed);
    return observed;
  });
  const snapshot: SessionSnapshot = {
    formatVersion: 1, adapterKind: "mock", provider: "mock", modelId: "test", headerJson: "{}",
    entriesJson: "[]", activeLeafId: null, savedAt: new Date().toISOString(),
  };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let notify!: (request: CodingRunRequest, emit?: (event: RuntimeEvent) => void) => void;
  const ready = new Promise<(text: string) => Promise<void>>(resolve => {
    notify = (request, emit) => {
      let count = 0;
      resolve(async text => {
        await writeFile(path.join(request.workspaceDir, "src/main.ts"), text);
        emit!({ type: "tool_finished", attemptId: request.attemptId, callId: String(++count),
          toolName: "write_file", ok: true, durationMs: 1, timestamp: new Date().toISOString() });
      });
    };
  });
  const host = new StudioHost({
    playtest: runner,
    codingSessionFactory: () => ({
      adapterKind: "mock",
      async run(request, emit) {
        notify(request, emit);
        request.signal?.addEventListener("abort", release, { once: true });
        await hold;
        return { attemptId: request.attemptId, disposition: "settled", settled: true, cancelled: true,
          finalText: "", inputTokens: 0, outputTokens: 0, costUsd: 0, provider: "mock", modelId: "test", snapshot };
      },
      async cancel() { release(); },
      async awaitSettled() {},
      async exportSnapshot() { return snapshot; },
      async restore() {},
    }),
  });
  let browser: Browser | undefined;
  const events: SequencedStudioEvent["event"][] = [];
  const ring = host["interactiveCandidates"];
  const compiles = vi.spyOn(host["compilationCache"], "validateAndBuildWithReceipt");
  let turn: ReturnType<StudioHost["submitAgentTurn"]> | undefined;
  try {
    const project = await host.createProject({ targetDir, name: "Desktop boot", engineId, skeletonId: "blank",
      initialPrompt: "Build a spinning game", autoBootstrapV1: false });
    const identity = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
    const cas = (await host.getProjectState()).pointers.casVersion;
    const game = gameSource(await readFile(path.join(targetDir, "src/main.ts"), "utf8"), three);
    host.subscribe(({ event }) => events.push(event));
    turn = host.submitAgentTurn({ ...identity, expectedRevision: 0, expectedCasVersion: cas,
      turnToken: "preview-boot", prompt: "Build a spinning game", maxAiRepairRounds: 0 });
    const write = await Promise.race([ready, turn.then(result => { throw new Error(JSON.stringify(result)); })]);
    const updates = () => events.filter(event => event.type === "live_preview_updated");
    const outcome = async (text: string) => {
      const index = events.length;
      await write(text);
      return vi.waitUntil(() => events.slice(index).find(event => event.type === "live_preview_updated" ||
        (event.type === "live_preview_building" && event.probeState === "editing_in_progress")),
        { timeout: 60_000 });
    };
    const good = game + '\ndocument.title = "Good";';
    const first = await outcome(good);
    if (first.type !== "live_preview_updated") throw new Error("No first candidate");
    const { executablePath } = await resolveChromiumBinary();
    const { renderingArgs } = resolveRunnerWebglPolicy({ engineId, requiresWebGL: three });
    browser = await chromium.launch({
      headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}),
      args: ["--mute-audio", ...chromiumPlatformArgs(), ...renderingArgs],
    });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    async function mount() {
      const draft = await host.startDraftPreview({ ...identity, expectedBaseRevision: 0, expectedBaseCasVersion: cas,
        frameAncestorsOrigin: "pressmake://workbench" });
      if (draft.superseded) throw new Error("Superseded draft");
      const status = (await page.goto(draft.baseUrl + "/"))?.status();
      expect(status).toBe(200);
      return draft.candidateId;
    }
    async function play() {
      if (three) await page.locator("#btn-start").click();
      const state = () => page.evaluate(() => (globalThis as unknown as {
        __PRESSMAKE__?: { getSnapshot(): { phase: string; tick: number; metrics: Record<string, number> } };
      }).__PRESSMAKE__?.getSnapshot());
      await vi.waitFor(async () => {
        const snapshot = await state();
        expect(snapshot?.phase).toBe("playing");
        expect(snapshot?.tick).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      const metric = three ? "actionCount" : "score";
      if (three) await page.locator("canvas").first().click();
      expect((await state())?.metrics[metric]).toBe(0);
      await page.keyboard.press("Space");
      await vi.waitFor(async () => expect((await state())?.metrics[metric]).toBe(1),
        { timeout: 5000 });
      expect(errors).toEqual([]);
    }
    const rejected = async (source: string) => {
      expect(await outcome(source)).toMatchObject({
        type: "live_preview_building", probeState: "editing_in_progress", keepingLastGood: true,
      });
      expect([...ring.keys()]).toEqual([first.candidateId]);
      expect(updates()).toEqual([first]);
      expect(await mount()).toBe(first.candidateId);
      await play();
    };

    const firstBoots = three ? 0 : 1;
    expect(replay).toHaveBeenCalledTimes(three ? 1 : 0);
    expect(probe).toHaveBeenCalledTimes(firstBoots);
    if (!three) expect(first.badgeLabel).toBe("Desktop preview booted");
    expect(await mount()).toBe(first.candidateId);
    await play();

    await rejected("const broken = (;");
    expect(probe).toHaveBeenCalledTimes(firstBoots);
    await rejected('if (typeof window === "object") throw new Error("LIVE_CRASH");\n' + game);
    expect(probe).toHaveBeenCalledTimes(firstBoots + 1);
    const crash = observations.at(-1)!;
    expect(crash.pageErrors.join(" ")).toContain("LIVE_CRASH");
    expect(crash).toMatchObject({ hookDetected: false, rendered: false });

    await rejected(`
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      document.body.append(canvas);
      const pen = canvas.getContext("2d")!;
      pen.fillStyle = "blue";
      pen.fillRect(0, 0, 640, 360);
      pen.fillStyle = "white";
      pen.fillRect(100, 100, 100, 100);
    `);
    expect(probe).toHaveBeenCalledTimes(firstBoots + 2);
    expect(observations.at(-1)?.hookDetected).toBe(false);

    await rejected(game + '\nnew Image().src = "./missing.png";');
    expect(probe).toHaveBeenCalledTimes(firstBoots + 3);
    expect(observations.at(-1)?.missingAssets.join(" ")).toContain("missing.png");

    // A burst of edits should launch only one browser, on the final bytes.
    const fixed = game + '\ndocument.title = "Fixed";';
    for (let i = 0; i < 4; i++) await write(game + `\ndocument.title = "Edit ${i}";`);
    const last = await outcome(fixed);
    if (last.type !== "live_preview_updated") throw new Error("Fixed draft failed to boot");
    expect(last.milestoneIndex).toBe(2);
    expect(last.artifactDigestHex).not.toBe(first.artifactDigestHex);
    expect(await mount()).toBe(last.candidateId);
    await play();
    expect(probe).toHaveBeenCalledTimes(firstBoots + 4);
    expect(observations.at(-1)).toMatchObject({ artifactDigestHex: last.artifactDigestHex, rendered: true });
    expect(compiles).toHaveBeenCalledTimes(6);

    // A source-only change compiles to the same artifact. Wait for disposal
    // of that specific probe directory before asserting negative counts.
    await write(fixed + "\n// no emitted code");
    await vi.waitFor(() => expect(compiles).toHaveBeenCalledTimes(7), { timeout: 10_000 });
    const duplicate = await compiles.mock.results[6]!.value;
    expect(duplicate.artifact.artifactDigestHex).toBe(last.artifactDigestHex);
    await vi.waitFor(() => expect(existsSync(path.dirname(duplicate.artifact.outDir))).toBe(false),
      { timeout: 10_000 });
    expect(probe).toHaveBeenCalledTimes(firstBoots + 4);
    expect(replay).toHaveBeenCalledTimes(three ? 1 : 0);
    expect(updates()).toEqual([first, last]);
    expect([...ring.keys()]).toEqual([first.candidateId, last.candidateId]);
    expect(events.filter(event => event.type === "candidate_preview_ready").map(event => event.candidateId))
      .toEqual(three ? [first.candidateId] : []);
    for (const candidate of ring.values()) expect(candidate.verified).toBeFalsy();
    for (const [params] of probe.mock.calls) {
      expect(params.profile.viewports.map(view => view.id)).toEqual(["desktop"]);
      expect(params.experienceReviewRequest).toBeUndefined();
      expect(existsSync(params.evidenceOutputDir)).toBe(false);
    }
  } finally {
    await host.cancelActiveTurn();
    release();
    await turn;
    await host.closeProject();
    await browser?.close();
    await rm(targetDir, { recursive: true, force: true });
    for (const [, work] of compiles.mock.calls) expect(existsSync(path.dirname(work))).toBe(false);
  }
}, 120_000);
