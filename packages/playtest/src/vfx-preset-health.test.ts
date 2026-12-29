import { sanitizeVfxRecipe, VFX_RECIPE_PRESET_IDS, type VfxPresetId } from "@pressmake/protocol";
import { describe, expect, it } from "vitest";
import { decodeStandardPngRgba } from "./png.js";
import { measureVfxForTest, renderVfxRecipePreview } from "./vfx-preview.js";

const directFractions = [0.08, 0.16, 0.22, 0.32, 0.44, 0.5, 0.64, 0.78, 0.9];
const recipeFractions = [0.22, 0.5, 0.78];

// 9933d938, headless WebGL2 at 320x320. Compare each playback clock and
// background independently. Only frames with >=120 visible pixels contribute.
type Area = [peak: number, total: number];
const baseline: Record<VfxPresetId, [
  directSec: number, recipeSec: number, dayDirect: Area, dayRecipe: Area, nightDirect: Area, nightRecipe: Area,
]> = {
  "arcane-comet":    [2.4, 2.4, [9409, 28123], [4872, 8321], [9550, 28501], [4900, 8399]],
  "crescent-slash":  [1.5, 1.5, [7661, 23255], [6221, 7592], [8081, 23902], [6351, 7703]],
  "flame-pillar":    [3, 4.8, [41634, 344263], [39284, 89355], [41381, 335783], [38743, 86173]],
  "thunder-strike":  [1.9, 1.9, [36972, 110854], [36972, 50340], [36905, 110244], [36905, 50191]],
  "mending-aura":    [3.2, 5.4, [31618, 201734], [25878, 46496], [30593, 196476], [25362, 45325]],
  "toon-blast":      [2.2, 2.3, [43533, 233493], [42834, 74211], [43510, 218117], [42557, 66066]],
  "rift-portal":     [4, 5.7, [42383, 342337], [41546, 84648], [42360, 341963], [41508, 84634]],
  "spiral-ward":     [4, 6.2, [19287, 160488], [19122, 38773], [19340, 161198], [19209, 39093]],
  "frost-nova":      [2.4, 2.7, [31375, 186548], [28882, 51397], [31587, 184807], [28974, 50102]],
  "nova-beam":       [3, 3.25, [19767, 73313], [20029, 22540], [19714, 73143], [19976, 22519]],
  "meteor-strike":   [3.2, 3.2, [57948, 180987], [57948, 65008], [57548, 172761], [57548, 62542]],
  "petal-storm":     [4, 7.4, [15563, 113393], [13340, 30460], [15659, 114519], [13442, 30801]],
  "holy-smite":      [2.8, 3.35, [59911, 277225], [63983, 125508], [59892, 277247], [63979, 125535]],
  "hex-barrier":     [3.4, 5, [29825, 231780], [30819, 58739], [32026, 241189], [32730, 61810]],
  "toxic-cloud":     [3.6, 6.2, [27924, 216991], [24817, 64952], [27156, 212392], [24345, 63349]],
  "triple-slash":    [1.9, 1.9, [23968, 99900], [21227, 33595], [23691, 97961], [20697, 32849]],
  "level-up":        [2.8, 2.83, [39401, 186637], [38164, 69246], [39553, 186186], [38247, 69116]],
  "black-hole":      [4, 5.6, [36066, 255884], [36231, 63538], [35815, 254610], [35811, 63112]],
  "dash-trail":      [1.7, 1.7, [13653, 28026], [13653, 13653], [13477, 27547], [13477, 13477]],
  "tidal-geyser":    [3.2, 4, [34269, 257449], [39699, 83607], [34418, 258044], [39840, 83914]],
  "manga-impact":    [1.9, 1.9, [33147, 127389], [33147, 48400], [33450, 127340], [33450, 48557]],
  "speed-rush":      [2, 2.11, [6144, 17382], [1467, 1467], [6171, 17419], [1472, 1472]],
  "menace-aura":     [3.6, 6.2, [23104, 176006], [21415, 43642], [23424, 176398], [21291, 43426]],
  "ink-slash":       [1.7, 1.7, [7623, 33917], [6650, 12909], [7625, 33923], [6650, 12911]],
  "fury-mark":       [2.8, 3.5, [1920, 10322], [1436, 3302], [1965, 10776], [1453, 3350]],
  "heart-flutter":   [3.2, 5.5, [10113, 76964], [9802, 25623], [10230, 78913], [9958, 26266]],
};

function recipe(input: unknown, surfaceMode: "daylight" | "dark") {
  const result = sanitizeVfxRecipe(input, { surfaceMode });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.recipe;
}

describe("Built-in VFX preset health", () => {
  it.each(["daylight", "dark"] as const)("renders the registry and inherited recipes in %s", async (mode) => {
    expect(VFX_RECIPE_PRESET_IDS).toHaveLength(26);
    const cases = VFX_RECIPE_PRESET_IDS.flatMap((id) => [
      { id, target: id, sampleFractions: directFractions },
      {
        id,
        target: recipe({ schemaVersion: 1, id: "probe-" + id, name: id, basePreset: id }, mode),
        sampleFractions: recipeFractions,
      },
    ]);
    const results = await measureVfxForTest(mode, cases);
    expect(results).toHaveLength(cases.length);
    for (const [i, result] of results.entries()) {
      const { id, target, sampleFractions } = cases[i]!;
      const direct = typeof target === "string";
      const [directSec, recipeSec, dayDirect, dayRecipe, nightDirect, nightRecipe] = baseline[id];
      const [peak, total] = mode === "daylight"
        ? (direct ? dayDirect : dayRecipe)
        : (direct ? nightDirect : nightRecipe);
      const duration = direct ? directSec : recipeSec;
      const { perFrameMetrics: frames, worstEffectiveFrame: worst } = result;
      const label = `${mode} ${id} ${direct ? "direct" : "recipe"} ${result.rendererInfo} worst ${JSON.stringify(worst)}`;
      expect(result, label).toMatchObject({
        duration, isWebGL2: true, consoleErrors: [], glErrors: [], disposedResources: 0, hasVisibleVfx: true, ok: true,
      });
      expect(frames.map((f) => f.fraction), label).toEqual(sampleFractions);
      expect(frames.map((f) => f.simTime), label).toEqual(
        sampleFractions.map((fraction) => Math.round(duration * fraction * 1000) / 1000),
      );
      const effective = frames.filter((f) => f.nonBgPixels >= 120);
      expect(effective.length, label).toBeGreaterThan(0);
      const byWhite = effective.toSorted((a, b) =>
        b.clippedWhitePixels / b.nonBgPixels - a.clippedWhitePixels / a.nonBgPixels);
      expect(worst, label).toEqual(byWhite[0]);
      for (const frame of effective) {
        expect(frame.clippedWhitePixels, label).toBeLessThan(frame.nonBgPixels * 0.25);
      }
      expect(result.nonBgPixels, label).toBeGreaterThanOrEqual(peak * 0.9);
      expect(effective.reduce((sum, frame) => sum + frame.nonBgPixels, 0), label).toBeGreaterThanOrEqual(total * 0.9);

      const ink = ["ink-slash", "menace-aura", "fury-mark"].includes(id);
      if (ink || id === "manga-impact" || id === "speed-rush") {
        expect(frames.every((f) => f.warm === 0), label).toBe(true);
        if (ink && mode === "daylight") {
          // Indigo shadow layers should stay matte, including the small flecks.
          expect(effective.some((f) => f.chromatic > 0), label).toBe(true);
          const limit = id === "menace-aura" ? 0.007 : 0.001;
          for (const frame of frames) {
            expect(frame.clippedWhitePixels, label).toBeLessThanOrEqual(frame.nonBgPixels * limit);
          }
        } else {
          expect(frames.every((f) => f.chromatic === 0), label).toBe(true);
          if (direct) expect(worst!.clippedWhiteRatio, label).toBeGreaterThan(0.02);
        }
      }
      // A flat grey cap also passes the upper limit. Require a real white
      // highlight beside a strongly chromatic body in the same frame.
      if (direct && ["nova-beam", "arcane-comet", "spiral-ward", "frost-nova", "tidal-geyser"].includes(id)) {
        expect(effective.some((f) => f.clippedWhiteRatio > 0.02 && f.chromatic > 0.65 * f.nonBgPixels), label).toBe(true);
      }
    }
  }, 240_000);

  const disc = {
    type: "mesh", prim: "disc", facing: "camera", pos: [0, 1, 0], noise: "none", fill: 1, cut: 0,
    core: 0, fadeV0: 0, fadeV1: 0, sizeCurve: "flat", visCurve: "flat", grad: ["#ffffff", "#ffffff"],
    intensity: 4, additive: 1, dur: 1, size: [1.5, 1, 1.5],
  };
  const control = (layers: unknown[]) => ({ schemaVersion: 1, id: "control", name: "Control", layers });

  it("renders a flat, bright ink droplet without a specular dot or radial shading", async () => {
    const preview = await renderVfxRecipePreview(control([{
      type: "particles", sprite: "disc", daylightRole: "ink", emit: "burst", count: 1,
      pos: [0, 1.15, 0], speed: [0, 0], life: [1, 1], size: [1.5, 1.5], sizeCurve: "flat",
      grad: ["#ffffff", "#ffffff"], intensity: 2, additive: 1, soft: 0.005, rotRand: 0,
    }]), { surfaceMode: "dark", sampleFractions: [0.5], frameSize: 320, headless: true });
    expect(preview.ok).toBe(true);
    expect(preview.perFrameMetrics[0]!.clippedWhitePixels).toBe(0);
    const { width, height, channels, pixels } = decodeStandardPngRgba(preview.pngBuffer);
    // The centered patch lies inside the droplet and spans the old offset glint.
    const tones = new Set<number>();
    for (let y = height / 2 - 28; y < height / 2 + 28; y++) {
      for (let x = width / 2 - 28; x < width / 2 + 28; x++) {
        tones.add(pixels[(y * width + x) * channels]!);
      }
    }
    expect(Math.min(...tones)).toBeGreaterThan(220);
    expect(Math.max(...tones) - Math.min(...tones)).toBeLessThanOrEqual(1);
  }, 45_000);

  it("detects uncompressed white, invisible geometry and an isolated flash hidden by the mean", async () => {
    const white = recipe(control([disc]), "dark");
    const empty = recipe(control([{ ...disc, alpha: 0 }]), "dark");
    const flash = recipe(control([
      { ...disc, dur: 0.35, size: [0.6, 1, 0.6] },
      { ...disc, start: 0.35, dur: 0.65, grad: ["#1280ff", "#1280ff"], additive: 0 },
    ]), "dark");
    const results = await measureVfxForTest("dark", [
      { target: white, sampleFractions: recipeFractions, toneCompress: false },
      { target: white, sampleFractions: recipeFractions },
      { target: empty, sampleFractions: recipeFractions },
      { target: flash, sampleFractions: recipeFractions, toneCompress: false },
    ]);
    for (const result of results) {
      expect(result).toMatchObject({ isWebGL2: true, glErrors: [], consoleErrors: [], disposedResources: 0 });
    }
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.clippedWhiteRatio).toBeGreaterThan(0.9);
    expect(results[1]!.ok).toBe(true);
    expect(results[2]).toMatchObject({ ok: false, nonBgPixels: 0, worstEffectiveFrame: null });
    const single = results[3]!;
    expect(single.ok).toBe(false);
    expect(single.clippedWhiteRatio).toBeLessThan(0.25);
    expect(single.worstEffectiveFrame).toMatchObject({ fraction: 0.22, simTime: 0.22 });
    expect(single.worstEffectiveFrame!.clippedWhiteRatio).toBeGreaterThan(0.9);
    expect(single.perFrameMetrics.slice(1).map((f) => f.clippedWhitePixels)).toEqual([0, 0]);
  }, 45_000);

  it("still returns a PNG and worst-frame diagnostics for intentionally white user art", async () => {
    const preview = await renderVfxRecipePreview(control([{ ...disc, additive: 0 }]), {
      surfaceMode: "dark", headless: true,
    });
    expect(preview.ok).toBe(false);
    expect(preview.pngBuffer.length).toBeGreaterThan(1000);
    expect(preview.worstEffectiveFrame!.clippedWhiteRatio).toBeGreaterThan(0.9);
  }, 45_000);
});
