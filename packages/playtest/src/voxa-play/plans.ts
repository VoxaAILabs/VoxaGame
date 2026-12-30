import pins from "./flagship-digests.json" with { type: "json" };
import type { ProbeInput, ProbeTarget } from "./policy.js";

// Only sealed bytes can select a reviewed plan. Refresh via pnpm templates:sync --digests.
export const flagshipDigests = Object.freeze(pins.current);

const reviewed = new Map([
  ...Object.entries(pins.historical),
  ...Object.entries(flagshipDigests).map(([id, digest]) => [digest, id] as const),
]);
export type Contact = {
  control?: string | undefined;
  from?: ProbeTarget | undefined;
  to?: ProbeTarget | undefined;
  offset?: ProbeTarget;
  projection?: "micrometer";
};
export type Stroke = { keys?: string[]; primary?: Contact; second?: Contact; ms: number };
export type ProbePlan = { setup?: Stroke[]; countdown: number; strokes: Stroke[] };

const point = (x: number, y: number) => ({ x, y });
const touch = (control: string, second?: string, ms = 0): Stroke => ({
  primary: { control },
  ...(second ? { second: { control: second } } : {}),
  ms,
});
const keys = (ms: number, ...keys: string[]): Stroke => ({ keys, ms });
const sequence = (...strokes: Stroke[]): ProbePlan => ({ countdown: 0, strokes });

export function probePlan(input: ProbeInput): ProbePlan {
  const mobile = input.deviceProfile !== "desktop_pointer";
  const a = input.action;
  if (a)
    return sequence({
      primary: { control: a.control, from: point(a.x, a.y), to: a.dragTo },
      ...(a.key ? { keys: [a.key] } : {}),
      ...(a.second ? { second: { control: a.second.control, from: point(a.second.x, a.second.y), to: a.secondTo } } : {}),
      ms: a.holdMs ?? (a.key || a.dragTo || (a.second && a.secondTo) ? 160 : 0),
    });
  const template = input.policyVersion === "v1" ? reviewed.get(input.artifactDigest) : undefined;
  switch (template) {
    case "pixel-dash":
      return mobile ? sequence(touch("right", "jump", 384)) : sequence(keys(384, "ArrowRight", "Space"));
    case "gate-rush":
      return sequence({
        primary: { control: "surface", from: point(0.45, 0.55), to: point(0.61, 0.55) },
        ...(!mobile ? { keys: ["ArrowRight"] } : {}),
        ms: 384,
      });
    case "reedlight-post":
      return sequence(mobile ? touch("forward", "right", 480) : keys(480, "KeyW", "KeyD"));
    case "basalt-cove":
      return sequence(mobile ? touch("drive", undefined, 704) : keys(704, "KeyW"));
    case "brasswind-skyport":
      // Switch vehicles in both arms so the delta must come from flight.
      return {
        setup: [touch("skiff")],
        countdown: 256,
        strokes: [
          mobile
            ? {
                primary: { control: "stick", offset: point(9, -32) },
                second: { control: "climb" },
                ms: 640,
              }
            : keys(640, "KeyW", "Space"),
        ],
      };
    case "atelier-chronometer":
      return sequence(
        { primary: { control: "wind", offset: point(27, 0) }, ms: 240 },
        { primary: { control: "surface", projection: "micrometer" }, ms: 0 },
        ...(mobile
          ? [
              {
                primary: { control: "surface", from: point(0.4, 0.48), to: point(0.25, 0.46) },
                second: { control: "surface", from: point(0.6, 0.48), to: point(0.75, 0.5) },
                ms: 224,
              },
            ]
          : []),
      );
    case "toy-warehouse-night-race":
      return {
        countdown: 2656,
        strokes: mobile
          ? [touch("gas", undefined, 1024), touch("right", "drift", 704)]
          : [keys(1024, "ArrowUp"), keys(704, "ArrowUp", "ArrowRight", "ShiftLeft")],
      };
    case "breakwater-ops":
      return sequence(
        mobile
          ? {
              primary: { control: "stick", offset: point(4, -36) },
              second: { control: "shoot", offset: point(16, -6) },
              ms: 480,
            }
          : { primary: { control: "surface", offset: point(52, -16) }, keys: ["KeyW"], ms: 480 },
      );
    case "runespire-vale":
      return sequence(
        mobile
          ? {
              primary: { control: "stick", offset: point(28, -24) },
              second: { control: "attack" },
              ms: 480,
            }
          : { primary: { control: "surface", offset: point(40, -24) }, keys: ["KeyW", "KeyD"], ms: 480 },
      );
    case "open-world-racing":
      return sequence(
        ...(mobile
          ? [
              { primary: { control: "gas", offset: point(24, 0) }, ms: 640 },
              { primary: { control: "gas", offset: point(32, 0) }, second: { control: "drift" }, ms: 480 },
            ]
          : [keys(640, "KeyW", "KeyD")]),
      );
  }
  // Unreviewed builds get only generic capability paths. A control layout
  // requiring multiple contacts needs a reviewed plan or trusted coordinates.
  const groups = input.declarations.inputCapabilities;
  if (!mobile && groups.some((g) => g.devices.includes("keyboard") && g.devices.includes("pointer"))) {
    return sequence(keys(240, "Space"));
  }
  if (mobile && groups.some((g) => g.touchPoints === 1 && g.gestures.includes("drag"))) {
    return sequence({ primary: { from: point(0.4, 0.55), to: point(0.7, 0.55) }, ms: 240 });
  }
  return sequence({ primary: {}, ms: mobile && groups.some((g) => g.gestures.includes("hold")) ? 256 : 0 });
}
