/**
 * Runespire Vale (圣符峡谷) — Complete Sculpted Character & Unit Model Library
 *
 * 100% faithful TypeScript port of all 15 champions (`Av`, `Rv`, `Cv`, `Pv`, `Lv`, `Iv`, `Dv`,
 * `Uv`, `Nv`, `Fv`, `Ov`, `vv`, `Mv`, `Tv`), melee & ranged minions (`Bv`), 3 neutral beasts +
 * Arcane Elder Wyrm Boss (`kv`), Observer/Sentry wards & Artificer turrets (`Hv`), Forest Guardian
 * (`Vv`), and 6-color floating river runes — palette-tuned to our 15 Dark-Epic Western High-Fantasy
 * champions (Elara, Theron, Lyra, Kael, Aldric, Serina, Valerian, Garrick, Oakveil, Torvin,
 * Vesper, Bastian, Soraya, Lucian, Aurelia).
 */

import * as THREE from "three";
import type { NeutralKindIndex, TeamId } from "../types.ts";
import {
  createRigBuilder,
  instantiateRig,
  type CompiledRigTemplate,
  type DrapeInlaySpec,
  type InstantiatedRig,
  type ProceduralRigBuilder,
} from "./procedural-rig.ts";

const PI = Math.PI;
const sin = Math.sin;
const cos = Math.cos;
const SIDES = [-1, 1] as const;

// Shared Western High-Fantasy material swatch tokens
const GOLD_TRIM = 0xe6b552;
const BRONZE_SHAFT = 0xac623c;
const IVORY_PEARL = 0xfff0d0;
const CHARCOAL_HAIR = 0x211d25;
const OBSIDIAN_INK = 0x0d0e11;
const DEEP_OCEAN = 0x229eb3;
const CYAN_FROST = 0x8ef5ff;
const ABYSS_NAVY = 0x133855;
const CORAL_WARM = 0xff7c54;
const CRIMSON_SILK = 0xde3535;
const BARK_WOOD = 0x553932;
const MOSS_DARK = 0x30252b;
const LEAF_EMERALD = 0x669641;
const EMERALD_GLOW = 0xd2f564;
const MOSS_BRIGHT = 0x99d95b;
const STORM_INDIGO = 0x6273af;
const STORM_BOLT = 0xace4ff;

const EYE_DARK = 0x151417;
const BROW_DARK = 0x281b24;
const SILVER_LIGHT = 0xb2d2df;
const FORGED_GOLD = 0xd29c43;
const SUN_GOLD = 0xf9e488;
const IRON_WOOD = 0x8b4c2e;
const SKIN_BASE = 0xc89069;
const SKIN_LIGHT = 0xf6c99c;
const FROST_STEEL = 0x8f4169;
const SNOW_WHITE = 0xe7f2fa;
const ICE_BLUE = 0x79a8bc;
const GLACIER_CYAN = 0x4cc9eb;
const FROST_DEEP = 0x2b4468;
const EMBER_FLAME = 0xf66229;
const DRAKE_HORN = 0x862c30;
const LEATHER_DARK = 0x3b2620;
const SHADOW_VIOLET = 0xc277eb;
const RANGER_GREEN = 0x4de064;

const MINION_STEEL = 0x343841;
const MINION_IRON = 0x15171a;
const MINION_HELM = 0x8792a6;
const MINION_GOLD = 0xdfa951;

interface UnitFactionPalette {
  readonly banner: number;
  readonly shadow: number;
  readonly bright: number;
  readonly gem: number;
  readonly trim: number;
}

const FACTION_UNIT_PALETTES: readonly [UnitFactionPalette, UnitFactionPalette] = [
  { banner: 0x1f5789, shadow: 0x111a26, bright: 0x49b2ec, gem: 0x7ce6ff, trim: 0xa7d9e2 },
  { banner: 0xa62a28, shadow: 0x461b22, bright: 0xff5a44, gem: 0xff9a44, trim: 0xe1b06f },
];

interface HeroPalette {
  readonly dark: number;
  readonly coat: number;
  readonly plate: number;
  readonly shine: number;
  readonly glow: number;
  readonly trim: number;
  readonly metal: number;
}

// 15 Dark-Epic Western High-Fantasy Champion Palettes (indexed 0..14 matching HEROES)
const HERO_PALETTES: readonly HeroPalette[] = [
  // 0: Elara — Frost Archmage (Glacial Sapphire & Silver)
  { dark: 0x151d35, coat: 0x203b60, plate: 0x3269a0, shine: 0x92dce6, glow: GLACIER_CYAN, trim: SILVER_LIGHT, metal: 0x384862 },
  // 1: Theron — Dragon-Knight (Obsidian Steel & Volcanic Flame)
  { dark: 0x211918, coat: 0x401f26, plate: 0x5a3842, shine: 0xffb64b, glow: EMBER_FLAME, trim: 0xb06034, metal: 0x272326 },
  // 2: Lyra — Woodland Ranger (Deep Emerald & Antique Gold)
  { dark: 0x092821, coat: 0x174239, plate: 0x287357, shine: 0xbbf08c, glow: RANGER_GREEN, trim: FORGED_GOLD, metal: 0x19523f },
  // 3: Kael — Shadow Assassin (Obsidian Violet & Nightshade)
  { dark: 0x130e1e, coat: 0x2d214f, plate: 0x553785, shine: 0xcba6ff, glow: SHADOW_VIOLET, trim: 0x9487cb, metal: 0x392954 },
  // 4: Aldric — Dawn Paladin (Radiant Alabaster, Forged Gold & Royal Blue)
  { dark: 0x272020, coat: 0x324458, plate: 0xd4ccb4, shine: 0xeab970, glow: 0xffd069, trim: FORGED_GOLD, metal: 0x8799a3 },
  // 5: Serina — Tide Priestess (Deep Ocean Sapphire & Pearl)
  { dark: 0x101a36, coat: ABYSS_NAVY, plate: 0x257ac6, shine: 0x9ae6dd, glow: CYAN_FROST, trim: 0xe8ac55, metal: 0x235070 },
  // 6: Valerian — Crimson Dragoon (Blackened Steel & Sanguine Crimson)
  { dark: 0x201921, coat: 0x9b2027, plate: 0xbc2022, shine: 0xfe8b54, glow: 0xff5129, trim: GOLD_TRIM, metal: 0x642f36 },
  // 7: Garrick — Runesmith Artificer (Forged Bronze, Copper & Amber Fire)
  { dark: 0x2f2025, coat: 0x844222, plate: 0xda7e47, shine: 0xffdc78, glow: 0xffbc48, trim: GOLD_TRIM, metal: 0x473134 },
  // 8: Oakveil — Ancient Treant (Ancient Bark & Emerald Moss)
  { dark: MOSS_DARK, coat: 0x354725, plate: 0x618034, shine: MOSS_BRIGHT, glow: EMERALD_GLOW, trim: 0xb9914c, metal: BARK_WOOD },
  // 9: Torvin — Stormlord (Thunder Indigo & Electric Silver)
  { dark: 0x14142a, coat: 0x242c50, plate: 0x454673, shine: 0x949cff, glow: STORM_BOLT, trim: 0x8ca6e3, metal: 0x181a36 },
  // 10: Vesper — Chrono Astromancer (Starlight Midnight & Antique Gold)
  { dark: OBSIDIAN_INK, coat: 0x182345, plate: 0x326198, shine: 0xbfdfff, glow: 0xffc746, trim: GOLD_TRIM, metal: 0xccdbe7 },
  // 11: Bastian — Iron Colossus (Riveted Gunmetal & Sapphire Core)
  { dark: 0x112b32, coat: 0x23535e, plate: 0x28748a, shine: 0xb7e4ee, glow: 0x71e8ff, trim: 0xbe954d, metal: 0x394a66 },
  // 12: Soraya — Solaris Dancer (Molten Gold & Sun-Scorched Vermilion)
  { dark: 0x281721, coat: 0xaf3622, plate: 0xf08c43, shine: 0xffca52, glow: 0xffdf71, trim: GOLD_TRIM, metal: 0x7b3f34 },
  // 13: Lucian — Arcane Duelist (Noble Midnight Blue & Frost Silver)
  { dark: 0x0e1722, coat: 0x142336, plate: 0x11518e, shine: 0xd5e9fc, glow: CYAN_FROST, trim: 0xb7d4f1, metal: 0x223a5a },
  // 14: Aurelia — Seraphic Bard (Ivory Silk & Rose-Gold)
  { dark: 0x231222, coat: 0x70155f, plate: 0xe23c7b, shine: 0xff81ae, glow: 0xffc47c, trim: GOLD_TRIM, metal: 0x561f47 },
];

// ---------------------------------------------------------------------------
// Sweep Ring Helper (`ji`)
// ---------------------------------------------------------------------------

function addArcRing(
  b: ProceduralRigBuilder,
  cx: number,
  cy: number,
  cz: number,
  rad: number,
  tube: number,
  color: number,
  glimmer = 0,
  a0 = 0,
  a1 = PI * 2,
  segs = 22,
): void {
  const pts: Array<[number, number, number, number]> = [];
  for (let i = 0; i <= segs; i++) {
    const a = a0 + ((a1 - a0) * i) / segs;
    pts.push([cx + sin(a) * rad, cy + cos(a) * rad, cz, tube]);
  }
  b.sweep(pts, color, 5, glimmer);
}

// ---------------------------------------------------------------------------
// Heraldic Cape Inlays (`Tv`)
// ---------------------------------------------------------------------------

function buildCapeInlays(heroIdx: number, fac: UnitFactionPalette): DrapeInlaySpec[] {
  const accent = heroIdx === 0 ? SILVER_LIGHT : SUN_GOLD;
  const inlays: DrapeInlaySpec[] = [
    [
      [
        [0, 1.46],
        [0.135, 2],
        [0, 2.355],
        [-0.135, 2],
      ],
      fac.gem,
    ],
  ];
  for (const s of SIDES) {
    const push = (pts: readonly (readonly [number, number])[], col = accent): void => {
      inlays.push([pts.map(([u, v]) => [s * u, v]), col]);
    };
    push([[0.068, 2.72], [0.72, 2.36], [0.716, 2.42]]);
    push([[0.068, 2.72], [0.72, 2.42], [0.22, 2.75]]);
    push([[0.68, 2.65], [0.757, 2.72], [0.674, 2.846], [0.589, 2.754]], fac.gem);
    if (heroIdx === 0) {
      push([[0.346, 1.88], [0.654, 1.67], [0.577, 2.105]]);
      push([[0.255, 2.249], [0.529, 1.952], [0.579, 2.105]]);
      push([[0.178, 2.449], [0.527, 2.217], [0.417, 2.396]], fac.gem);
    } else if (heroIdx === 1) {
      push([[0.03, 2.541], [0.214, 2], [0.421, 2]]);
      push([[0.214, 2], [0.486, 1.536], [0.421, 2]]);
      push([[0.486, 1.536], [0.59, 1.299], [0.421, 2]], FORGED_GOLD);
      push([[0.437, 2.22], [0.647, 1.951], [0.595, 2.183]], fac.gem);
    } else if (heroIdx === 2) {
      for (let k = 0; k < 3; k++) {
        const y = 1.671 + k * 0.297;
        push(
          [
            [0.142, y + 0.127],
            [0.674 - 0.091 * k, y - 0.204],
            [0.43 - 0.085 * k, y + 0.172],
            [0.162, y + 0.246],
          ],
          k % 2 ? fac.gem : accent,
        );
      }
    } else {
      push([[0.036, 2.551], [0.194, 2.084], [0.367, 2.036]]);
      push([[0.179, 1.861], [0.127, 1.48], [0.41, 1.775]]);
      push([[0.217, 1.96], [0.576, 1.636], [0.688, 1.933]]);
      push([[0.216, 2.012], [0.61, 2.042], [0.46, 2.179]], fac.gem);
      push([[0.281, 2.298], [0.52, 2.284], [0.297, 2.426]]);
    }
  }
  return inlays;
}

// ---------------------------------------------------------------------------
// Hero Archetype Weapons (`Dv`, `Uv`, `Nv`, `Fv`, `Ov`)
// ---------------------------------------------------------------------------

function buildPaladinShield(b: ProceduralRigBuilder, x: number, y: number, fac: UnitFactionPalette): void {
  const oct: readonly (readonly [number, number])[] = [
    [-0.395, 0.4],
    [0, 0.582],
    [0.395, 0.4],
    [0.379, -0.106],
    [0.247, -0.452],
    [0, -0.688],
    [-0.247, -0.452],
    [-0.379, -0.106],
  ];
  const layers: readonly (readonly [number, number, number, number])[] = [
    [1, 0.102, 0xd99630, SUN_GOLD],
    [0.88, 0.189, 0x30334c, FORGED_GOLD],
    [0.72, 0.27, SNOW_WHITE, 0xb5bc77],
  ];
  for (const [sc, z, c0, c1] of layers) {
    b.plate(oct.map(([px, py]) => [x + px * sc, y + py * sc]), z, 0.111, c0, c1);
  }
  for (let i = 0; i < 8; i++) {
    const a = (PI * i) / 4;
    b.sweep([[x, y, 0.393, 0.068], [x + 0.377 * sin(a), y + 0.519 * cos(a), 0.291, 0.009]], FORGED_GOLD, 5, 0.25);
  }
  b.gem(x, y, 0.41, 0.163, 0.206, 0.072, FORGED_GOLD, 0.1);
  b.gem(x, y, 0.451, 0.118, 0.156, 0.079, fac.gem, 1.4);
}

function buildPaladinHammer(b: ProceduralRigBuilder, x: number, y: number): void {
  b.loft(x, 0, [[y - 0.326, 0.053], [y + 0.627, 0.059]], IRON_WOOD);
  for (const dy of [-0.356, 0.291, 0.392, 0.716]) {
    b.loft(x, 0, [[y + dy, 0.096], [y + dy + 0.082, 0.093]], FORGED_GOLD);
  }
  b.plate(
    [
      [x - 0.334, y + 0.463],
      [x - 0.357, y + 0.757],
      [x - 0.264, y + 0.858],
      [x + 0.269, y + 0.858],
      [x + 0.348, y + 0.701],
      [x + 0.348, y + 0.493],
    ],
    0,
    0.226,
    SILVER_LIGHT,
    FORGED_GOLD,
    SUN_GOLD,
  );
  b.gem(x, y + 0.635, 0.198, 0.142, 0.168, 0.076, 0xffc63c, 1.41);
}

function buildDragonGreataxe(b: ProceduralRigBuilder, x: number, y: number): void {
  b.loft(x, 0, [[y - 0.379, 0.077], [y + 0.98, 0.068]], 0x533140);
  for (const dy of [-0.379, 0.203, 0.369, 0.738]) {
    b.loft(x, 0, [[y + dy, 0.111], [y + dy + 0.08, 0.106]], 0xc15928);
  }
  for (const s of SIDES) {
    b.plate(
      [
        [x + s * 0.05, y + 0.469],
        [x + s * 0.046, y + 0.887],
        [x + s * 0.349, y + 1.083],
        [x + s * 0.446, y + 0.728],
        [x + s * 0.339, y + 0.356],
      ],
      0,
      0.19,
      0x5f2934,
      0xd3642d,
      0x39252d,
    );
    for (const zSign of SIDES) {
      b.sweep(
        [
          [x, y + 0.658, 0.171 * zSign, 0.045],
          [x + s * 0.219, y + 0.759, 0.192 * zSign, 0.039],
          [x + s * 0.231, y + 0.611, 0.188 * zSign, 0.034],
          [x + s * 0.39, y + 0.767, 0.149 * zSign, 0.047],
        ],
        EMBER_FLAME,
        5,
        1.51,
      );
    }
    b.sweep(
      [
        [x + s * 0.364, y + 1.049, 0, 0.097],
        [x + s * 0.45, y + 0.763, 0, 0.123],
        [x + s * 0.343, y + 0.372, 0, 0.054],
      ],
      EMBER_FLAME,
      5,
      0.87,
    );
  }
  b.gem(x, y + 0.753, 0, 0.133, 0.362, 0.201, EMBER_FLAME, 0.97);
}

function buildShadowDagger(b: ProceduralRigBuilder, x: number, y: number, side: number): void {
  b.sweep([[x, y, -0.176, 0.046], [x, y, 0.26, 0.069]], 0x7042aa, 5);
  b.sweep([[x - 0.192 * side, y, 0.112, 0.001], [x, y, 0.155, 0.096], [x + 0.192 * side, y, 0.112, 0.001]], SILVER_LIGHT, 5);
  b.sweep(
    [
      [x, y, 0.173, 0.111],
      [x + side * 0.076, y + 0.05, 0.517, 0.115],
      [x + side * 0.074, y + 0.116, 0.775, 0.057],
      [x - side * 0.033, y + 0.177, 0.95, 0.001],
    ],
    0x9f72d5,
    5,
    0.51,
  );
  b.sweep(
    [
      [x, y + 0.076, 0.204, 0.027],
      [x + side * 0.09, y + 0.153, 0.499, 0.045],
      [x - side * 0.033, y + 0.177, 0.95, 0.001],
    ],
    SHADOW_VIOLET,
    4,
    1.7,
  );
  b.gem(x, y + 0.08, 0.191, 0.052, 0.051, 0.058, SHADOW_VIOLET, 1.4);
}

function buildElvenLongbow(b: ProceduralRigBuilder, x: number, y: number): void {
  for (const s of SIDES) {
    b.sweep(
      [
        [x, y, 0, 0.047],
        [x, y + s * 0.252, 0.087, 0.061],
        [x, y + s * 0.495, 0.044, 0.072],
        [x, y + s * 0.706, -0.18, 0.044],
        [x, y + s * 0.833, -0.225, 0.024],
        [x, y + s * 0.923, -0.147, 0.001],
      ],
      FORGED_GOLD,
      6,
    );
    b.sweep(
      [
        [x, y, 0.068, 0.027],
        [x, y + s * 0.339, 0.155, 0.056],
        [x, y + s * 0.501, 0.107, 0.049],
        [x, y + s * 0.699, -0.081, 0.001],
      ],
      RANGER_GREEN,
      5,
      0.86,
    );
    b.sweep([[x, y + s * 0.828, -0.226, 0.011], [x, y, -0.389, 0.011]], 0xabff80, 4, 0.81);
  }
  b.gem(x, y, 0.082, 0.061, 0.161, 0.051, RANGER_GREEN, 1.4);
}

// ---------------------------------------------------------------------------
// Hero Headgear, Hair, Floating Sigils & Back Ornaments (0..4)
// ---------------------------------------------------------------------------

function buildElaraDetails(b: ProceduralRigBuilder, skull: number, locks: number, sigil: number): void {
  b.use(skull);
  b.ball(0, 2.409, -0.046, 0.277, 0.271, 0.244, ICE_BLUE, 12);
  b.ball(0, 2.477, 0.009, 0.274, 0.211, 0.284, SNOW_WHITE, 10);
  for (const s of SIDES) {
    b.sweep(
      [
        [s * 0.07, 2.544, 0.161, 0.132],
        [s * 0.191, 2.45, 0.189, 0.11],
        [s * 0.205, 2.283, 0.18, 0.065],
        [s * 0.261, 2.107, 0.183, 0.043],
        [s * 0.25, 1.972, 0.254, 0],
      ],
      SNOW_WHITE,
      7,
    );
    b.sweep(
      [
        [0.038 * s, 2.396, 0.279, 0.022],
        [0.201 * s, 2.49, 0.21, 0.033],
        [0.29 * s, 2.57, 0.038, 0.033],
        [0.265 * s, 2.738, -0.068, 0.013],
        [0.18 * s, 2.799, -0.111, 0],
      ],
      FORGED_GOLD,
      6,
    );
    b.sweep(
      [
        [0.195 * s, 2.443, -0.031, 0.06],
        [0.365 * s, 2.536, -0.166, 0.052],
        [0.44 * s, 2.68, -0.248, 0],
      ],
      SILVER_LIGHT,
      5,
    );
    b.gem(0.25 * s, 2.217, 0.048, 0.044, 0.137, 0.045, GLACIER_CYAN, 1.31);
  }
  b.sweep(
    [
      [-0.163, 2.571, 0.184, 0.094],
      [-0.074, 2.548, 0.247, 0.082],
      [0.062, 2.462, 0.256, 0.061],
      [0.167, 2.352, 0.26, 0.009],
    ],
    SNOW_WHITE,
    7,
  );
  b.sweep(
    [
      [-0.135, 2.719, 0.211, 0.003],
      [-0.139, 2.619, 0.276, 0.019],
      [-0.086, 2.557, 0.315, 0.036],
      [0, 2.529, 0.342, 0.046],
      [0.086, 2.557, 0.315, 0.036],
      [0.139, 2.619, 0.276, 0.019],
      [0.135, 2.719, 0.211, 0.003],
    ],
    SILVER_LIGHT,
    6,
    0.59,
  );
  b.gem(0, 2.439, 0.322, 0.034, 0.065, 0.032, GLACIER_CYAN, 1.65);

  b.use(locks);
  for (let h = -3; h <= 3; h++) {
    const dx = h * 0.066;
    const m = Math.abs(h) / 3;
    const odd = h % 2;
    const wv = sin(h * 1.77);
    b.sweep(
      [
        [dx * 0.66, 2.568, -0.107, 0.108, ICE_BLUE],
        [dx, 2.418, -0.231 + 0.042 * wv, 0.136, odd ? SILVER_LIGHT : SNOW_WHITE],
        [dx * 1.29 + 0.035, 2.084, -0.349 + 0.03 * wv, 0.119, SNOW_WHITE],
        [dx * 1.48 + 0.056, 1.773 + m * 0.14, -0.462 + 0.046 * odd, 0.099, SILVER_LIGHT],
        [dx * 1.56 + 0.082, 1.43 + m * 0.23 + odd * 0.041, -0.55 + 0.064 * wv, 0.078, ICE_BLUE],
        [dx * 1.58 - 0.069, 1.018 + m * 0.51 + odd * 0.131, -0.72 + 0.055 * wv, 0.008, GLACIER_CYAN, 0.3],
      ],
      SNOW_WHITE,
      6,
    );
  }

  b.use(sigil);
  const cx = -0.83;
  const cy = 1.84;
  const cz = 0.57;
  b.ball(cx, cy, cz, 0.181, 0.181, 0.181, FROST_DEEP, 10, 0.8);
  b.gem(cx, cy, cz, 0.17, 0.308, 0.17, GLACIER_CYAN, 1.52);
  for (const s of SIDES) {
    const ringPts: Array<[number, number, number, number]> = [];
    for (let m = 0; m <= 16; m++) {
      const a = (m * PI) / 8;
      ringPts.push([cx + 0.277 * sin(a), cy + 0.252 * cos(a) * s, cz + 0.169 * cos(a), 0.021]);
    }
    b.sweep(ringPts, s > 0 ? SUN_GOLD : GLACIER_CYAN, 5, 0.66);
    b.gem(cx + 0.278 * s, cy, cz, 0.053, 0.135, 0.058, GLACIER_CYAN, 1.32);
  }
  for (let h = 0; h < 3; h++) {
    const a = (h * 2 * PI) / 3;
    b.plate(
      [
        [cx + cos(a) * 0.228, cy + sin(a) * 0.228],
        [cx + cos(a + 0.245) * 0.32, cy + sin(a + 0.245) * 0.32],
        [cx + cos(a) * 0.409, cy + sin(a) * 0.409],
      ],
      cz,
      0.048,
      SILVER_LIGHT,
      FROST_DEEP,
      SNOW_WHITE,
      0.7,
    );
  }
}

function buildHoodBase(b: ProceduralRigBuilder, clothCol: number, trimCol: number): void {
  b.ball(0, 2.374, -0.064, 0.32, 0.337, 0.305, clothCol, 10);
  b.loft(0, 0, [[2.515, 0.31, 0.313], [2.642, 0.241, 0.251, -0.025], [2.723, 0.149, 0.144, -0.102], [2.727, 0, 0, -0.271]], clothCol);
  for (const s of SIDES) {
    b.sweep([[0.17 * s, 2.098, 0.053, 0.14], [0.224 * s, 2.344, 0.092, 0.101], [0.193 * s, 2.502, 0.151, 0.108], [0.032 * s, 2.574, 0.188, 0.145]], clothCol, 7);
    b.sweep([[0.243 * s, 2.071, 0.176, 0.028], [0.238 * s, 2.364, 0.214, 0.022], [0.178 * s, 2.471, 0.262, 0.025], [0, 2.555, 0.321, 0.028]], trimCol);
  }
}

function buildLyraDetails(b: ProceduralRigBuilder, chest: number, skull: number, locks: number): void {
  b.use(skull);
  buildHoodBase(b, 0x18553e, FORGED_GOLD);
  for (const s of SIDES) {
    b.sweep([[s * 0.053, 2.57, 0.312, 0.031], [s * 0.083, 2.688, 0.092, 0.026], [s * 0.093, 2.711, -0.082, 0.018], [0, 2.727, -0.27, 0.008]], FORGED_GOLD, 5);
    b.sweep([[0, 2.595, 0.268, 0.042], [s * 0.041, 2.684, 0.038, 0.039], [0, 2.719, -0.169, 0.021], [0, 2.727, -0.267, 0.003]], 0x42846d, 5);
    b.sweep([[0.133 * s, 2.499, 0.22, 0.084], [0.192 * s, 2.411, 0.194, 0.073], [0.203 * s, 2.227, 0.166, 0.07], [0.235 * s, 2.039, 0.131, 0.013]], 0xd45b24);
    b.sweep([[0.256 * s, 2.331, 0.036, 0.063], [0.361 * s, 2.492, -0.083, 0.053], [0.436 * s, 2.712, -0.237, 0]], FORGED_GOLD, 5);
    b.sweep([[0.249 * s, 2.439, -0.006, 0.043], [0.357 * s, 2.68, -0.11, 0.061], [0.357 * s, 2.839, -0.216, 0.002]], RANGER_GREEN, 5, 0.28);
  }
  b.gem(0, 2.557, 0.323, 0.072, 0.115, 0.047, FORGED_GOLD, 0.24);
  b.gem(0, 2.56, 0.36, 0.041, 0.065, 0.022, RANGER_GREEN, 1.54);

  b.use(locks);
  for (let i = 0; i < 7; i++) {
    const cx = 0.044 * (i % 2 ? 1 : -1) - 0.053 * i;
    b.ball(cx, 2.343 - i * 0.139, -0.31 - i * 0.067, 0.127 - i * 0.006, 0.155 - i * 0.008, 0.129 - i * 0.006, i % 2 ? 0xbc4a29 : 0xb56727, 7);
  }
  b.sweep([[-0.309, 1.48, -0.697, 0.068], [-0.408, 1.26, -0.737, 0.09], [-0.512, 1.199, -0.708, 0.003]], 0xee893a);

  b.use(chest);
  b.sweep([[-0.017, 1.191, -0.292, 0.172], [0.32, 1.998, -0.381, 0.177]], LEATHER_DARK, 8);
  b.sweep([[0.28, 1.916, -0.381, 0.195], [0.34, 2.032, -0.381, 0.191]], FORGED_GOLD, 8);
  for (let i = 0; i < 4; i++) {
    const cx = 0.221 + i * 0.061;
    b.sweep([[cx, 1.947, -0.377, 0.013], [cx + 0.151, 2.265 - 0.104 * (i % 2), -0.382, 0.014], [cx + 0.233, 2.476 - 0.104 * (i % 2), -0.391, 0.048]], i % 2 ? 0xa4ec7e : RANGER_GREEN, 5, 0.36);
  }
}

function buildTheronHelm(b: ProceduralRigBuilder, skull: number): void {
  b.use(skull);
  const helmDark = 0x402d3b;
  const helmGold = 0xac4830;
  b.loft(0, 0.037, [[2.037, 0.197, 0.195], [2.362, 0.295, 0.313], [2.53, 0.279, 0.26], [2.678, 0.153, 0.166], [2.709, 0]], helmDark, 10);
  b.plate([[-0.267, 2.383], [-0.127, 2.083], [0, 2.036], [0.127, 2.083], [0.267, 2.383], [0, 2.49]], 0.286, 0.068, EYE_DARK, helmGold, EYE_DARK);
  for (const s of SIDES) {
    b.sweep([[0.052 * s, 2.249, 0.337, 0.02], [0.12 * s, 2.298, 0.35, 0.047], [0.25 * s, 2.339, 0.301, 0.002]], EMBER_FLAME, 5, 2.14);
    b.sweep([[0, 2.36, 0.368, 0.052], [0.188 * s, 2.447, 0.306, 0.065], [0.297 * s, 2.452, 0.028, 0.042], [0.246 * s, 2.412, -0.165, 0.044]], helmGold);
    b.plate([[0.119 * s, 2.08], [0.139 * s, 2.25], [0.269 * s, 2.351], [0.276 * s, 2.166], [0.17 * s, 2.02]], 0.272, 0.069, helmDark, helmGold);
    b.sweep(
      [
        [0.229 * s, 2.38, 0.016, 0.168, LEATHER_DARK],
        [0.379 * s, 2.44, 0.031, 0.14, 0x6c3533],
        [0.623 * s, 2.51, -0.006, 0.133, DRAKE_HORN],
        [0.741 * s, 2.701, 0.037, 0.083, EMBER_FLAME, 0.65],
        [0.655 * s, 2.973, 0.183, 0.007, 0xffc45a, 0.92],
      ],
      DRAKE_HORN,
      8,
    );
    b.sweep([[0.251 * s, 2.426, 0.03, 0.159], [0.323 * s, 2.46, 0.036, 0.174]], helmGold);
    b.sweep([[0.107 * s, 2.39, 0.228, 0.096], [0.148 * s, 2.571, 0.177, 0.095], [0.231 * s, 2.737, 0.086, 0.004]], 0x251c2b, 5);
  }
  b.gem(0, 2.352, 0.351, 0.07, 0.227, 0.05, helmGold, 0.2);
  b.gem(0, 2.546, 0.269, 0.077, 0.114, 0.053, EMBER_FLAME, 0.95);
  b.sweep([[0, 2.55, 0.163, 0.14], [0, 2.706, 0.044, 0.123], [0, 2.867, -0.046, 0.006]], 0x29202b, 5);
  for (let i = -1; i <= 1; i++) {
    b.sweep([[i * 0.118, 2.547, 0.14, 0.063], [i * 0.155, 2.661, -0.008, 0.046], [i * 0.087, 2.622, -0.234, 0.035]], EMBER_FLAME, 4, 1);
  }
}

function buildKaelOrAldricHead(b: ProceduralRigBuilder, skull: number, locks: number, isAldric: boolean): void {
  const cDark = isAldric ? 0x834623 : 0x452068;
  const cMid = isAldric ? 0xbb7847 : 0x634375;
  const cHi = isAldric ? 0xeab46e : 0xb289c2;
  const cTip = isAldric ? 0xfff0bc : 0xd8c3ef;
  b.use(skull);
  b.ball(0, 2.428, -0.051, 0.268, 0.258, 0.253, cMid, 9);
  for (const s of SIDES) {
    b.sweep([[s * 0.161, 2.489, 0.194, 0.087], [s * 0.231, 2.358, 0.1, 0.076], [s * 0.224, 2.262, 0.092, 0.009]], cDark, 6);
    if (isAldric) {
      b.sweep([[s * 0.193, 2.322, 0.164, 0.049, cDark], [s * 0.191, 2.177, 0.209, 0.069, cMid], [s * 0.092, 2.07, 0.227, 0.103, cHi], [0, 1.979, 0.246, 0.013, cTip]], cMid, 6);
      b.sweep([[0, 2.204, 0.29, 0.039], [s * 0.072, 2.187, 0.278, 0.045], [s * 0.153, 2.117, 0.258, 0.008]], cDark, 5);
    }
  }
  if (isAldric) {
    b.sweep([[0, 2.159, 0.256, 0.079, cDark], [0, 2.075, 0.268, 0.093, cHi], [0, 1.974, 0.292, 0.011, cTip]], cMid, 7);
    const haloIn: Array<[number, number, number, number]> = [];
    const haloOut: Array<[number, number, number, number]> = [];
    for (let m = 0; m <= 32; m++) {
      const a = (m * PI) / 16;
      const z = -0.367;
      const sa = sin(a);
      const ca = cos(a);
      haloIn.push([sa * 0.398, 2.39 + ca * 0.398, z, 0.034]);
      haloOut.push([sa * 0.462, 2.39 + ca * 0.462, z, 0.009]);
      if (m % 2 === 0 && m < 32) {
        const reach = m % 4 === 0 ? 0.563 : 0.495;
        b.sweep([[sa * 0.379, 2.39 + ca * 0.379, z, 0.049], [sa * reach, 2.39 + ca * reach, z, 0.001]], FORGED_GOLD, 5, 1.1);
      }
    }
    b.sweep(haloIn, 0xffbe2c, 5, 1.3);
    b.sweep(haloOut, SUN_GOLD, 4, 0.97);
  } else {
    b.plate([[-0.22, 2.28], [-0.134, 2.101], [0, 2.042], [0.134, 2.101], [0.22, 2.28], [0, 2.344]], 0.273, 0.077, EYE_DARK, 0x9161a4, 0x38255c);
    b.gem(0, 2.193, 0.342, 0.028, 0.081, 0.026, 0xb378e1, 0.46);
    for (const s of SIDES) {
      b.sweep([[s * 0.03, 2.225, 0.337, 0.013], [s * 0.12, 2.178, 0.318, 0.013], [s * 0.198, 2.251, 0.294, 0.001]], 0xab74d9, 4);
    }
  }
  b.use(locks);
  for (let h = -3; h <= 3; h++) {
    const dx = 0.063 * h;
    const py = 2.598 - 0.053 * Math.abs(h);
    const col = h % 2 ? cHi : cTip;
    const wv = 0.034 * sin(h * 1.67);
    b.sweep(
      [
        [dx, 2.52, 0.174, 0.088, cMid],
        [dx - 0.022, py + 0.114 + wv, 0.074, 0.106, col],
        [dx * 1.39 - 0.017, py + 0.112, -0.111 + wv, 0.094, cHi],
        [dx * 1.44 + 0.04, py - 0.063 + wv, -0.246, 0.087, cMid],
        [dx * 1.79 + 0.11, py - 0.177 + wv, -0.34 - wv * 3, 0.002, cDark],
      ],
      cHi,
      7,
    );
  }
  if (!isAldric) {
    for (let h = 0; h < 4; h++) {
      const dx = 0.133 - 0.081 * h;
      b.sweep([[dx, 2.624, 0.064, 0.077, cHi], [dx - 0.076, 2.568, 0.229, 0.089, cTip], [dx - 0.189, 2.449, 0.319 - h * 0.023, 0.055, cHi], [dx - 0.281, 2.326 + h * 0.025, 0.32 - h * 0.032, 0.001, cMid]], cMid, 6);
    }
    b.sweep([[0.093, 2.561, 0.141, 0.101, cHi], [0.19, 2.497, 0.202, 0.082, cTip], [0.225, 2.36, 0.156, 0.005, cMid]], cHi, 6);
  }
}

// ---------------------------------------------------------------------------
// Extended Heroes (5..14): Serina, Valerian, Garrick, Oakveil, Torvin, Vesper, Bastian, Soraya, Lucian, Aurelia
// ---------------------------------------------------------------------------

interface HeroJointHandles {
  readonly body: number;
  readonly skull: number;
  readonly locks: number;
  readonly sigil: number;
  readonly hem: number;
  readonly shoulder: number;
}

function buildExtendedHeroDetails(b: ProceduralRigBuilder, heroIdx: number, h: HeroJointHandles): void {
  const { body, skull, locks, sigil, hem, shoulder } = h;
  const indigo = 0x243d87;
  const frostWhite = 0xf4f9ff;
  const warmBrass = 0xba7c42;
  const ironSlate = 0x1972a9;
  const roseGold = 0xff4691;

  if (heroIdx === 5) {
    // Serina — Tide Priestess (coral tiara, flowing seafoam mantle, floating arcane orb)
    b.use(skull);
    b.ball(0, 2.43, -0.03, 0.291, 0.259, 0.286, ABYSS_NAVY, 10);
    for (const s of SIDES) {
      b.sweep([[s * 0.01, 2.54, 0.22, 0.096], [s * 0.17, 2.5, 0.215, 0.115], [s * 0.235, 2.256, 0.16, 0.068], [s * 0.31, 2.075, 0.24, 0.004]], DEEP_OCEAN, 7);
      for (let d = 0; d < 4; d++) {
        const mx = s * (0.53 - 0.069 * d);
        const my = 2.6 + d * 0.111;
        b.sweep([[s * 0.206, 2.327, 0.023, 0.116, ABYSS_NAVY], [s * 0.332, my - 0.18, -0.135, 0.093, DEEP_OCEAN], [mx, my, -0.228, 0.002, CYAN_FROST, 0.42]], DEEP_OCEAN, 5);
      }
      b.sweep([[s * 0.08, 2.5, 0.26, 0.034], [s * 0.274, 2.592, 0.024, 0.059], [s * 0.365, 2.78, -0.017, 0.035], [s * 0.349, 2.95, -0.1, 0.005]], CORAL_WARM, 5);
      b.sweep([[s * 0.284, 2.65, 0.02, 0.03], [s * 0.43, 2.7, 0.02, 0.028], [s * 0.51, 2.84, 0.005, 0.005]], CORAL_WARM, 5);
      b.sweep([[s * 0.176, 2.558, 0.132, 0.043], [s * 0.217, 2.735, 0.142, 0.036], [s * 0.156, 2.905, 0.167, 0.002]], GOLD_TRIM, 5);
      b.ball(s * 0.249, 2.254, 0.143, 0.052, 0.097, 0.053, IVORY_PEARL, 7, 0.74);
      b.use(body);
      for (let d = 0; d < 4; d++) {
        const mx = s * (0.61 + 0.099 * d);
        b.sweep([[s * 0.323, 1.772, -0.08, 0.133], [mx * 0.79, 1.994 - 0.1 * d, -0.249, 0.109, DEEP_OCEAN], [mx, 2.286 - 0.15 * d, -0.518, 0.015, CYAN_FROST, 0.35]], ABYSS_NAVY, 5);
      }
      b.drape(
        [
          [s * 0.22, 1.92, -0.19, 0.173, 0.02, 0, DEEP_OCEAN, GOLD_TRIM],
          [s * 0.39, 1.44, -0.414, 0.18, 0.03, 0.32, ABYSS_NAVY, DEEP_OCEAN],
          [s * 0.49, 1.06, -0.66, 0.236, 0.055, 0.64, DEEP_OCEAN, CYAN_FROST],
          [s * 0.725, 0.38, -1.13, 0.069, 0.025, 1, CYAN_FROST, GOLD_TRIM],
        ],
        hem,
        6,
      );
      b.use(skull);
    }
    b.ball(0, 2.512, 0.295, 0.082, 0.094, 0.057, IVORY_PEARL, 8, 0.9);
    b.use(locks);
    for (let u = -3; u <= 3; u++) {
      const dx = 0.08 * u;
      b.sweep(
        [
          [dx * 0.66, 2.547, -0.13, 0.112, ABYSS_NAVY],
          [dx, 2.36, -0.29, 0.12, DEEP_OCEAN],
          [dx * 1.32 + 0.1, 2.151, -0.45, 0.105],
          [dx * 1.49, 1.88, -0.5, 0.084, u % 2 ? 0x2ed566 : ABYSS_NAVY],
          [dx * 1.34 - 0.1, 1.605, -0.79, 0.063],
          [dx * 1.74 - 0.03, 1.44 + Math.abs(dx), -0.996, 0.002, CYAN_FROST],
        ],
        DEEP_OCEAN,
        7,
      );
    }
    b.use(sigil);
    b.ball(-0.83, 1.84, 0.57, 0.226, 0.226, 0.226, CYAN_FROST, 12, 0.87);
    b.ball(-0.84, 1.87, 0.58, 0.173, 0.179, 0.171, IVORY_PEARL, 10, 1.5);
    for (const s of SIDES) {
      addArcRing(b, -0.83, 1.84, 0.57, 0.344, 0.026, GOLD_TRIM, 0.43, s * PI - 0.98, s * PI + 0.98, 8);
    }
  } else if (heroIdx === 6) {
    // Valerian — Crimson Dragoon (plumed dragoon helm, feathered crimson pauldrons, gilded dragon lance)
    b.use(skull);
    b.ball(0, 2.465, -0.014, 0.283, 0.254, 0.303, OBSIDIAN_INK, 11);
    b.sweep([[-0.197, 2.479, 0.211, 0.12], [-0.074, 2.591, 0.23, 0.092], [0.134, 2.543, 0.25, 0.093], [0.212, 2.258, 0.283, 0.014]], CHARCOAL_HAIR, 7);
    for (const s of SIDES) {
      b.sweep([[s * 0.192, 2.59, 0.11, 0.088], [s * 0.22, 2.32, 0.121, 0.047], [s * 0.275, 2.06, 0.204, 0.011]], OBSIDIAN_INK, 6);
      b.gem(s * 0.235, 2.254, 0.091, 0.038, 0.112, 0.032, GOLD_TRIM, 0.6);
      b.sweep([[s * 0.21, 2.398, -0.094, 0.057], [s * 0.166, 2.644, -0.154, 0.041], [s * 0.231, 2.896, -0.069, 0]], GOLD_TRIM);
    }
    b.ball(0, 2.701, -0.129, 0.164, 0.163, 0.153, CRIMSON_SILK, 10);
    b.use(locks);
    for (let d = -2; d <= 2; d++) {
      const m = d * 0.058;
      b.sweep(
        [
          [m * 0.46, 2.69, -0.163, 0.072],
          [m, 2.847, -0.414, 0.116],
          [m * 1.2, 2.732, -0.747, 0.114],
          [m * 1.4 - 0.094, 2.45, -0.97, 0.101],
          [m * 1.7 - 0.162, 2.1, -1.289, 0.06],
          [m * 2 - 0.056, 1.94 + d * 0.051, -1.598, 0.006],
        ],
        d % 2 === 0 ? OBSIDIAN_INK : 0x36201a,
        6,
      );
    }
    for (const s of SIDES) {
      b.sweep([[s * 0.048, 2.703, -0.154, 0.036], [s * 0.272, 2.678, -0.596, 0.067], [s * 0.403, 2.42, -0.885, 0.06], [s * 0.33, 2.31, -1.311, 0.035], [s * 0.51, 2.12, -1.592, 0.012]], CRIMSON_SILK, 5, 0.21);
      b.use(body);
      for (let m = 0; m < 7; m++) {
        b.sweep([[s * 0.14, 2.005, 0.113 - m * 0.034, 0.086], [s * 0.373, 2.102, 0.182 - m * 0.051, 0.078], [s * (0.55 + m * 0.034), 2.107 + 0.086 * sin(m), 0.189 - m * 0.093, 0]], m % 3 ? CRIMSON_SILK : 0x9c1311, 6);
      }
      b.drape(
        [
          [s * 0.214, 1.42, -0.125, 0.096, 0, 0, GOLD_TRIM, IVORY_PEARL],
          [s * 0.365, 1.151, -0.38, 0.123, 0.032, 0.33, CRIMSON_SILK, GOLD_TRIM],
          [s * 0.615, 0.985, -1.176, 0.096, 0.034, 0.68, CRIMSON_SILK, IVORY_PEARL],
          [s * 0.867, 0.667, -1.69, 0.041, 0, 1, 0xab1738, GOLD_TRIM],
        ],
        hem,
        4,
      );
      b.use(locks);
    }
    b.joint("standard", "hand-1", -shoulder, 1.071, 0);
    const lx = -shoulder;
    b.sweep([[lx, 0.299, -0.38, 0.057], [lx, 1.071, 0, 0.052], [lx, 2.766, 0.84, 0.042]], BRONZE_SHAFT, 7);
    for (const d of [0.344, 0.669, 1.331, 2.402, 2.696]) {
      b.sweep([[lx, d, (d - 1.071) * 0.496, 0.071], [lx, d + 0.063, (d - 1.008) * 0.496, 0.067]], GOLD_TRIM, 7);
    }
    b.gem(lx, 2.885, 0.907, 0.107, 0.354, 0.106, IVORY_PEARL, 0.5);
    for (const s of SIDES) {
      b.sweep([[lx, 2.72, 0.84, 0.046], [lx + s * 0.15, 2.627, 0.628, 0.061], [lx + s * 0.193, 2.287, 0.318, 0.053], [lx + s * 0.38, 2.143, 0.142, 0.004]], CRIMSON_SILK, 6, 0.19);
    }
  } else if (heroIdx === 7) {
    // Garrick — Runesmith Artificer (brass goggles, twin steam-rune cylinders, glowing rune lantern/cannon)
    b.use(skull);
    b.ball(0, 2.465, -0.062, 0.326, 0.246, 0.316, 0xa24c24, 11);
    for (let d = 0; d < 12; d++) {
      const a = (d * PI) / 6;
      b.sweep([[sin(a) * 0.108, 2.644, cos(a) * 0.126, 0.133], [sin(a) * 0.265, 2.565, cos(a) * 0.25, 0.121], [sin(a + 0.26) * 0.307, 2.418 + 0.06 * sin(a * 3), cos(a) * 0.297, 0.021]], d % 2 ? 0xff9f42 : 0xcb5b22, 6);
    }
    for (const s of SIDES) {
      b.ball(s * 0.257, 2.278, -0.037, 0.117, 0.207, 0.153, 0xf48c32, 8);
      b.sweep([[0, 2.528, 0.279, 0.045], [s * 0.185, 2.517, 0.271, 0.084], [s * 0.31, 2.497, 0.129, 0.047], [s * 0.29, 2.468, -0.11, 0.061]], BRONZE_SHAFT, 6);
      b.ball(s * 0.134, 2.555, 0.265, 0.122, 0.12, 0.068, 0x204ff5, 9, 0.18);
      addArcRing(b, s * 0.134, 2.555, 0.302, 0.109, 0.031, GOLD_TRIM, 0.23, 0, 2 * PI, 12);
      b.gem(s * 0.107, 2.595, 0.328, 0.033, 0.047, 0.021, CYAN_FROST, 0.82);
      b.use(body);
      const px = s * 0.298;
      b.loft(px, -0.404, [[1.252, 0.119], [1.38, 0.205], [1.919, 0.208], [2.114, 0.112], [2.204, 0.084]], BRONZE_SHAFT, 9);
      for (const y of [1.397, 1.467, 1.914, 2.096]) {
        b.loft(px, -0.404, [[y, 0.216], [y + 0.054, 0.211]], GOLD_TRIM, 9);
      }
      b.sweep([[px, 1.74, -0.63, 0.055], [s * 0.659, 1.9, -0.522, 0.076], [s * 0.727, 2.145, -0.199, 0.066], [s * 0.627, 2.079, -0.016, 0.071]], 0x59312a, 7);
      for (let k = 0; k < 6; k++) {
        const a = (PI * k) / 3;
        b.ball(px + 0.14 * sin(a), 1.724 + 0.14 * cos(a), -0.609, 0.041, 0.041, 0.036, IVORY_PEARL, 5, 0.31);
      }
      b.gem(px, 1.725, -0.619, 0.078, 0.146, 0.081, 0xff8829, 1.4);
      b.use(skull);
    }
    b.joint("lantern", "hand-1", -shoulder, 1.071, 0);
    const lx = -shoulder;
    b.loft(lx, 0, [[0.89, 0.071], [1.263, 0.065], [1.397, 0.237], [1.437, 0.249]], BRONZE_SHAFT, 9);
    b.ball(lx, 1.634, 0, 0.191, 0.249, 0.19, 0xffc45a, 9, 1.31);
    for (const s of SIDES) {
      b.sweep([[lx + s * 0.224, 1.41, 0, 0.043], [lx + s * 0.178, 1.816, 0, 0.041], [lx, 1.959, 0, 0.042]], GOLD_TRIM);
    }
    b.gem(lx, 1.901, 0, 0.184, 0.119, 0.184, BRONZE_SHAFT, 0.19);
  } else if (heroIdx === 8) {
    // Oakveil — Ancient Treant (antler crown, mossy beard & boughs, massive gnarled gauntlets)
    b.use(skull);
    b.loft(0, 0.04, [[2.018, 0.18, 0.177], [2.229, 0.348, 0.292], [2.536, 0.371, 0.314], [2.768, 0.271, 0.216, -0.04]], BARK_WOOD, 9);
    for (let u = -3; u <= 3; u++) {
      const dx = u * 0.066;
      b.sweep([[dx, 2.279, 0.318, 0.071], [dx * 1.359, 2.038, 0.367, 0.095], [dx * 1.285, 1.782 + 0.042 * cos(u), 0.429, 0.061], [dx * 1.56 - 0.046, 1.497 + 0.116 * Math.abs(u), 0.494, 0.005]], u % 2 ? 0x927153 : 0x714b2c, 5);
    }
    b.use(skull);
    for (const s of SIDES) {
      b.sweep([[s * 0.036, 2.349, 0.368, 0.036], [s * 0.179, 2.387, 0.351, 0.059], [s * 0.288, 2.43, 0.246, 0.02]], EMERALD_GLOW, 6, 1.56);
      b.sweep([[0, 2.435, 0.368, 0.084], [s * 0.181, 2.515, 0.381, 0.113], [s * 0.373, 2.718, 0.156, 0.009]], MOSS_DARK, 6);
      b.sweep([[s * 0.166, 2.544, -0.062, 0.155], [s * 0.419, 2.673, -0.096, 0.126], [s * 0.716, 2.791, -0.21, 0.085], [s * 0.949, 3.091, -0.37, 0.036], [s * 0.882, 3.302, -0.392, 0.004]], BARK_WOOD, 6);
      b.sweep([[s * 0.463, 2.682, -0.114, 0.082], [s * 0.476, 2.986, -0.109, 0.069], [s * 0.337, 3.141, -0.152, 0.009]], 0x986024, 5);
      b.sweep([[s * 0.657, 2.799, -0.191, 0.071], [s * 0.952, 2.88, -0.125, 0.05], [s * 1.146, 2.778, -0.195, 0.004]], 0xa37345, 6);
      for (const [dx, py, pz] of [[0.96, 3.039, -0.307], [0.41, 2.995, -0.094], [0.852, 2.872, -0.188], [0.27, 2.693, 0.06]] as const) {
        b.sweep([[dx * s, py, pz, 0.036], [s * (dx + 0.09), py + 0.107, pz + 0.11, 0.107], [s * (dx + 0.297), py + 0.187, pz + 0.123, 0]], MOSS_BRIGHT, 5, 0.12);
      }
      b.use(body);
      for (let d = -3; d <= 3; d++) {
        b.sweep([[s * 0.535, 1.956, d * 0.116, 0.191], [s * 0.87, 2.104, d * 0.142, 0.166], [s * (1.114 + 0.093 * cos(d)), 2.037 + 0.289 * sin(d * 2), d * 0.182, 0.004]], d % 2 ? LEAF_EMERALD : 0x88ae52, 5);
        b.sweep([[s * 0.56, 1.861, d * 0.102, 0.098], [s * 0.984, 1.99, d * 0.13, 0.084], [s * 1.024, 1.609, d * 0.127, 0]], d % 2 ? MOSS_DARK : BARK_WOOD, 5);
      }
      b.joint("knuckle" + s, "hand" + s, s * shoulder, 1.071, 0);
      b.ball(s * shoulder, 1.094, 0.047, 0.278, 0.272, 0.313, BARK_WOOD, 8);
      for (let d = 0; d < 3; d++) {
        b.gem(s * shoulder + (d - 1) * 0.141, 1.143, 0.29, 0.077, 0.167, 0.085, MOSS_BRIGHT, 0.46);
      }
      b.use(skull);
    }
    b.gem(0, 2.599, 0.347, 0.074, 0.156, 0.036, EMERALD_GLOW, 1);
  } else if (heroIdx === 9) {
    // Torvin — Stormlord (thunder-horned crown, floating back lightning arcs, triple-bolt storm sigil)
    b.use(skull);
    b.loft(0, 0.058, [[2.012, 0.3, 0.268], [2.369, 0.364, 0.305], [2.63, 0.337, 0.266, -0.056], [2.837, 0.19, 0.142, -0.165], [2.93, 0.051, 0.061, -0.354]], 0x313666, 9);
    b.loft(0, 0.249, [[2.062, 0.141, 0.168], [2.216, 0.245, 0.16], [2.482, 0.24, 0.156], [2.63, 0.06, 0.108]], OBSIDIAN_INK, 8);
    for (const s of SIDES) {
      b.sweep([[s * 0.044, 2.339, 0.413, 0.006], [s * 0.12, 2.37, 0.401, 0.04], [s * 0.21, 2.423, 0.338, 0.012]], STORM_BOLT, 6, 2.5);
      b.sweep([[s * 0.248, 2.097, 0.242, 0.038], [s * 0.312, 2.409, 0.242, 0.061], [s * 0.179, 2.611, 0.315, 0.071], [0, 2.675, 0.372, 0.052]], STORM_INDIGO, 6, 0.32);
      b.gem(s * 0.308, 2.237, 0.289, 0.057, 0.142, 0.051, STORM_BOLT, 0.87);
      b.use(body);
      for (let d = 0; d < 3; d++) {
        const mx = s * (0.427 + d * 0.203);
        b.gem(mx, 2.156 - d * 0.1, -0.027, 0.207, 0.376, 0.217, d % 2 ? STORM_INDIGO : 0x304d8a, 0.24);
        b.gem(mx, 2.161 - d * 0.1, 0.199, 0.064, 0.184, 0.057, STORM_BOLT, 0.76);
      }
      b.use(skull);
    }
    b.use(body);
    for (let u = -2; u <= 2; u++) {
      const a = u * 0.665;
      addArcRing(b, 0, 2.017, -0.562, 0.945, 0.059, STORM_INDIGO, 0.48, a - 0.266, a + 0.266, 6);
      addArcRing(b, 0, 2.017, -0.562, 1.02, 0.018, STORM_BOLT, 1.27, a - 0.218, a + 0.218, 6);
      b.gem(sin(a) * 0.95, 2.017 + cos(a) * 0.95, -0.56, 0.106, 0.146, 0.083, STORM_BOLT, 1.4);
    }
    b.use(sigil);
    for (let u = 0; u < 3; u++) {
      const a = (u * PI * 2) / 3;
      const mx = -0.83 + sin(a) * 0.225;
      const my = 1.84 + cos(a) * 0.225;
      b.gem(mx, my, 0.57, 0.106, 0.177, 0.122, STORM_INDIGO, 1);
      b.sweep([[-0.83, 1.84, 0.57, 0.051], [mx, 1.896, 0.619, 0.02], [mx, my, 0.57, 0.009]], STORM_BOLT, 5, 2);
    }
    b.ball(-0.83, 1.84, 0.57, 0.126, 0.126, 0.126, STORM_BOLT, 8, 1.75);
  } else if (heroIdx === 10) {
    // Vesper — Chrono Astromancer (starlight halo, spinning golden astrolabe dial, floating hourglass)
    b.use(skull);
    b.ball(0, 2.464, -0.064, 0.292, 0.254, 0.308, OBSIDIAN_INK, 12);
    for (const s of SIDES) {
      for (let k = 0; k < 4; k++) {
        const z = 0.16 - k * 0.115;
        b.sweep([[s * 0.113, 2.618, z, 0.114], [s * 0.224, 2.436, z, 0.098], [s * 0.259, 2.237, z, 0.077], [s * (0.3 - k * 0.025), 2.087 - k * 0.048, z - 0.07, 0.031]], k % 2 ? indigo : OBSIDIAN_INK, 5);
      }
      b.sweep([[0.153 * s, 2.31, 0.263, 0.014], [s * 0.143, 2.257, 0.275, 0.017], [s * 0.058, 2.22, 0.291, 0.014], [s * 0.117, 2.184, 0.269, 0.006]], indigo, 5);
      b.sweep([[s * 0.218, 2.499, 0.144, 0.027], [s * 0.147, 2.462, 0.252, 0.024], [0, 2.393, 0.3, 0.016]], GOLD_TRIM, 5);
      b.gem(0.306 * s, 2.222, 0.118, 0.051, 0.145, 0.054, GOLD_TRIM, 0.37);
    }
    b.gem(0, 2.443, 0.29, 0.049, 0.082, 0.037, indigo, 0.29);
    b.joint("dial", body, 0, 2.018, -0.543);
    for (const rad of [0.833, 0.936]) {
      addArcRing(b, 0, 2.018, -0.543, rad, rad > 0.9 ? 0.048 : 0.025, rad > 0.9 ? GOLD_TRIM : frostWhite, 0.31, 0, 2 * PI, 40);
    }
    for (let k = 0; k < 24; k++) {
      const a = (k * PI) / 12;
      const major = k % 3 === 0;
      b.sweep([[sin(a) * 0.816, 2.018 + cos(a) * 0.816, -0.543, 0.018], [sin(a) * 0.944, 2.018 + cos(a) * 0.944, -0.543, major ? 0.067 : 0.033], [sin(a) * (major ? 1.153 : 0.982), 2.018 + cos(a) * (major ? 1.153 : 0.982), -0.543, 0.004]], major ? GOLD_TRIM : STORM_BOLT, 5, 0.46);
    }
    b.use(sigil);
    b.loft(-0.83, 0.57, [[1.536, 0.175], [1.64, 0.161], [1.84, 0.032], [2.04, 0.16], [2.144, 0.175]], STORM_BOLT, 9, 0.52);
    for (const s of SIDES) {
      const py = 1.84 + s * 0.328;
      b.loft(-0.83, 0.57, [[py - 0.046, 0.214], [py + 0.046, 0.214]], GOLD_TRIM, 9);
      b.sweep([[-0.83 + s * 0.175, 1.515, 0.57, 0.029], [-0.83 + s * 0.209, 1.84, 0.57, 0.025], [-0.83 + s * 0.175, 2.165, 0.57, 0.029]], BRONZE_SHAFT, 6);
    }
  } else if (heroIdx === 11) {
    // Bastian — Iron Colossus (riveted runeforged visor, giant layered pauldrons with cyan core gems, colossus fists)
    b.use(skull);
    b.ball(0, 2.417, 0.072, 0.431, 0.415, 0.428, 0x244444, 11);
    b.loft(0, 0.296, [[2.028, 0.189, 0.143], [2.092, 0.312, 0.207], [2.255, 0.331, 0.236], [2.481, 0.318, 0.163]], ironSlate, 10);
    for (let k = 0; k < 13; k++) {
      const a = (k - 6) * 0.339;
      const px = 0.49 * sin(a);
      const py = 2.416 + 0.447 * cos(a);
      b.ball(px, py, -0.074, 0.17, 0.167, 0.204, k % 2 ? ironSlate : 0x355865, 7);
      addArcRing(b, px, py, 0.104, 0.105, 0.032, warmBrass, 0.07, 0, 1.73 * PI, 11);
      b.gem(px, py, 0.134, 0.041, 0.06, 0.043, CYAN_FROST, 0.57);
    }
    for (const s of SIDES) {
      b.ball(0.216 * s, 2.473, 0.363, 0.167, 0.113, 0.1, OBSIDIAN_INK, 8);
      b.sweep([[s * 0.064, 2.455, 0.465, 0.035], [s * 0.168, 2.462, 0.473, 0.068], [s * 0.319, 2.511, 0.387, 0.011]], CYAN_FROST, 6, 1.47);
      b.sweep([[s * 0.029, 2.515, 0.438, 0.08], [s * 0.192, 2.61, 0.419, 0.099], [s * 0.394, 2.652, 0.19, 0.084], [s * 0.54, 2.791, 0.021, 0.008]], warmBrass, 7);
      b.sweep([[s * 0.113, 2.33, 0.432, 0.058], [s * 0.283, 2.317, 0.432, 0.087], [s * 0.483, 2.394, 0.238, 0.013]], warmBrass, 7);
      b.ball(s * 0.116, 2.344, 0.473, 0.15, 0.106, 0.107, 0x35655b, 7);
      for (let v = 0; v < 3; v++) {
        const w = s * (0.052 + 0.086 * v);
        b.sweep([[w, 2.283, 0.554, 0.049], [w, 2.225, 0.549, 0.041], [w * 0.9, 2.199 - 0.036 * v, 0.561, 0.01]], IVORY_PEARL, 5);
      }
      b.use(body);
      for (let v = 0; v < 3; v++) {
        const w = s * (0.647 + 0.141 * v);
        const y = 2.104 - 0.145 * v;
        b.loft(w, 0, [[y - 0.19, 0.224, 0.367], [y - 0.138, 0.258, 0.382], [y + 0.109, 0.187, 0.3], [y + 0.184, 0.075, 0.189]], ironSlate, 8);
        b.loft(w, 0, [[y - 0.184, 0.234, 0.386], [y - 0.133, 0.256, 0.398]], warmBrass, 8);
        b.gem(w, y, 0.356, 0.109, 0.171, 0.082, warmBrass, 0.08);
        b.gem(w, y, 0.412, 0.054, 0.089, 0.037, CYAN_FROST, 0.61);
      }
      b.joint("paw" + s, "hand" + s, s * shoulder, 1.071, 0);
      const px = s * shoulder;
      b.loft(px, 0, [[0.863, 0.293, 0.269], [0.987, 0.318, 0.315], [1.236, 0.315, 0.327], [1.304, 0.255, 0.301]], warmBrass, 8);
      for (let v = -1; v <= 1; v++) {
        b.sweep([[px + v * 0.143, 1.217, 0.244, 0.098], [px + v * 0.162, 1.023, 0.32, 0.108], [px + v * 0.162, 0.844, 0.273, 0.02]], v ? ironSlate : CYAN_FROST, 6, 0.18);
      }
      b.use(skull);
    }
    b.gem(0, 2.369, 0.583, 0.156, 0.103, 0.072, 0x162248, 0.02);
    b.gem(0, 2.701, 0.334, 0.108, 0.186, 0.058, GOLD_TRIM, 0.14);
    b.gem(0, 2.702, 0.378, 0.065, 0.106, 0.052, CYAN_FROST, 0.88);
  } else if (heroIdx === 12) {
    // Soraya — Solaris Dancer (winged golden diadem, sunlit flowing ribbons, twin spinning sunwheels)
    b.use(skull);
    b.ball(0, 2.493, -0.073, 0.278, 0.212, 0.281, CHARCOAL_HAIR, 10);
    for (const s of SIDES) {
      b.sweep([[0, 2.401, 0.286, 0.043], [s * 0.179, 2.463, 0.251, 0.051], [s * 0.266, 2.423, 0.041, 0.055], [s * 0.277, 2.346, -0.116, 0.036]], GOLD_TRIM, 7);
      for (let v = 0; v < 4; v++) {
        const py = 2.465 - v * 0.071;
        b.sweep([[s * 0.168, py, 0.23, 0.051], [s * 0.335, py + 0.076, 0.141, 0.076], [s * (0.497 + 0.047 * v), py + 0.22, 0.018, 0.058], [s * (0.597 - 0.041 * v), py + 0.409 - 0.048 * v, -0.22, 0.003]], v % 2 ? warmBrass : GOLD_TRIM, 5, 0.2);
      }
      addArcRing(b, 0.273 * s, 2.2, 0.091, 0.106, 0.022, GOLD_TRIM, 0.3, 0, 2 * PI, 10);
      b.use(locks);
      for (let v = 0; v < 4; v++) {
        b.sweep([[s * 0.102, 2.537, -0.093, 0.108], [s * (0.23 - v * 0.05), 2.273, -0.323, 0.112], [s * 0.285, 1.87, -0.616 - v * 0.091, 0.091], [s * (0.655 - 0.115 * v), 1.47, -0.917 - 0.081 * v, 0.002]], OBSIDIAN_INK, 6);
      }
      b.use(body);
      b.drape(
        [
          [0.116 * s, 2.119, 0.043, 0.113, 0.027, 0, 0xf0a53b, GOLD_TRIM],
          [0.299 * s, 2.119, -0.343, 0.187, 0.015, 0.16, 0xed7d26, IVORY_PEARL],
          [0.493 * s, 2.211, -0.827, 0.166, 0.034, 0.55, 0xe9611c, GOLD_TRIM],
          [0.561 * s, 2.051, -1.467, 0.211, 0.02, 0.85, 0xffb336, IVORY_PEARL],
          [0.881 * s, 1.853, -2.114, 0.032, 0.02, 1, 0xa32615, GOLD_TRIM],
        ],
        hem,
        5,
      );
      const wx = shoulder * s;
      b.joint("sunwheel" + s, "hand" + s, wx, 1.071, 0.37);
      for (const rad of [0.294, 0.376]) {
        addArcRing(b, wx, 1.071, 0.37, rad, rad < 0.32 ? 0.021 : 0.046, rad < 0.32 ? IVORY_PEARL : GOLD_TRIM, 0.5, 0, 2 * PI, 18);
      }
      for (let v = 0; v < 6; v++) {
        const a = (v * PI) / 3;
        b.sweep([[wx + 0.37 * sin(a), 1.071 + 0.37 * cos(a), 0.37, 0.056], [wx + 0.484 * sin(a + 0.31), 1.071 + 0.484 * cos(a + 0.31), 0.37, 0.002]], 0xffba38, 5, 0.57);
      }
      b.use(skull);
    }
    b.gem(0, 2.452, 0.298, 0.073, 0.151, 0.041, GOLD_TRIM, 0.42);
    b.gem(0, 2.469, 0.328, 0.046, 0.058, 0.031, 0xce392f, 0.57);
  } else if (heroIdx === 13) {
    // Lucian — Arcane Duelist (silver-crest noble hair, feathered cloak collar, runeblade rapier/scepter)
    b.use(skull);
    b.ball(0, 2.51, -0.078, 0.266, 0.215, 0.28, frostWhite, 10);
    b.ball(0, 2.748, -0.133, 0.181, 0.186, 0.171, 0xdee5ef, 9);
    b.loft(0, -0.129, [[2.636, 0.155], [2.703, 0.157]], ironSlate, 9);
    b.sweep([[-0.297, 2.699, -0.148, 0.012], [0, 2.744, -0.149, 0.03], [0.322, 2.815, -0.126, 0.039]], GOLD_TRIM, 5);
    b.sweep([[0, 2.158, 0.285, 0.061], [0, 2.072, 0.309, 0.046], [-0.052, 1.932, 0.321, 0.004]], OBSIDIAN_INK, 5);
    for (const s of SIDES) {
      b.sweep([[0.051 * s, 2.534, 0.26, 0.094], [s * 0.233, 2.51, 0.125, 0.073], [s * 0.189, 2.292, 0.183, 0.042], [s * 0.249, 2.139, 0.198, 0.003]], frostWhite, 6);
      b.sweep([[s * 0.074, 2.276, 0.296, 0.019], [s * 0.138, 2.241, 0.268, 0.011], [s * 0.168, 2.215, 0.228, 0.002]], OBSIDIAN_INK, 4);
      b.use(locks);
      for (let v = 0; v < 5; v++) {
        b.sweep([[s * 0.097, 2.696, -0.171, 0.113], [s * (0.211 - v * 0.031), 2.59, -0.523, 0.117], [s * 0.281, 2.318, -0.866 - 0.045 * v, 0.103], [s * (0.404 - 0.114 * v), 2.127, -1.203 - 0.127 * v, 0.072], [s * (0.665 - 0.138 * v), 1.706 - 0.076 * v, -1.693 - 0.097 * v, 0.005]], v % 2 ? 0xaabcc8 : 0xf6f6fd, 5);
      }
      b.use(body);
      for (let v = 0; v < 5; v++) {
        const w = 0.36 + 0.058 * v;
        const y = 2.015 - 0.062 * v;
        b.sweep([[s * 0.212, y - 0.051, -0.13, 0.04], [s * w, y + 0.116, -0.246, 0.141], [s * (w + 0.236), y + 0.283, -0.519, 0.096], [s * (w + 0.309 + 0.034 * v), y + 0.412, -0.963, 0.006]], v % 2 ? 0x224051 : OBSIDIAN_INK, 5);
        b.sweep([[s * 0.306, y + 0.029, -0.126, 0.019], [s * (w + 0.21), y + 0.239, -0.388, 0.027], [s * (w + 0.309 + 0.034 * v), y + 0.412, -0.963, 0.002]], v ? ironSlate : CYAN_FROST, 4, 0.15);
      }
      b.use(skull);
    }
    const bx = -shoulder;
    b.joint("brush", "hand-1", bx, 1.071, 0);
    b.sweep([[bx, 0.378, -0.168, 0.066], [bx, 1.071, 0, 0.074], [bx, 2.449, 0.327, 0.09]], 0x4e2b22, 9);
    for (const py of [0.398, 0.664, 1.439, 2.231, 2.343, 2.398]) {
      b.sweep([[bx, py, (py - 1.071) * 0.24, 0.094], [bx, py + 0.046, (py - 1.025) * 0.24, 0.097]], GOLD_TRIM, 8);
    }
    b.sweep([[bx, 2.451, 0.336, 0.164, frostWhite], [bx, 2.744, 0.405, 0.155, OBSIDIAN_INK], [bx, 2.975, 0.462, 0.088, ironSlate], [bx - 0.104, 3.14, 0.523, 0.003, CYAN_FROST]], OBSIDIAN_INK, 9, 0.16);
  } else if (heroIdx === 14) {
    // Aurelia — Seraphic Bard (rose-gold winged mantle, laurel crown, floating seraphic chime/harp)
    b.use(skull);
    b.ball(0, 2.47, -0.074, 0.282, 0.252, 0.31, 0xc90985, 10);
    for (let e = -3; e <= 3; e++) {
      const dx = 0.089 * e;
      b.sweep([[dx * 0.55, 2.52, 0.177, 0.063], [dx, 2.654 - 0.048 * Math.abs(e), 0.016, 0.115], [dx * 1.42, 2.891 - 0.066 * Math.abs(e), -0.358, 0.074], [dx * 1.65, 3.048 - 0.127 * Math.abs(e), -0.736, 0.001]], e % 2 ? roseGold : 0xc90985, 5, 0.2);
    }
    b.gem(0, 2.438, 0.281, 0.058, 0.118, 0.042, GOLD_TRIM, 0.25);
    for (const s of SIDES) {
      b.sweep([[0, 2.413, 0.281, 0.017], [0.186 * s, 2.456, 0.198, 0.048], [0.293 * s, 2.505, 0.05, 0.027], [0.367 * s, 2.561, -0.04, 0.002]], GOLD_TRIM, 5);
      b.sweep([[0.205 * s, 2.499, 0.148, 0.079], [0.261 * s, 2.33, 0.169, 0.075], [0.288 * s, 2.128, 0.191, 0.052], [0.401 * s, 2.04, 0.151, 0.002]], roseGold, 6);
      b.use(locks);
      for (let v = 0; v < 4; v++) {
        b.sweep([[0.087 * s, 2.547, -0.062, 0.099], [s * 0.244, 2.251, -0.229, 0.143], [s * (0.31 + 0.043 * v), 2.077, -0.523, 0.084], [s * (0.377 + 0.159 * v), 1.327 + 0.173 * v, -1.716 + v * 0.07, 0.004]], v % 2 ? roseGold : 0xc90985, 6);
      }
      b.use(body);
      for (let v = 0; v < 6; v++) {
        const py = 2.119 - 0.089 * v;
        const pz = 0.59 + 0.104 * v;
        b.sweep([[s * 0.219, py - 0.112, -0.157, 0.074], [s * 0.5, py, -0.306, 0.15], [s * 0.804, py + 0.223, -0.47, 0.112], [s * (1.238 - 0.092 * v), py + 0.516 - 0.063 * v, -pz, 0.003]], v % 2 ? roseGold : 0x9a134a, 5, 0.15);
        b.sweep([[s * 0.401, py + 0.068, -0.172, 0.023], [s * 0.803, py + 0.302, -0.422, 0.034], [s * (1.238 - 0.092 * v), py + 0.516 - 0.063 * v, -pz, 0.001]], v % 2 ? 0xff93f5 : GOLD_TRIM, 4, 0.48);
      }
      b.use(skull);
    }
    b.use(sigil);
    b.loft(-0.83, 0.57, [[1.616, 0.257], [1.712, 0.191], [1.937, 0.154], [2.046, 0.102], [2.083, 0.029]], GOLD_TRIM, 11);
    b.loft(-0.83, 0.57, [[1.656, 0.246], [1.685, 0.227]], frostWhite, 10, 0.41);
    b.ball(-0.83, 1.587, 0.57, 0.091, 0.103, 0.09, 0xffbd5d, 7, 0.74);
    addArcRing(b, -0.83, 2.104, 0.57, 0.084, 0.028, IVORY_PEARL, 0.34, 0, 2 * PI, 10);
  }
}

// ---------------------------------------------------------------------------
// Complete 15-Hero Rig Assembler (`Av`)
// ---------------------------------------------------------------------------

function compileHeroTemplate(heroIdx: number, teamIdx: 0 | 1): CompiledRigTemplate {
  const b = createRigBuilder();
  const isElara = heroIdx === 0;
  const isTheron = heroIdx === 1;
  const isLyra = heroIdx === 2;
  const isKael = heroIdx === 3;
  const isAldric = heroIdx === 4;
  const isHeavy = isTheron || isAldric || heroIdx === 8 || heroIdx === 11;
  const isSlender = isElara || isLyra || [6, 7, 10, 12, 14].includes(heroIdx);
  const skinCol = heroIdx === 10 ? 0xe6f8fd : heroIdx === 12 ? 0x8c4770 : SKIN_BASE;
  const fac = FACTION_UNIT_PALETTES[teamIdx];
  const pal = HERO_PALETTES[heroIdx] ?? HERO_PALETTES[0]!;

  const R = isTheron
    ? 1.47
    : isAldric
      ? 1.275
      : isKael
        ? 1.06
        : isLyra
          ? 0.957
          : heroIdx === 8
            ? 1.59
            : heroIdx === 9
              ? 1.16
              : heroIdx === 7
                ? 1.106
                : heroIdx === 11
                  ? 1.56
                  : heroIdx === 13
                    ? 1.087
                    : [5, 10, 12, 14].includes(heroIdx)
                      ? 0.942
                      : 1;
  const shoulder = 0.411 * R;

  const hip = b.joint("hip", -1, 0, 1.19, 0);
  const chest = b.joint("chest", hip, 0, 1.39, 0);
  const head = b.joint("head", chest, 0, 2.1, 0.045);
  const hem = b.joint("hem", chest, 0, 1.95, -0.31);
  const locks = b.joint("locks", head, 0, 2.4, -0.15);
  const sigil = b.joint("sigil", chest, -0.83, 1.84, 0.57);

  // Pelvis, torso, armored belt & buckle
  b.use(hip);
  b.loft(0, 0, [[1, 0.275 * R, 0.17], [1.12, 0.322 * R, 0.225], [1.36, 0.248 * R, 0.19]], pal.dark);
  b.use(chest);
  b.loft(0, 0, [[1.24, 0.26 * R, 0.199], [1.46, 0.235 * R, 0.188], [1.76, 0.349 * R, 0.25, 0.018], [1.91, 0.398 * R, 0.226], [2.01, 0.306 * R, 0.183], [2.082, 0.128, 0.135]], pal.coat, 10);
  b.loft(0, 0, [[1.24, 0.275 * R, 0.232], [1.27, 0.291 * R, 0.248], [1.41, 0.26 * R, 0.219], [1.44, 0.25 * R, 0.195]], pal.metal);
  for (const y of [1.27, 1.403]) {
    b.loft(0, 0, [[y, 0.288 * R, 0.249], [y + 0.031, 0.291 * R, 0.25]], pal.trim);
  }
  b.gem(0, 1.356, 0.235, 0.115, 0.138, 0.057, FORGED_GOLD, 0.1);
  b.gem(0, 1.356, 0.274, 0.068, 0.084, 0.043, fac.gem, 1.15);

  // Chest armor cuirass plates & hip tassets
  for (const s of SIDES) {
    b.sweep([[0, 1.538, 0.214, 0.021], [0.214 * s * R, 1.66, 0.218, 0.044], [0.336 * R * s, 1.768, 0.12, 0.058]], pal.trim, 5);
    b.plate(
      [
        [0, 1.64],
        [s * 0.27 * R, 1.718],
        [s * 0.345 * R, 1.93],
        [s * 0.25 * R, 1.982],
        [0, 1.898],
      ],
      0.192,
      0.117,
      pal.plate,
      pal.trim,
      isHeavy ? pal.metal : teamIdx ? fac.banner : pal.plate,
    );
    b.sweep([[0, 1.802, 0.299, 0.037], [s * 0.21 * R, 1.918, 0.274, 0.051], [s * 0.305 * R, 2.012, 0.169, 0.022]], FORGED_GOLD);
    const tassetY = isElara ? 0.52 : isHeavy ? 0.72 : 0.81;
    b.plate(
      [
        [s * 0.195 * R, 1.385],
        [s * 0.288 * R, 1.35],
        [s * 0.468 * R, tassetY + 0.12],
        [s * 0.354 * R, tassetY],
        [s * 0.19 * R, 1.15],
      ],
      0.019,
      0.151,
      teamIdx ? fac.banner : pal.plate,
      pal.trim,
      pal.metal,
    );
  }

  // Neck & flowing cape / dual scarves
  b.loft(0, 0, [[1.962, 0.21, 0.213], [2.07, 0.17, 0.178], [2.245, 0.112, 0.105]], isHeavy ? pal.metal : skinCol);
  b.use(chest);
  if (isKael || [6, 9, 12, 13].includes(heroIdx)) {
    for (const s of SIDES) {
      b.drape(
        [
          [0.11 * s, 2.044, -0.24, 0.16, 0.03, 0, pal.plate, pal.shine],
          [0.18 * s, 1.95, -0.55, 0.17, 0.02, 0.16, pal.plate, pal.trim],
          [0.27 * s, 1.91, -0.88, 0.174, 0.015, 0.45, pal.coat, pal.shine],
          [0.35 * s, 1.77, -1.25, 0.13, 0.04, 0.83, pal.plate, fac.bright],
          [0.604 * s, 1.54, -1.77 + (s > 0 ? 0.43 : 0), 0.019, 0.04, 1, fac.banner, pal.shine],
        ],
        hem,
        4,
      );
    }
    b.loft(0, 0.023, [[1.91, 0.27, 0.24], [2.054, 0.358, 0.311], [2.18, 0.277, 0.262]], pal.plate);
  } else {
    const hemY = isElara || isAldric || [5, 10, 14].includes(heroIdx) ? 0.27 : isLyra ? 0.86 : 0.73;
    b.drape(
      [
        [0, 2.007, -0.219, 0.31, 0.04, 0, fac.banner, pal.trim],
        [0, 1.84, -0.35, 0.42 * R, 0.046, 0.095, heroIdx > 4 ? pal.plate : fac.banner, pal.trim],
        [0, 1.323, -0.45, 0.39 * R, 0.075, 0.46, isTheron ? pal.coat : fac.shadow, pal.trim],
        [0, hemY + 0.145, -0.739, 0.527 * R, 0.096, 0.9, isLyra ? pal.coat : fac.banner, pal.trim],
        [0, hemY + 0.078, -0.763, 0.56 * R, 0.109, 0.965, pal.trim, pal.trim],
        [0, hemY, -0.78, 0.563 * R, 0.119, 1, fac.shadow, fac.banner],
      ],
      hem,
      12,
      buildCapeInlays(heroIdx, fac),
    );
  }

  // Chest centerpiece jewel + Elara front robe splits
  b.gem(0, 1.832, 0.286, 0.138, 0.173, 0.068, pal.trim, 0.1);
  b.gem(0, 1.832, 0.338, 0.074, 0.13, 0.039, pal.glow, 1.15);
  if (isElara) {
    for (const s of SIDES) {
      b.drape(
        [
          [0.093 * s, 1.274, 0.24, 0.124, 0.024, 0, pal.coat, pal.trim],
          [0.152 * s, 0.97, 0.245, 0.139, 0.021, 0.32, pal.plate, pal.trim],
          [0.29 * s, 0.469, 0.174, 0.15, 0.007, 0.6, fac.banner, fac.trim],
          [0.399 * s, 0.228, 0.06, 0.07, 0.05, 0.83, fac.bright, pal.trim],
        ],
        hem,
        4,
      );
    }
  }

  // Sculpted armored legs & boots (thigh -> shin -> ankle)
  for (const s of SIDES) {
    const lx = 0.174 * s * R;
    b.joint("thigh" + s, hip, lx, 1.19, 0);
    b.loft(lx, 0, [[0.64, 0.105 * R, 0.124], [0.951, 0.147 * R, 0.175], [1.157, 0.161 * R, 0.16]], pal.dark);
    b.joint("shin" + s, "thigh" + s, lx, 0.66, 0);
    b.loft(lx, 0, [[0.121, 0.086 * R, 0.112], [0.235, 0.085 * R, 0.117], [0.492, 0.125 * R, 0.148], [0.62, 0.137 * R, 0.131]], pal.metal);
    b.loft(lx, 0, [[0.512, 0.141 * R, 0.153], [0.568, 0.146 * R, 0.158]], pal.trim);
    b.gem(lx, 0.639, 0.109, 0.128 * R, 0.201, 0.091, pal.plate, 0.02);
    b.gem(lx, 0.651, 0.178, 0.053, 0.112, 0.032, pal.trim, 0.25);
    b.joint("ankle" + s, "shin" + s, lx, 0.161, 0);
    b.loft(lx, 0.053, [[0.015, 0.121 * R, 0.219, 0.021], [0.061, 0.13 * R, 0.24, 0.034], [0.149, 0.111 * R, 0.194, 0.037], [0.245, 0.093 * R, 0.13, -0.054]], pal.dark);
    b.loft(lx, 0.19, [[0.06, 0.121 * R, 0.125], [0.121, 0.109 * R, 0.113], [0.17, 0.071 * R, 0.065, -0.049]], isHeavy ? pal.plate : pal.trim);
  }

  // Sculpted arms, ornate archetype pauldrons, gauntlets & weapons
  for (const s of SIDES) {
    const ax = shoulder * s;
    b.joint("arm" + s, chest, ax, 1.91, 0);
    b.loft(ax, 0, [[1.446, 0.097 * R, 0.098 * R], [1.69, 0.115 * R, 0.126 * R], [1.944, 0.13 * R, 0.129 * R]], isSlender ? skinCol : pal.dark);
    b.loft(ax, 0, [[1.57, 0.122 * R, 0.129 * R], [1.618, 0.124 * R, 0.135 * R]], pal.trim);

    b.joint("guard" + s, chest, ax, 1.91, 0);
    const pr = isHeavy ? 0.242 : isLyra ? 0.162 : 0.193;
    b.loft(ax, 0, [[1.746, pr * R, pr * R * 0.91], [1.794, pr * 1.07 * R, pr * R], [1.949, pr * 1.072 * R, pr * R, 0, 0, teamIdx ? fac.banner : pal.plate], [2.058, pr * 0.735 * R, pr * 0.763 * R, 0, 0, teamIdx ? fac.banner : pal.plate], [2.106, 0]], pal.plate);
    b.loft(ax, 0, [[1.779, pr * 1.077 * R, pr * 1.008 * R], [1.841, pr * 1.099 * R, pr * 1.034 * R]], pal.trim);

    if (isElara) {
      for (let k = 0; k < 3; k++) {
        const dx = (0.57 - 0.085 * k) * s;
        const dz = -0.084 - k * 0.078;
        const ty = 2.34 - 0.117 * k;
        b.sweep([[ax, 1.94, dz + 0.08, 0.113, pal.metal], [ax + 0.173 * s, 2.06, dz, 0.091, pal.plate], [ax + 0.31 * s, 2.085, dz - 0.128, 0.065, ICE_BLUE], [ax + dx, ty, dz - 0.187, 0.003, SNOW_WHITE, 0.4]], ICE_BLUE, 5);
        b.sweep([[ax + 0.133 * s, 2.049, dz + 0.032, 0.023], [ax + 0.31 * s, 2.09, dz - 0.081, 0.018], [ax + dx, ty, dz - 0.187, 0.001]], GLACIER_CYAN, 4, 0.59);
      }
    } else if (isTheron) {
      for (let k = -1; k <= 1; k++) {
        const ox = ax + 0.081 * s;
        const oz = -0.174 * k;
        b.sweep([[ox - 0.175 * s, 2.06, oz, 0.09, pal.dark], [ox, 2.147, oz, 0.106, pal.plate], [ox + 0.214 * s, 2.117, oz, 0.096, pal.metal], [ox + 0.289 * s, 1.95, oz, 0.065, pal.dark]], pal.metal, 5);
        b.sweep([[ox - 0.167 * s, 2.123, oz, 0.014], [ox, 2.244, oz, 0.021], [ox + 0.198 * s, 2.204, oz, 0.013], [ox + 0.314 * s, 2.004, oz, 0.002]], EMBER_FLAME, 4, 0.72);
      }
      for (const k of [-1, 0, 1] as const) {
        const oz = k * 0.163;
        b.sweep([[ax + s * 0.051, 1.921, oz, 0.138], [ax + s * 0.193, 2.101, oz, 0.096], [ax + s * 0.395, 2.224 - 0.06 * Math.abs(k), oz, 0.009]], pal.metal, 5);
        b.sweep([[ax + s * 0.131, 2.039, oz + 0.046, 0.046], [ax + s * 0.251, 2.146, oz + 0.044, 0.021], [ax + s * 0.395, 2.224 - 0.06 * Math.abs(k), oz, 0.001]], pal.glow, 4, 1.4);
      }
    } else if (isAldric) {
      for (let k = 0; k < 4; k++) {
        const oy = 2.05 - k * 0.089;
        const oz = -0.071 - k * 0.04;
        const dx = s * (0.7 - k * 0.106);
        b.sweep([[ax, oy - 0.119, oz, 0.142, IRON_WOOD], [ax + dx * 0.42, oy + 0.031, oz - 0.061, 0.132, FORGED_GOLD], [ax + dx * 0.79, oy + 0.148, oz - 0.27, 0.076, SUN_GOLD], [ax + dx, oy + 0.365, oz - 0.402, 0.002, SNOW_WHITE]], FORGED_GOLD, 6);
        b.sweep([[ax, oy - 0.01, oz, 0.047], [ax + dx * 0.53, oy + 0.13, oz - 0.078, 0.034], [ax + dx, oy + 0.365, oz - 0.402, 0.001]], SUN_GOLD, 4, 0.21);
      }
    } else if (isLyra) {
      const fCount = s < 0 ? 4 : 2;
      for (let k = 0; k < fCount; k++) {
        const oz = 0.11 - k * 0.118;
        const oy = 1.97 - 0.018 * k;
        b.sweep([[ax, oy, oz, 0.113, pal.dark], [ax + 0.15 * s, oy + 0.079, oz - 0.032, 0.109, pal.plate], [ax + s * (0.333 + 0.039 * k), oy + 0.014, oz - 0.129, 0.004, 0xabc220]], pal.coat, 5);
        b.sweep([[ax, oy + 0.103, oz, 0.025], [ax + 0.15 * s, oy + 0.175, oz - 0.032, 0.019], [ax + s * (0.333 + 0.039 * k), oy + 0.014, oz - 0.129, 0.001]], FORGED_GOLD, 4);
      }
    } else {
      for (let k = 0; k < 2; k++) {
        const ox = ax + 0.111 * s;
        const oy = 2.073 - 0.095 * k;
        b.sweep([[ax, 1.915 - k * 0.062, -0.012, 0.131], [ox, oy, -0.068, 0.103], [ox + s * (isHeavy ? 0.26 : 0.204), oy + 0.076, -0.129, 0.002]], k ? pal.plate : pal.trim, 5);
      }
    }

    // Glowing faction crest on shoulder guard
    b.sweep([[ax, 1.91, pr * R, 0.035], [ax + pr * 0.61 * R * s, 2.01, pr * 0.49 * R, 0.041], [ax + pr * 0.68 * R * s, 2.018, -0.018, 0.037], [ax, 1.942, -pr * R, 0.022]], fac.bright, 5, 0.44);
    b.gem(ax + pr * 0.904 * R * s, 1.948, 0.017, 0.079, 0.135, 0.137, pal.trim, 0.2);
    b.gem(ax + pr * 0.975 * R * s, 1.948, 0.017, 0.074, 0.109, 0.122, fac.bright, 1.06);
    b.sweep([[ax - 0.109 * R, 1.856, pr * R * 0.851, 0.022], [ax, 1.911, pr * R, 0.039], [ax + 0.109 * R, 1.856, pr * R * 0.851, 0.022]], fac.bright, 4, 0.7);

    // Forearm & Hand + Weapons
    const elbow = b.joint("elbow" + s, "arm" + s, ax, 1.477, 0);
    b.loft(ax, 0, [[1.116, 0.091 * R, 0.094 * R], [1.23, 0.101 * R, 0.125 * R], [1.429, 0.15 * R, 0.135 * R], [1.522, 0.1 * R, 0.109 * R]], isHeavy ? pal.plate : pal.metal, 7);
    for (const y of [1.173, 1.401]) {
      b.loft(ax, 0, [[y, 0.14 * R, 0.14 * R], [y + 0.045, 0.151 * R, 0.153 * R]], y < 1.3 ? pal.trim : fac.banner, 7);
    }
    b.joint("hand" + s, elbow, ax, 1.071, 0);
    b.ball(ax, 1.071, 0, 0.107 * R, 0.136 * R, 0.106 * R, isSlender ? skinCol : pal.dark);
    b.ball(ax - s * 0.084, 1.089, 0.064, 0.052, 0.084, 0.062, isSlender ? skinCol : pal.metal, 6);

    if (isAldric && s > 0) buildPaladinShield(b, ax, 1.071, fac);
    if (isAldric && s < 0) buildPaladinHammer(b, ax, 1.071);
    if (isTheron && s < 0) buildDragonGreataxe(b, ax, 1.071);
    if (isKael) buildShadowDagger(b, ax, 1.071, s);
    if (isLyra && s > 0) buildElvenLongbow(b, ax, 1.071);
  }

  // Sculpted humanoid face for unmasked champions
  if (!isTheron && ![8, 9, 11].includes(heroIdx)) {
    b.use(head);
    const faceCol =
      heroIdx === 5
        ? 0x54b7cb
        : heroIdx === 12 || heroIdx === 10
          ? skinCol
          : isAldric
            ? 0xeeaf90
            : isKael
              ? 0xf5c4a2
              : SKIN_LIGHT;
    b.loft(0, 0.082, [[2.095, 0.066, 0.115, 0.061, 0, skinCol], [2.157, 0.163, 0.18, 0.025], [2.316, 0.223, 0.216], [2.452, 0.222, 0.212], [2.55, 0.187, 0.18], [2.606, 0.092, 0.11]], faceCol, 12, 0, 0, true);
    b.sweep([[0, 2.334, 0.28, 0.024], [0, 2.253, 0.301, 0.021], [0, 2.24, 0.296, 0.023]], skinCol, 4);
    if (isSlender) {
      b.sweep([[-0.057, 2.179, 0.269, 0.004], [0, 2.173, 0.28, 0.013], [0.057, 2.179, 0.269, 0.004]], FROST_STEEL, 4);
    }
    for (const s of SIDES) {
      b.ball(s * 0.209, 2.307, 0.065, 0.05, 0.091, 0.053, skinCol, 6);
      b.sweep([[0.038 * s, 2.338, 0.299, 0.012], [0.103 * s, 2.36, 0.283, 0.022], [0.172 * s, 2.38, 0.233, 0.007]], isKael ? EYE_DARK : BROW_DARK, 5);
      b.sweep([[0.04 * s, 2.293, 0.294, 0.007], [0.103 * s, 2.314, 0.282, 0.032], [0.158 * s, 2.326, 0.252, 0.013]], EYE_DARK);
      b.sweep([[0.053 * s, 2.295, 0.307, 0.006], [0.097 * s, 2.313, 0.298, 0.021], [0.143 * s, 2.324, 0.272, 0.005]], isAldric ? 0x709e4b : pal.glow, 6, isAldric ? 0.44 : 1.75);
    }
  }

  // Hero-specific headgear, hair, back ornaments & weapons
  if (isElara) buildElaraDetails(b, head, locks, sigil);
  else if (isLyra) buildLyraDetails(b, chest, head, locks);
  else if (isTheron) buildTheronHelm(b, head);
  else if (isKael || isAldric) buildKaelOrAldricHead(b, head, locks, isAldric);
  else if (heroIdx >= 5) {
    buildExtendedHeroDetails(b, heroIdx, { body: chest, skull: head, locks, sigil, hem, shoulder });
  }

  return b.finish();
}

// ---------------------------------------------------------------------------
// Melee & Ranged Minions (`Bv`)
// ---------------------------------------------------------------------------

function compileMinionTemplate(isRanged: boolean, teamIdx: 0 | 1): CompiledRigTemplate {
  const b = createRigBuilder();
  const fac = FACTION_UNIT_PALETTES[teamIdx];
  const hip = b.joint("hip", -1, 0, 0.535, 0);

  b.loft(0, 0, [[0.375, 0.24, 0.168], [0.595, 0.212, 0.146], [0.84, 0.256, 0.176], [0.938, 0.148, 0.115]], fac.banner, 6);
  b.loft(0, 0, [[0.55, 0.238, 0.176], [0.606, 0.229, 0.168]], MINION_IRON, 6);
  b.gem(0, 0.746, 0.18, 0.103, 0.117, 0.047, fac.bright, 1.05);
  b.loft(0, 0, [[0.79, 0.289, 0.183], [0.85, 0.306, 0.211], [0.942, 0.198, 0.168]], fac.shadow, 7);
  b.loft(0, 0, [[0.794, 0.298, 0.192], [0.825, 0.306, 0.205]], teamIdx ? 0xc68243 : 0x93b6ec, 7);
  b.gem(0, 0.589, 0.174, 0.056, 0.049, 0.032, MINION_GOLD, 0.1);

  b.joint("head", hip, 0, 0.906, 0);
  if (isRanged) {
    b.ball(0, 1.082, 0, 0.254, 0.26, 0.246, fac.banner, 7);
    b.loft(0, 0, [[1.173, 0.252, 0.24], [1.291, 0.222, 0.202, -0.027], [1.427, 0.061, 0.083, -0.17], [1.444, 0, 0, -0.252]], fac.banner, 6);
    b.loft(0, 0.063, [[0.901, 0.154, 0.132], [1.101, 0.194, 0.208], [1.198, 0.154, 0.173]], fac.shadow, 7);
    b.gem(0, 1.304, 0.161, 0.048, 0.099, 0.041, fac.gem, 0.68);
    for (const s of SIDES) {
      b.sweep([[s * 0.188, 0.917, 0.068, 0.033], [s * 0.197, 1.179, 0.137, 0.047], [0, 1.306, 0.172, 0.036]], fac.shadow, 4);
      b.sweep([[s * 0.209, 1.138, 0.134, 0.026], [s * 0.092, 1.326, 0.107, 0.021], [0, 1.428, -0.181, 0.009]], fac.trim, 4);
    }
  } else {
    b.loft(0, 0, [[0.908, 0.161, 0.178], [1.043, 0.233, 0.222], [1.173, 0.231, 0.219]], MINION_IRON, 7);
    b.loft(0, 0, [[1.094, 0.264, 0.274], [1.213, 0.239, 0.236], [1.306, 0.151, 0.138], [1.348, 0.041, 0.043]], MINION_HELM, 7);
    b.loft(0, 0, [[1.088, 0.26, 0.266], [1.129, 0.273, 0.276]], fac.trim, 7);
    if (teamIdx === 1) {
      for (const s of SIDES) {
        b.sweep([[s * 0.061, 1.291, 0.027, 0.086], [s * 0.179, 1.371, -0.017, 0.063], [s * 0.258, 1.503, -0.155, 0.007, fac.bright]], fac.banner, 5);
      }
    } else {
      b.sweep([[0, 1.185, 0.228, 0.052], [0, 1.337, 0.061, 0.089], [0, 1.426, -0.169, 0.093], [0, 1.277, -0.352, 0.011]], fac.banner, 5);
      b.sweep([[0, 1.207, 0.243, 0.021], [0, 1.395, 0.061, 0.026], [0, 1.514, -0.169, 0.021], [0, 1.277, -0.352, 0.001]], fac.bright, 4, 0.18);
    }
  }

  for (const s of SIDES) {
    b.gem(s * 0.079, 1.05, isRanged ? 0.245 : 0.19, 0.058, 0.037, 0.034, fac.gem, 0.87);
    const lx = s * 0.108;
    const thigh = b.joint("thigh" + s, hip, lx, 0.541, 0);
    b.loft(lx, 0, [[0.231, 0.075, 0.078], [0.503, 0.093, 0.104]], MINION_STEEL, 5);
    b.joint("shin" + s, thigh, lx, 0.31, 0);
    b.loft(lx, 0, [[0.019, 0.097, 0.135, 0.038], [0.126, 0.111, 0.147, 0.046], [0.182, 0.079, 0.078], [0.329, 0.102, 0.116]], MINION_IRON, 6);

    const ax = s * 0.258;
    b.joint("arm" + s, hip, ax, 0.825, 0);
    b.sweep([[ax, 0.848, 0, 0.083], [ax, 0.617, 0.031, 0.079], [ax, 0.585, 0.202, 0.084]], isRanged ? fac.banner : MINION_STEEL, 5);
    b.loft(ax, 0, [[0.758, 0.134, 0.139], [0.824, 0.145, 0.148], [0.925, 0.074, 0.081]], isRanged ? fac.banner : fac.shadow, 6);
    b.loft(ax, 0, [[0.759, 0.14, 0.147], [0.791, 0.153, 0.151]], fac.bright, 6, 0.06);
    if (s > 0 && !isRanged) {
      b.plate([[ax - 0.18, 0.819], [ax, 0.916], [ax + 0.177, 0.808], [ax + 0.159, 0.517], [ax, 0.329], [ax - 0.176, 0.522]], 0.272, 0.078, fac.banner, MINION_GOLD, fac.shadow);
      b.gem(ax, 0.646, 0.346, 0.104, 0.168, 0.038, fac.bright, 1);
    }
    if (s < 0) {
      if (isRanged) {
        b.sweep([[ax, 0.207, 0.145, 0.035], [ax, 0.886, 0.259, 0.038], [ax, 1.015, 0.29, 0.063]], MINION_GOLD, 5);
        b.gem(ax, 1.138, 0.287, 0.104, 0.191, 0.1, fac.bright, 1.56);
      } else {
        b.sweep([[ax, 0.474, 0.198, 0.061], [ax, 0.712, 0.297, 0.056]], MINION_GOLD, 5);
        b.sweep([[ax, 0.711, 0.292, 0.093], [ax, 0.828, 0.375, 0.102], [ax, 1.02, 0.538, 0.026]], fac.trim, 4, 0.22);
      }
    }
  }

  b.use(hip);
  b.plate([[-0.254, 0.846], [0.254, 0.846], [0.178, 0.369], [0, 0.284], [-0.178, 0.369]], -0.176, 0.092, fac.banner, fac.shadow, fac.banner);
  for (const s of SIDES) {
    b.sweep([[s * 0.161, 0.747, -0.228, 0.013], [0, 0.567, -0.273, 0.032], [s * 0.12, 0.518, -0.244, 0.002]], fac.trim, 4, 0.13);
  }
  return b.finish();
}

// ---------------------------------------------------------------------------
// 3 Neutral Jungle Beasts & Arcane Elder Wyrm Boss (`kv`)
// ---------------------------------------------------------------------------

function compileNeutralTemplate(kind: NeutralKindIndex): CompiledRigTemplate {
  const b = createRigBuilder();
  const palettes: readonly (readonly [number, number, number, number, number, number])[] = [
    [0x416045, 0x354155, 0x192832, 0x8b9e62, 0xf8a64b, 0xffdd5a], // 0: Elder Stag / Beast
    [0x724e46, 0x954e4d, 0x42262e, 0x794d47, 0xff5a48, 0xffde6b], // 1: Runestone Golem
    [0x605067, 0x434155, 0x212135, 0x795b43, 0x8b9e7f, 0xb4ff9f], // 2: Sylvan Sprite
    [0x374661, 0x16283a, 0x231a44, 0x496898, 0x15d195, 0xffca48], // 3: Arcane Elder Wyrm Boss
  ];
  const [cMain, cSec, cDark, cMid, cGem, cGlow] = palettes[kind]!;

  const hip = b.joint("hip", -1, 0, 1.137, -0.269);
  b.ball(0, 1.016, -0.254, 0.654, 0.57, 0.699, cSec);
  b.sweep([[0, 0.977, -0.653, 0.176], [0, 0.852, -1.057, 0.119], [0.118, 0.88, -1.26, 0.062]], cDark, 6);
  b.gem(0.12, 0.88, -1.246, 0.117, 0.156, 0.139, cGem, 0.37);

  const chest = b.joint("chest", hip, 0, 1.15, -0.234);
  b.loft(0, 0, [[0.538, 0.388, 0.456], [0.899, 0.648, 0.789], [1.398, 0.767, 0.764], [1.667, 0.532, 0.495, -0.044], [1.804, 0.221, 0.287, -0.126]], cMain, 9);
  for (let i = -1; i <= 1; i++) {
    const x = i * 0.271;
    b.sweep([[x, 1.395, -0.175, 0.232, cSec], [x * 1.314, 1.811, -0.299, 0.197, cMid], [x * 1.6, 2.124 - Math.abs(i) * 0.164, -0.454, 0.119, cGem, 0.44], [x * 1.788, 2.455 - Math.abs(i) * 0.206, -0.636, 0.005, cGlow, 1]], cDark, 5);
  }

  const head = b.joint("head", chest, 0, 1.408, 0.547);
  b.loft(0, 0.747, [[0.772, 0.216, 0.145, 0.206], [1.048, 0.449, 0.357, 0.074], [1.452, 0.51, 0.358], [1.693, 0.312, 0.219, -0.058]], cSec);
  b.loft(0, 1.085, [[0.879, 0.214, 0.154], [1.104, 0.317, 0.196], [1.28, 0.248, 0.128]], cDark, 6);
  b.gem(0, 1.516, 1.057, 0.142, 0.218, 0.083, cGem, 1.38);

  const jaw = b.joint("jaw", head, 0, 1, 0.834);
  b.ball(0, 0.872, 1.003, 0.314, 0.147, 0.278, cDark, 7);

  for (const s of SIDES) {
    b.use(jaw);
    b.sweep([[s * 0.208, 0.799, 1.127, 0.098], [s * 0.294, 0.966, 1.276, 0.067], [s * 0.262, 1.131, 1.296, 0]], 0xffeece);
    b.use(head);
    b.gem(s * 0.257, 1.318, 1.032, 0.128, 0.075, 0.111, cGlow, 1.74);
    b.sweep([[s * 0.118, 1.332, 1.098, 0.088], [s * 0.359, 1.441, 1.031, 0.123], [s * 0.555, 1.566, 0.711, 0.058]], cMain, 5);
    b.sweep([[s * 0.363, 1.359, 0.818, 0.217, cDark], [s * 0.544, 1.593, 0.71, 0.167, cSec], [s * 0.671, 1.785, 0.547, 0.081, cMid], [s * 0.626, 1.986, 0.28, 0, cGem]], cSec, 6);

    if (kind === 3) {
      // Arcane Elder Wyrm Boss horns, crest spikes & arcane wing ribs
      for (let w = -1; w <= 1; w++) {
        const y = 0.447 - w * 0.25;
        b.sweep([[s * 0.31, 1.36, y, 0.143], [s * 0.689, 1.844, y, 0.155, cMid], [s * (0.963 - w * 0.065), 2.24 - w * 0.21, y - 0.352, 0.088, cGem], [s * 0.823, 2.655 - w * 0.26, y - 0.496, 0.002, cGlow]], cMain, 7);
        b.sweep([[s * 0.321, 1.08, y, 0.064], [s * 0.481, 0.809, y + 0.25, 0.047], [s * 0.412, 0.653, y + 0.29, 0.004]], cGem, 6, 1.1);
      }
      b.sweep([[s * 0.17, 1.326, 1.094, 0.035], [s * 0.485, 1.476, 0.939, 0.064], [s * 0.938, 1.82, 0.549, 0.102], [s * 1.264, 2.398, 0.27, 0.002]], MINION_GOLD, 6, 0.46);
    } else if (kind === 1) {
      b.plate([[s * 0.46, 1.645], [s * 0.788, 1.804], [s * 1.204, 1.44], [s * 0.977, 0.891], [s * 0.619, 1.105]], 0.792, 0.15, cSec, 0xf7b360, cDark);
    } else if (kind === 2) {
      for (let w = 0; w < 3; w++) {
        b.sweep([[s * 0.293, 1.39, 0.478, 0.125], [s * 0.68, 1.51, -0.186, 0.102], [s * (1.15 - w * 0.165), 1.874 - w * 0.221, -0.74, 0.057], [s * (1.08 - w * 0.149), 2 - w * 0.135, -1.45, 0.004]], cGem, 5, 0.68);
      }
    }

    const ax = s * 0.573;
    const arm = b.joint("arm" + s, chest, ax, 1.353, 0.292);
    b.loft(ax, 0.296, [[0.616, 0.226, 0.23, 0.095], [1.091, 0.35, 0.344], [1.49, 0.343, 0.346], [1.722, 0.129, 0.127]], cMain, 7);
    for (const w of SIDES) {
      b.sweep([[ax, 1.354, 0.284 + 0.16 * w, 0.164], [ax * 1.414, 1.593, 0.32 + 0.169 * w, 0.128, cMid], [ax * 1.64, 1.919, 0.272 + 0.209 * w, 0.002, cGem, 0.37]], cSec, 5);
    }
    b.joint("elbow" + s, arm, ax, 0.791, 0.439);
    b.loft(ax, 0.489, [[0.048, 0.28, 0.32, 0.1], [0.31, 0.316, 0.318, 0.062], [0.659, 0.278, 0.293], [0.941, 0.199, 0.218]], cSec, 7);
    b.loft(ax, 0.521, [[0.354, 0.327, 0.324], [0.419, 0.319, 0.321]], cGem, 7, 0.6);
    for (let w = -1; w <= 1; w++) {
      b.sweep([[ax + w * 0.159, 0.158, 0.724, 0.091], [ax + w * 0.18, 0.035, 0.992, 0]], 0xdcc6b2, 5);
    }
    const thigh = b.joint("thigh" + s, hip, s * 0.381, 0.991, -0.535);
    b.ball(s * 0.381, 0.789, -0.491, 0.306, 0.423, 0.298, cMain, 7);
    b.joint("shin" + s, thigh, s * 0.381, 0.541, -0.522);
    b.loft(s * 0.381, -0.524, [[0.039, 0.26, 0.26, 0.038], [0.238, 0.194, 0.232], [0.419, 0.178, 0.162, -0.123], [0.667, 0.196, 0.21]], cDark, 7);
  }
  return b.finish();
}

// ---------------------------------------------------------------------------
// Wards & Runesmith Turrets (`Hv`) + Forest Guardian (`Vv`)
// ---------------------------------------------------------------------------

function compileWardOrTurretTemplate(isWard: boolean, wardVariant: 0 | 1, teamIdx: 0 | 1): CompiledRigTemplate {
  const b = createRigBuilder();
  const fac = FACTION_UNIT_PALETTES[teamIdx];
  const hipY = isWard ? 0.91 : 0.84;
  const eyeCol = isWard ? (wardVariant === 0 ? 0xffdd77 : 0x77e1ff) : 0xff8932;
  const hip = b.joint("hip", -1, 0, hipY, 0);

  if (isWard) {
    b.loft(0, 0, [[0, 0.287], [0.205, 0.148], [0.46, 0.057], [0.761, 0.083], [0.851, 0.143]], MINION_STEEL, 7);
    for (const y of [0.13, 0.304, 0.581, 0.762]) {
      b.loft(0, 0, [[y, 0.162], [y + 0.051, 0.161]], MINION_GOLD, 7);
    }
    for (const s of SIDES) {
      b.sweep([[0, 0.468, 0, 0.066], [s * 0.226, 0.676, 0, 0.049], [s * 0.361, 1.158, 0, 0.029], [s * 0.275, 1.32, 0, 0.006]], fac.banner, 5);
      b.gem(s * 0.214, 0.749, 0, 0.069, 0.168, 0.059, fac.gem, 1);
    }
    b.joint("head", hip, 0, 1.084, 0);
    b.ball(0, 1.107, 0, 0.225, 0.219, 0.225, eyeCol, 8, 1.02);
    for (const s of SIDES) {
      b.gem(0, 1.119, 0.21 * s, 0.062, 0.158, 0.061, MINION_IRON, 0.14);
    }
    if (wardVariant === 1) {
      for (const s of SIDES) {
        b.sweep([[0, 1.28, 0, 0.046], [s * 0.162, 1.409, 0, 0.039], [s * 0.146, 1.562, 0, 0.001]], eyeCol, 5, 0.93);
      }
    }
  } else {
    b.loft(0, 0, [[0.093, 0.367], [0.358, 0.407], [0.613, 0.312], [0.771, 0.251]], MINION_STEEL, 8);
    for (const sx of SIDES) {
      for (const sz of SIDES) {
        b.sweep([[sx * 0.148, 0.49, sz * 0.148, 0.123], [sx * 0.379, 0.379, sz * 0.379, 0.11], [sx * 0.474, 0.076, sz * 0.474, 0.084]], MINION_GOLD, 5);
        b.gem(sx * 0.379, 0.367, sz * 0.379, 0.09, 0.106, 0.12, fac.gem, 0.92);
      }
    }
    for (const y of [0.392, 0.561]) {
      b.loft(0, 0, [[y, 0.428], [y + 0.091, 0.416]], fac.banner, 10);
    }
    b.joint("head", hip, 0, 0.849, 0);
    b.ball(0, 0.939, 0, 0.441, 0.443, 0.441, 0xac624a, 10);
    for (const s of SIDES) {
      b.sweep([[0.182 * s, 0.932, 0.045, 0.151], [0.222 * s, 0.992, 0.633, 0.127]], MINION_STEEL, 8);
      b.sweep([[0.222 * s, 0.989, 0.544, 0.164], [0.222 * s, 0.992, 0.695, 0.16]], MINION_GOLD, 8);
      b.gem(0.218 * s, 0.991, 0.691, 0.09, 0.102, 0.063, eyeCol, 1.67);
    }
    b.loft(0, 0, [[1.06, 0.481], [1.183, 0.477], [1.292, 0.311], [1.369, 0.101]], fac.banner, 10);
    b.gem(0, 1.377, 0, 0.183, 0.255, 0.184, eyeCol, 1.48);
  }
  return b.finish();
}

function compileGuardianTemplate(teamIdx: 0 | 1): CompiledRigTemplate {
  const b = createRigBuilder();
  const fac = FACTION_UNIT_PALETTES[teamIdx];
  const bark = 0x5b3926;
  const moss = 0x5f883e;
  const hip = b.joint("hip", -1, 0, 0.535, 0);
  b.loft(0, 0, [[0.313, 0.16, 0.178], [0.55, 0.252, 0.226], [0.991, 0.312, 0.273], [1.238, 0.23, 0.191]], bark, 7);
  b.gem(0, 0.718, 0.248, 0.14, 0.235, 0.081, fac.gem, 1.34);
  b.joint("head", hip, 0, 1.062, 0);
  b.ball(0, 1.155, 0, 0.298, 0.26, 0.301, moss, 8);
  for (const s of SIDES) {
    b.sweep([[s * 0.08, 1.32, 0, 0.081], [s * 0.293, 1.457, -0.058, 0.066], [s * 0.446, 1.756, -0.14, 0.013]], bark, 5);
    b.gem(s * 0.376, 1.481, 0.008, 0.21, 0.127, 0.132, 0x94b360, 0.1);
    b.gem(s * 0.119, 1.179, 0.272, 0.077, 0.048, 0.04, 0xeaf956, 1.4);
  }
  for (const s of SIDES) {
    const lx = s * 0.14;
    const thigh = b.joint("thigh" + s, hip, lx, 0.541, 0);
    b.loft(lx, 0, [[0.261, 0.097], [0.53, 0.125]], bark, 6);
    b.joint("shin" + s, thigh, lx, 0.31, 0);
    b.loft(lx, 0, [[0.016, 0.155, 0.186, 0.042], [0.311, 0.109, 0.106]], 0x443026, 6);
    b.joint("arm" + s, hip, s * 0.33, 0.938, 0);
    b.sweep([[s * 0.283, 1.05, 0, 0.147], [s * 0.416, 0.799, 0.049, 0.114], [s * 0.489, 0.507, 0.181, 0.147]], bark, 6);
    b.ball(s * 0.314, 1.049, -0.03, 0.231, 0.19, 0.216, moss, 7);
    b.sweep([[s * 0.264, 1.118, 0, 0.131], [s * 0.496, 1.206, 0, 0.113], [s * 0.68, 1.338, -0.191, 0.019]], 0x97ae51, 5);
    b.gem(s * 0.455, 0.818, 0.104, 0.139, 0.088, 0.105, fac.bright, 0.58);
  }
  return b.finish();
}

// ---------------------------------------------------------------------------
// Model Library Facade (Caches Compiled Geometries Across Matches)
// ---------------------------------------------------------------------------

export interface HeroModelLibrary {
  createHeroInstance(heroIndex: number, team: TeamId, castShadows: boolean): InstantiatedRig;
  createMinionInstance(kind: "creep" | "ranged" | "turret" | "guardian", team: TeamId, castShadows: boolean): InstantiatedRig;
  createNeutralInstance(neutralKind: NeutralKindIndex, castShadows: boolean): InstantiatedRig;
  createWardInstance(wardKind: "ward_obs" | "ward_sentry", team: TeamId, castShadows: boolean): InstantiatedRig;
  createRuneMesh(colorHex: string): THREE.Group;
  updateRuneColor(group: THREE.Group, colorHex: string): void;
  disposeRuneInstance(group: THREE.Group): void;
  dispose(): void;
}

export function createHeroModelLibrary(): HeroModelLibrary {
  const cache = new Map<string, CompiledRigTemplate>();
  let sharedRuneOctGeo: THREE.OctahedronGeometry | null = null;
  let sharedRuneRingGeo: THREE.TorusGeometry | null = null;
  const runeMats = new Set<THREE.Material>();

  const getOrBuild = (key: string, factory: () => CompiledRigTemplate): CompiledRigTemplate => {
    let tpl = cache.get(key);
    if (!tpl) {
      tpl = factory();
      cache.set(key, tpl);
    }
    return tpl;
  };

  const toTeamIdx = (team: TeamId): 0 | 1 => (team === "vermilion" ? 1 : 0);

  return {
    createHeroInstance(heroIndex, team, castShadows): InstantiatedRig {
      const idx = ((heroIndex % 15) + 15) % 15;
      const ti = toTeamIdx(team);
      const key = `hero:${idx}:${ti}`;
      const tpl = getOrBuild(key, () => compileHeroTemplate(idx, ti));
      return instantiateRig(tpl, key, castShadows);
    },

    createMinionInstance(kind, team, castShadows): InstantiatedRig {
      const ti = toTeamIdx(team);
      if (kind === "turret") {
        const key = `turret:0:${ti}`;
        const tpl = getOrBuild(key, () => compileWardOrTurretTemplate(false, 0, ti));
        return instantiateRig(tpl, key, castShadows);
      }
      if (kind === "guardian") {
        const key = `guardian:0:${ti}`;
        const tpl = getOrBuild(key, () => compileGuardianTemplate(ti));
        return instantiateRig(tpl, key, castShadows);
      }
      const isRanged = kind === "ranged";
      const key = `${isRanged ? "ranged" : "creep"}:0:${ti}`;
      const tpl = getOrBuild(key, () => compileMinionTemplate(isRanged, ti));
      return instantiateRig(tpl, key, castShadows);
    },

    createNeutralInstance(neutralKind, castShadows): InstantiatedRig {
      const key = `beast:${neutralKind}:2`;
      const tpl = getOrBuild(key, () => compileNeutralTemplate(neutralKind));
      return instantiateRig(tpl, key, castShadows);
    },

    createWardInstance(wardKind, team, castShadows): InstantiatedRig {
      const ti = toTeamIdx(team);
      const variant: 0 | 1 = wardKind === "ward_sentry" ? 1 : 0;
      const key = `ward:${variant}:${ti}`;
      const tpl = getOrBuild(key, () => compileWardOrTurretTemplate(true, variant, ti));
      return instantiateRig(tpl, key, castShadows);
    },

    createRuneMesh(colorHex): THREE.Group {
      const g = new THREE.Group();
      if (!sharedRuneOctGeo) {
        sharedRuneOctGeo = new THREE.OctahedronGeometry(0.46, 0);
      }
      if (!sharedRuneRingGeo) {
        sharedRuneRingGeo = new THREE.TorusGeometry(0.68, 0.045, 8, 24);
        sharedRuneRingGeo.rotateX(PI / 2);
      }
      const col = new THREE.Color(colorHex);
      const crystalMat = new THREE.MeshPhongMaterial({
        color: col,
        emissive: col.clone().multiplyScalar(0.55),
        shininess: 90,
        flatShading: true,
      });
      const ringMat = new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.72,
        toneMapped: false,
      });
      runeMats.add(crystalMat);
      runeMats.add(ringMat);

      const crystal = new THREE.Mesh(sharedRuneOctGeo, crystalMat);
      crystal.name = "runeCrystal";
      crystal.scale.set(0.85, 1.38, 0.85);
      crystal.position.y = 1.05;

      const ring = new THREE.Mesh(sharedRuneRingGeo, ringMat);
      ring.name = "runeRing";
      ring.position.y = 0.25;

      g.add(crystal, ring);
      return g;
    },

    updateRuneColor(group: THREE.Group, colorHex: string): void {
      const col = new THREE.Color(colorHex);
      const crystal = group.getObjectByName("runeCrystal") as THREE.Mesh | undefined;
      if (crystal && crystal.material instanceof THREE.MeshPhongMaterial) {
        crystal.material.color.copy(col);
        crystal.material.emissive.copy(col).multiplyScalar(0.55);
      }
      const ring = group.getObjectByName("runeRing") as THREE.Mesh | undefined;
      if (ring && ring.material instanceof THREE.MeshBasicMaterial) {
        ring.material.color.copy(col);
      }
    },

    disposeRuneInstance(group: THREE.Group): void {
      const crystal = group.getObjectByName("runeCrystal") as THREE.Mesh | undefined;
      if (crystal && crystal.material instanceof THREE.Material) {
        crystal.material.dispose();
        runeMats.delete(crystal.material);
      }
      const ring = group.getObjectByName("runeRing") as THREE.Mesh | undefined;
      if (ring && ring.material instanceof THREE.Material) {
        ring.material.dispose();
        runeMats.delete(ring.material);
      }
    },

    dispose(): void {
      for (const tpl of cache.values()) {
        tpl.geo.dispose();
      }
      cache.clear();
      sharedRuneOctGeo?.dispose();
      sharedRuneOctGeo = null;
      sharedRuneRingGeo?.dispose();
      sharedRuneRingGeo = null;
      for (const mat of runeMats) mat.dispose();
      runeMats.clear();
    },
  };
}
