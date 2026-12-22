import type { ProbeInput, ProbeTarget } from "./policy.js";

// Keys are sealed artifact digests, never project names, manifest
// instructions or script supplied by the game. Refresh from the adapter builds.
export const flagshipDigests = {
  "atelier-chronometer": "50b180e25c96624384ea4659167e8dcc4bafc64b1cd866253dc7c438cbe78552",
  "brasswind-skyport": "ee63f660f6c5617ee3018e78f1858ed183fa17e5d7d5567f8510936b4551f25f",
  "breakwater-ops": "0eb459828f96a33d8aaee0e1cc2f3f69361336d10a3c55a5c48cf61a56c78ef0",
  "gate-rush": "38e8569d71e28745aa1a62219c8643df74721ab5cf7e14a2a097424dd69707fb",
  "open-world-racing": "2066aaa0a3b0e83c367517bc5681cfe6628fc838221590c2e7352759abd41483",
  "pixel-dash": "ddc88de90551bc4e0615c1316dd2d0ddc77d9db9728522c61a8bc10e373341ce",
  "reedlight-post": "c17f70d4ecb85bc51087aa4cde46e74b8b92472f065a9d90a17b20948105ea5f",
  "runespire-vale": "2f326a664e7f7fc6e656e3de83522814fa7217d2904ff3fe7dcc7fcff5949f67",
} as const;

const reviewed = new Map([
  ...Object.entries(flagshipDigests).map(([id, digest]) => [digest, id] as const),
  // Legacy deployed variants with the same executable prefix and regrouped
  // vfx.lab notice. Rechecking an existing seal must still use its exact bytes.
  ["667c9031b9e09facdeaf1719e07c8b8f09f5d3fb4395819c9d2c3d50abbf6ee2", "breakwater-ops"],
  ["7ac3d39b4d71bf99dddaae3b6293a0185cacb65efa7855dd0c573b1e91d2c865", "breakwater-ops"],
  // Retired toy-warehouse-night-race seals retained for historical custody rechecks.
  ["4f92c4a97c60aab3261d77026f088406f2ac79316c34753af88e7652b12a8279", "toy-warehouse-night-race"],
  ["4b894a0f1fdc55ad34e98282699788bfccc37f5bf71e0a1dc1cc668d253f9f5b", "toy-warehouse-night-race"],
  // Previously reviewed wave-c2-v1 artifacts still need their exact plans on renewal.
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
