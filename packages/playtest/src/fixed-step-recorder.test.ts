import { expect, it, vi } from "vitest";
import {
  evaluateSameTickDifferential,
  inPageInstallRecorder,
  parseDrainedTrajectory,
} from "./core-assertions.js";

// Use the same built browser SDK as the engine adapters.
const sdkPath = new URL("../../game-sdk/dist/fixed-step-presentation.js", import.meta.url).href;
const { createFixedStepPresentation } = await import(sdkPath);

it("observes real simulation substeps across offset 50ms paints without inferring a response", () => {
  const snapshot = (tick: number, x: number) => ({
    schemaVersion: 1 as const, seed: 42, sceneId: "track", phase: "playing" as const, tick, objects: [], recentEvents: [],
    metrics: { playerX: x, playerY: tick, hull: 1, maxHull: 1, score: 0, ringsPassed: 0, boostCharge: 0, upgradeCount: 0 },
  });
  function record(offset: number, responds: boolean, drift = 0, idleRetry = false) {
    let tick = 0, paint!: () => void;
    const host = {
      requestAnimationFrame: (callback: () => void) => { paint = callback; },
      __PRESSMAKE__: { getSnapshot: () => snapshot(tick, (responds && tick > 7 ? 25 : 0) + (tick >= 4 ? drift : 0)) },
      __pmSamples: [], __pmRecorderErrors: [],
    };
    const poses = createFixedStepPresentation(0, Number, (a: number) => a);
    new Function("window", inPageInstallRecorder(idleRetry ? "generic-interactive" : "action", true, idleRetry))(host);
    vi.stubGlobal("__pmSampleFixedStep", Reflect.get(host, "__pmSampleFixedStep"));
    try {
      paint();
      while (tick < 133) {
        poses.capture(++tick);
        if (tick % 3 === offset) paint();
      }
      return parseDrainedTrajectory(host.__pmSamples, host.__pmRecorderErrors);
    } finally { vi.unstubAllGlobals(); }
  }
  const idle = record(0, false);
  expect(record(1, false, 0, true).points.map(p => p.tick)).toEqual(idle.points.map(p => p.tick));
  const compare = (responds: boolean, drift?: number) => evaluateSameTickDifferential(
    idle, record(1, responds, drift), snapshot(0, 0), snapshot(0, 0), { tick: 7, recentEvents: [] });
  expect(compare(true)).toMatchObject({ ok: true, detail: expect.stringContaining("matchedDistinct=126") });
  expect(compare(false)).toMatchObject({ ok: false, reason: expect.stringMatching(/zero divergence/) });
  expect(compare(true, 20)).toMatchObject({ ok: false, reason: expect.stringMatching(/diverged at matched pre-input tick/) });
});
