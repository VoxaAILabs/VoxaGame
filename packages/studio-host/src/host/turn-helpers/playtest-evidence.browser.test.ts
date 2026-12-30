import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { replayPixel } from "@pressmake/protocol";
import { StudioHost } from "../../host.js";
import type { StudioHostOpsContext } from "../types.js";

// Keep the scaffold's real keyboard and pointer bindings. Own the four stages
// here so a slow screenshot still shows the earned ring after the jump lands.
const fourJumps = `
import * as THREE from "three";
import { createStudioIblEnvironment, mountOriginalThreeGame, type StudioIblHandle } from "@pressmake/three-runtime";
import { bindRoundInput } from "./round-input.js";
import config from "./config.json";

async function boot(root: HTMLElement) {
  const token = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x2861df }));
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 64), new THREE.MeshStandardMaterial({ color: 0x174594 }));
  ring.rotation.x = -Math.PI / 2;
  let lighting: StudioIblHandle | undefined;
  let controls: ReturnType<typeof bindRoundInput> | undefined;
  let score = 0, jump = 0;
  const game = await mountOriginalThreeGame({
    container: root, title: document.title, config,
    requestedBackend: "webgl2", selfManagedWorld: true, starterAudio: true,
    // Limit catch-up after slow software-rendered frames, including the
    // first frames after a real dialog restart.
    simulationHz: 60, maxSubSteps: 2,
    shellOptions: { cameraPosition: [0, 5, 6], cameraLookAt: [0, 0.5, 0] },
    onInit(ctx) {
      ctx.scene.background = new THREE.Color(0xc5d8e8);
      lighting = createStudioIblEnvironment(ctx.renderer, ctx.scene, { softbox: { resolution: 256 }, intensity: 0.5 });
      ctx.scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2), token, ring);
      ctx.setFocalObject(token);
    },
    onReset(ctx) {
      controls?.clear();
      score = jump = 0;
      token.position.set(0, 0.5, 0);
      ring.scale.setScalar(1);
      ctx.setStatusText("Score 0");
    },
    onFixedStep(_ctx, dt) {
      jump = Math.max(0, jump - dt * 3);
      token.position.y = 0.5 + 4 * jump * (1 - jump);
    },
    getState: () => ({ metrics: { score, jump } }),
  });
  root.setAttribute("data-backend", game.activeBackend);
  controls = bindRoundInput(root, {
    enabled: () => true, playing: () => game.phase === "playing",
    start: () => game.start(), restart: () => game.restart(),
    move() {}, syncMute() {},
    confirm() {
      jump = 1;
      score++;
      ring.scale.setScalar(1 + 0.35 * score);
      game.context.setStatusText("Score " + score);
      game.context.pushEvent("score");
      if (score === 4) game.context.setPhase("cleared", { title: "Complete" });
    },
  });
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    controls?.dispose();
    lighting?.dispose();
    for (const mesh of [token, ring]) { mesh.geometry.dispose(); mesh.material.dispose(); }
    game.dispose();
  });
}
void boot(document.getElementById("three-root")!);
`;

// Three full terminal replays and their idle controls run sequentially on Windows SwiftShader.
const timeoutMs = process.platform === "win32" ? 300_000 : 180_000;

it("verifies an opted-in four-stage game through the real tool, build, host and Chromium on all three profiles", async () => {
  const { executeUnifiedHostTool } = await import(new URL("../../../../agent/src/host-tools.ts", import.meta.url).href);
  const workspaceDir = await mkdtemp(join(tmpdir(), "pm-round-proof-"));
  const runner = new PlaywrightPlaytestRunner({ headless: true });
  const playtest = vi.spyOn(runner, "run");
  const host = new StudioHost({ playtest: runner });
  try {
    await host.createProject({ targetDir: workspaceDir, name: "Four jumps", engineId: "three-3d",
      skeletonId: "blank", autoBootstrapV1: false });
    const session = (host as unknown as { opsCtx: StudioHostOpsContext }).opsCtx.requireProject();
    const policy = session.ledger.getProjectPolicy(session.project.projectId)!;
    const viewports = [...policy.profile.viewports.filter(v => v.id !== "mobile-landscape"),
      { id: "mobile-landscape" as const, width: 844, height: 390, hasTouch: true, isMobile: true }];
    vi.spyOn(session.ledger, "getProjectPolicy").mockReturnValue({ ...policy, profile: { ...policy.profile, viewports } });
    await writeFile(join(workspaceDir, "src/main.ts"), fourJumps);
    const tap = { type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 80 };
    const key = { type: "key", code: "Space", holdMs: 80 };
    const route = (step: typeof tap | typeof key) => [...[1, 2, 3].flatMap(value => [
      step, { type: "wait", checkpoint: "Jump " + value,
        until: { condition: { operator: "eq", metric: "score", value }, timeoutMs: 5000 } },
    ]), step];
    const experienceProbe = { action: "Jump", expected: "The ring expands", metric: { name: "score", equals: 1 },
      desktop: [key], mobile: [tap], "mobile-landscape": [tap] };
    const result = await executeUnifiedHostTool({
      workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute", toolSurface: "unified",
      baseSourceRev: "d".repeat(64), baseRevision: 1, callbacks: {
        playtestCandidate: () => host.playtestCandidateWorkspace({ candidateWorkspaceDir: workspaceDir, seed: 73 }),
      },
    }, "pressmake_verify", {
      action: "playtest_candidate", gameplayCheck: JSON.stringify({ gameplayRule: { kind: "open" }, experienceProbe }),
      roundCheck: JSON.stringify({ path: "primary", moment: { id: "jump", action: "Jump", expected: "The ring expands" },
        terminal: { outcome: "win", action: "Jump four times", expected: "The result appears",
          metric: { name: "score", equals: 4 }, fullPath: { desktop: route(key), mobile: route(tap), "mobile-landscape": route(tap) } } }),
    });
    expect(result.ok, result.text).toBe(true);
    expect(result.details.roundCheck, result.text).toMatchObject({ selectedPath: "passed", projectGate: "passed",
      terminal: { status: "verified", scope: "start_to_win" } });
    const proof = result.details.reviewContext.terminalEvidence;
    expect(result.details.candidateSourceDigest).toBe(await session.store.computeSourceDigest(workspaceDir));
    expect(playtest).toHaveBeenCalledOnce();
    const { artifact } = playtest.mock.calls[0]![0];
    expect(proof.sourceRev).toBe(artifact.builtFromSourceRev);
    expect(proof.artifactDigestHex).toBe(artifact.artifactDigestHex);
    expect(proof.seed).toBe(73);
    expect(proof.runs).toHaveLength(3);
    expect(proof.runs).toEqual(expect.arrayContaining(["desktop", "mobile", "mobile-landscape"].map(
      viewportId => expect.objectContaining({ viewportId, restartedCleanly: true }))));
    for (const run of proof.runs) {
      expect(run.postRestartReplay.inputs).toHaveLength(4);
      const view = viewports.find(v => v.id === run.viewportId)!;
      const center = replayPixel(tap.at, view);
      const expected = run.viewportId === "desktop" ? { action: "key_down", key: key.code }
        : { action: "pointer_tap", xRatio: center.x / view.width, yRatio: center.y / view.height };
      for (const input of run.postRestartReplay.inputs) expect(input).toMatchObject(expected);
      expect(run.postRestartTickAfterReset).toBeLessThanOrEqual(12);
      expect(run.postRestartAdvancedTick).toBeGreaterThan(run.postRestartTickAfterReset);
      expect(run.idleComparedTicks).toBeGreaterThanOrEqual(Math.max(run.transitionTick, run.postRestartReplay.endTick));
      console.info("Verified terminal", run.viewportId, run.transitionTick, run.postRestartTickAfterReset,
        run.postRestartReplay.endTick, run.idleComparedTicks);
    }
  } finally {
    await host.closeProject();
    await rm(workspaceDir, { recursive: true, force: true });
  }
}, timeoutMs);
