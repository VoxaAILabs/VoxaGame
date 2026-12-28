import { describe, expect, it } from "vitest";
import { boundGameplayContrast, DesignConstraintsSchema, GameConfigSchema } from "@pressmake/protocol";
import design from "../templates/citrus-circuit/design-constraints.json";
import config from "../templates/citrus-circuit/src/config.json";
import { Race, gate, length, type Inputs } from "../templates/citrus-circuit/src/race.js";
import { finishes } from "../templates/citrus-circuit/src/sculpt.js";
import { Three3DEngineAdapter } from "./adapter.js";

const neutral: Inputs = { left: false, right: false, brake: false, drift: false };

describe("Citrus Circuit", () => {
  it("uses the generic 3D profile and binds the drift contrast without a previous project", () => {
    const profile = new Three3DEngineAdapter().playtestProfile({
      projectId: "kart", name: "Citrus Circuit", engineId: "three-3d", skeletonId: "citrus-circuit",
      servingProfile: "standard-static", createdAt: "2026-01-01T00:00:00Z",
    });
    expect(profile).toMatchObject({ defaultSceneId: "main", gameplayMode: "generic-interactive", requiresWebGL: true });
    const constraints = DesignConstraintsSchema.parse(design);
    expect(constraints.gameplayRuleRevision).toBeUndefined();
    expect(constraints.experienceProbe?.metric).toEqual({ name: "strongBoosts", equals: 1 });
    expect(boundGameplayContrast(constraints)).toMatchObject({
      metric: { name: "boosts", equals: 1 },
      finalState: { name: "strongBoosts", equals: 0 },
    });
  });

  it("maps all four numeric swatches to the kart's actual base paint", () => {
    const parsed = GameConfigSchema.parse(config);
    const paint = parsed.specs.find(spec => spec.key === "kartPaint");
    expect(parsed.values.kartPaint).toBe(0);
    expect(paint).toMatchObject({ type: "number", min: 0, max: 3, step: 1, defaultValue: 0 });
    if (paint?.type !== "number") throw new Error("Missing paint tuning");
    expect(paint.choices?.map(c => c.label)).toEqual(["橘黄", "海蓝", "莓红", "香芋紫"]);
    expect(paint.choices?.map(c => c.value)).toEqual([0, 1, 2, 3]);
    for (const choice of paint.choices!) {
      expect(choice.labelEn).toBeTruthy();
      const hex = finishes[choice.value]![0]!.map(channel =>
        Math.round(channel ** (1 / 2.2) * 255).toString(16).padStart(2, "0")).join("");
      expect(choice.color?.toLowerCase()).toBe("#" + hex);
    }
  });

  it("reserves the strong boost for steering through the first corner and releasing on exit", () => {
    const carve = new Race(), assisted = new Race();
    for (let tick = 0; tick < 82; tick++) {
      carve.step(1 / 60, { ...neutral, right: true, drift: true });
      assisted.step(1 / 60, { ...neutral, drift: true });
    }
    expect(carve.exitReady).toBe(true);
    expect(assisted.exitReady).toBe(false);
    carve.release();
    assisted.release();
    expect(carve).toMatchObject({ boosts: 1, strongBoosts: 1, strong: true });
    expect(assisted).toMatchObject({ boosts: 1, strongBoosts: 0, strong: false });
    expect(carve.player.v).toBeGreaterThan(assisted.player.v);
  });

  it("ranks four racers only after the player's second lap and resets to the grid", () => {
    const race = new Race();
    race.reset(42);
    for (let i = 0; i < 3600 && race.lap === 1; i++) race.step(1 / 60, neutral);
    expect(race.lap).toBe(2);
    expect(race.final).toBe(false);
    expect(race.player.s).toBeGreaterThanOrEqual(length + gate);
    for (let i = 0; i < 3600 && !race.final; i++) race.step(1 / 60, neutral);
    expect(race.final).toBe(true);
    expect(race.player.s).toBeCloseTo(2 * length + gate);
    expect(race.player.time).toBeGreaterThan(race.lapTime);
    expect(race.order).toHaveLength(4);
    expect(race.order[race.place - 1]).toBe(race.player);
    race.reset(42);
    expect(race).toMatchObject({ final: false, lap: 1, place: 4, clock: 0, player: { s: 0, time: 0 } });
  });
});
