import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DesignConstraintsSchema, GameConfigSchema } from "@pressmake/protocol";
import design from "../templates/basalt-cove/design-constraints.json";
import config from "../templates/basalt-cove/src/config.json";
import declarations from "../templates/basalt-cove/src/voxa-play.json";
import provenance from "../templates/basalt-cove/assets/PROVENANCE.json";
import { Drive } from "../templates/basalt-cove/src/physics.js";
import { Three3DEngineAdapter } from "./adapter.js";

describe("Basalt Cove", () => {
  it("keeps the original visual review and exercises the throttle on keyboard and touch", () => {
    const adapter = new Three3DEngineAdapter();
    const project = {
      projectId: "cove", name: "Basalt Cove", engineId: "three-3d", skeletonId: "basalt-cove",
      servingProfile: "standard-static", createdAt: "2026-01-01T00:00:00Z",
    } as const;
    expect(adapter.playtestProfile(project)).toMatchObject({
      defaultSceneId: "main", gameplayMode: "generic-interactive", requiresWebGL: true,
      visualGateMode: "visual-review-v2", allowSmokePromotion: false, requiresPressMakeHook: true,
    });
    expect(adapter.playtestProfile({ ...project, skeletonId: "reedlight-post" }).visualGateMode).toBeUndefined();
    const parsed = DesignConstraintsSchema.parse(design);
    expect(parsed.creatorRequest).toBeUndefined();
    expect(parsed.experienceProbe).toMatchObject({
      metric: { name: "driving", equals: true },
      desktop: [{ type: "key", code: "KeyW", holdMs: 700 }],
      mobile: [{ type: "tap", at: { target: "drive" }, holdMs: 700 }],
    });
    expect(declarations.inputCapabilities).toEqual(expect.arrayContaining([
      { devices: ["touch"], touchPoints: 1, gestures: ["tap", "hold"] },
      { devices: ["touch"], touchPoints: 2, gestures: ["tap", "hold", "drag"] },
    ]));
  });

  it("changes steering on the next physics step while preserving stock steering at 1x", () => {
    const parsed = GameConfigSchema.parse(config);
    expect(parsed.values.steeringResponse).toBe(1);
    expect(parsed.specs.find(s => s.key === "steeringResponse")).toMatchObject({
      category: "feel", type: "number", min: 0.5, max: 2, step: 0.1,
      liveFeel: { axis: "response", higher: "more" },
    });
    const truck = new Drive(() => 3, [], { samples: [], contacts: [] });
    truck.step(0, 1, false, config.values.steeringResponse);
    const first = truck.steering;
    expect(first).toBeCloseTo(1.41 / 120, 5);
    truck.step(0, 1, false, 1.8);
    expect(truck.steering - first).toBeCloseTo(1.8 * first, 5);
  });

  it("accounts for the shipped files separately from licensed inputs", async () => {
    const base = new URL("../templates/basalt-cove/", import.meta.url);
    const paths = (await readdir(new URL("assets/", base)))
      .filter(name => name !== "PROVENANCE.json").map(name => "assets/" + name).sort();
    expect(paths).toEqual(provenance.files.map(file => file.path).sort());
    expect(paths.every(file => /\.(?:jpg|glb|exr|bin|u8z)$/.test(file))).toBe(true);
    for (const file of provenance.files) {
      const bytes = await readFile(new URL(file.path, base));
      expect(bytes.length, file.path).toBe(file.bytes);
      expect(createHash("sha256").update(bytes).digest("hex"), file.path).toBe(file.sha256);
    }
    expect(provenance.Westfjords.notice).toContain("produced using Copernicus WorldDEM-30");
    expect(provenance.Westfjords.disclaimer).toContain("do not incur any liability");
    expect(provenance.Westfjords.redistribution).toContain("Article 6");
    expect(provenance.sources.every(s => s.asset === "Westfjords" || s.license === "CC0-1.0")).toBe(true);
  });
});
