import type { ChamberDef } from "../types.ts";

const DEG = Math.PI / 180;

function polarFrom(x: number, y: number, dist: number, deg: number): { x: number; y: number } {
  return {
    x: Number((x + Math.cos(deg * DEG) * dist).toFixed(2)),
    y: Number((y + Math.sin(deg * DEG) * dist).toFixed(2)),
  };
}

// Chamber II exact coordinates
const c2Upper = polarFrom(-104, -32, 54, 44);
const c2Lower = polarFrom(-104, -32, 63, -44);

// Chamber V exact coordinates
const c5Upper = polarFrom(-72, -34, 54, 48);
const c5Lower = polarFrom(-72, -34, 63, -48);

// Chamber VI exact coordinates (also drives Zen Automaton mode!)
const c6Upper = polarFrom(-78, -34, 54, 52);
const c6Lower = polarFrom(-78, -34, 63, -52);

export const CHAMBERS: readonly ChamberDef[] = [
  // I — First Escapement (Instant 8-second "Aha!" bridge)
  {
    index: 0,
    roman: "I",
    id: "first-escapement",
    defaultTrayTeeth: 24,
    targetCombPins: [],
    initialCombPins: [1, 4, 6],
    nodes: [
      { id: "drive", kind: "drive", x: -82, y: -26, fixedTeeth: 18, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: -19, y: -26, targetTeeth: 24 },
      { id: "vault-1", kind: "vault", x: 44, y: -26, fixedTeeth: 18, requiredDir: 1, jewel: "ruby" },
    ],
  },

  // II — Twin Harmonic Ratio (18T upper + 24T lower dual-branch!)
  {
    index: 1,
    roman: "II",
    id: "twin-ratio",
    defaultTrayTeeth: 18,
    targetCombPins: [],
    initialCombPins: [0, 3, 5, 7],
    nodes: [
      { id: "drive", kind: "drive", x: -104, y: -32, fixedTeeth: 18, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: c2Upper.x, y: c2Upper.y, targetTeeth: 18 },
      { id: "vault-1", kind: "vault", x: Number((c2Upper.x + 54).toFixed(2)), y: c2Upper.y, fixedTeeth: 18, requiredDir: 1, jewel: "ruby" },
      { id: "socket-2", kind: "socket", x: c2Lower.x, y: c2Lower.y, targetTeeth: 24 },
      { id: "vault-2", kind: "vault", x: Number((c2Lower.x + 54).toFixed(2)), y: c2Lower.y, fixedTeeth: 12, requiredDir: 1, jewel: "amber" },
    ],
  },

  // III — Counter-Spin Clutch (Introduces clickable brass reverser lever!)
  {
    index: 2,
    roman: "III",
    id: "counter-clutch",
    defaultTrayTeeth: 18,
    targetCombPins: [],
    initialCombPins: [1, 3, 6],
    nodes: [
      { id: "drive", kind: "drive", x: -114, y: -36, fixedTeeth: 18, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: -60, y: -36, targetTeeth: 18 },
      { id: "clutch-1", kind: "clutch", x: -6, y: -36, fixedTeeth: 18, jewel: "sapphire" },
      { id: "socket-2", kind: "socket", x: 57, y: -36, targetTeeth: 24 },
      { id: "vault-1", kind: "vault", x: 111, y: -36, fixedTeeth: 12, requiredDir: -1, jewel: "sapphire" },
    ],
  },

  // IV — Harmonic Comb Lock (Gear bridging + clicking 3D musical comb chime pins!)
  {
    index: 3,
    roman: "IV",
    id: "harmonic-comb",
    defaultTrayTeeth: 12,
    targetCombPins: [1, 4, 6],
    initialCombPins: [1],
    nodes: [
      { id: "drive", kind: "drive", x: -98, y: -32, fixedTeeth: 24, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: -44, y: -32, targetTeeth: 12 },
      { id: "socket-2", kind: "socket", x: 10, y: -32, targetTeeth: 24 },
      { id: "vault-1", kind: "vault", x: 73, y: -32, fixedTeeth: 18, requiredDir: -1, jewel: "ruby" },
    ],
  },

  // V — Astronomic Split (Branching hub + Reverser Clutch + dual counter-spin vaults!)
  {
    index: 4,
    roman: "V",
    id: "astronomic-split",
    defaultTrayTeeth: 18,
    targetCombPins: [],
    initialCombPins: [0, 2, 4, 6],
    nodes: [
      { id: "drive", kind: "drive", x: -126, y: -34, fixedTeeth: 18, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: -72, y: -34, targetTeeth: 18 },
      { id: "clutch-1", kind: "clutch", x: c5Upper.x, y: c5Upper.y, fixedTeeth: 18, jewel: "sapphire" },
      { id: "socket-2", kind: "socket", x: Number((c5Upper.x + 45).toFixed(2)), y: c5Upper.y, targetTeeth: 12 },
      { id: "vault-1", kind: "vault", x: Number((c5Upper.x + 90).toFixed(2)), y: c5Upper.y, fixedTeeth: 18, requiredDir: -1, jewel: "sapphire" },
      { id: "socket-3", kind: "socket", x: c5Lower.x, y: c5Lower.y, targetTeeth: 24 },
      { id: "vault-2", kind: "vault", x: Number((c5Lower.x + 54).toFixed(2)), y: c5Lower.y, fixedTeeth: 12, requiredDir: -1, jewel: "ruby" },
    ],
  },

  // VI — Grand Complication Finale (4 sockets + 2 clutches + 3 vaults + 4 comb pins!)
  {
    index: 5,
    roman: "VI",
    id: "grand-complication",
    defaultTrayTeeth: 18,
    targetCombPins: [0, 2, 5, 7],
    initialCombPins: [0, 5],
    nodes: [
      { id: "drive", kind: "drive", x: -132, y: -34, fixedTeeth: 18, jewel: "ruby" },
      { id: "socket-1", kind: "socket", x: -78, y: -34, targetTeeth: 18 },
      { id: "clutch-1", kind: "clutch", x: c6Upper.x, y: c6Upper.y, fixedTeeth: 18, jewel: "sapphire" },
      { id: "socket-2", kind: "socket", x: Number((c6Upper.x + 45).toFixed(2)), y: c6Upper.y, targetTeeth: 12 },
      { id: "vault-1", kind: "vault", x: Number((c6Upper.x + 90).toFixed(2)), y: c6Upper.y, fixedTeeth: 18, requiredDir: -1, jewel: "sapphire" },
      { id: "socket-4", kind: "socket", x: Number((c6Upper.x + 144).toFixed(2)), y: c6Upper.y, targetTeeth: 18 },
      { id: "vault-3", kind: "vault", x: Number((c6Upper.x + 189).toFixed(2)), y: c6Upper.y, fixedTeeth: 12, requiredDir: -1, jewel: "amber" },
      { id: "socket-3", kind: "socket", x: c6Lower.x, y: c6Lower.y, targetTeeth: 24 },
      { id: "clutch-2", kind: "clutch", x: Number((c6Lower.x + 63).toFixed(2)), y: c6Lower.y, fixedTeeth: 18, jewel: "sapphire" },
      { id: "vault-2", kind: "vault", x: Number((c6Lower.x + 117).toFixed(2)), y: c6Lower.y, fixedTeeth: 18, requiredDir: -1, jewel: "ruby" },
    ],
  },
];

/** Endless Zen Musical Automaton configuration — all trains running & fully reconfigurable! */
export const ZEN_CHAMBER: ChamberDef = {
  index: 6,
  roman: "∞",
  id: "zen-automaton",
  defaultTrayTeeth: 18,
  targetCombPins: [],
  initialCombPins: [0, 2, 4, 5, 7],
  nodes: CHAMBERS[5]!.nodes.map((node) => ({
    ...node,
    initialTeeth: node.kind === "socket" ? (node.targetTeeth ?? 18) : node.fixedTeeth,
  })),
};

export function getActiveChamber(chamberIndex: number, mode: "puzzle" | "zen"): ChamberDef {
  if (mode === "zen") return ZEN_CHAMBER;
  const clamped = Math.max(0, Math.min(CHAMBERS.length - 1, chamberIndex));
  return CHAMBERS[clamped]!;
}
