import type { ProbeInput, ProbeTarget } from "./policy.js";

// wave-c2-v1. Keys are sealed artifact digests, never project names, manifest
// instructions or script supplied by the game. Refresh from the adapter builds.
const reviewed = new Map([
  ["dfb7334887c7b9c7260e99c8bbeaad17f2eb85c53419743990ddb031e57a01ea", "atelier-chronometer"],
  ["78e60ba8adcb58f7087f13c96f00794650c4c77fe9088cd5ae0b76a09fb6bc99", "brasswind-skyport"],
  ["94f28d54cc99a91de488809866b13b794ca69261e0b617a51a1bbcf4fc07c8bf", "breakwater-ops"],
  ["6acbc6202fb31f2f75143801e08b3d4886353d271b3676c258fcfc639c872185", "gate-rush"],
  ["095085c5208feb9bcb987baae481d62411b48ab2a4b9f8d3523544540c051667", "pixel-dash"],
  ["9f0f8f2bbb197f698d4f9140d4d774aa26fe4ccb403ebee7cdb61850abbf924f", "reedlight-post"],
  ["a19f2206f9427f9c53e025b038208c5f311947bd2d38ec9732984359ed85e22f", "toy-warehouse-night-race"],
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
      primary: { from: a, to: a.dragTo },
      ...(a.key ? { keys: [a.key] } : {}),
      ...(a.second ? { second: { from: a.second, to: a.secondTo } } : {}),
      ms: a.holdMs ?? (a.key || a.dragTo ? 160 : 0),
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
