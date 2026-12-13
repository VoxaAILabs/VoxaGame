/**
 * Runespire Vale (圣符峡谷) — 15 Western Dark High-Fantasy Hero Models & World Units
 *
 * Builds shared, cached ProceduralRigBuilder SkinnedMesh blueprints for:
 * - All 15 Western high-fantasy champions (distinct armor, headgear, drapes, sigils, weapons)
 * - Western ironclad melee footmen & arcane crossbow/bow ranged minions
 * - 3 Jungle Neutral species (Elder Stag, Runestone Golem, Sylvan Sprite)
 * - Arcane Elder Wyrm Boss (spread dragon wings, curved horns, articulated tail, glowing chest core)
 * - Runesmith ballista turret, woodland treant guardian, observer/sentry wards, and 6 river runes
 */

import * as THREE from "three";
import { HEROES } from "../data/heroes.ts";
import { NEUTRAL_CREEPS } from "../data/map-topology.ts";
import type {
  HeroDef,
  NeutralKindIndex,
  RuneKind,
  TeamId,
} from "../types.ts";
import {
  instantiateRig,
  ProceduralRigBuilder,
  type BuiltRigBlueprint,
  type InstantiatedRig,
} from "./procedural-rig.ts";

export interface HeroModelLibrary {
  createHeroInstance(heroIndex: number, team: TeamId, enableShadow: boolean): InstantiatedRig;
  createMinionInstance(kind: "creep" | "ranged" | "turret" | "guardian", team: TeamId, enableShadow: boolean): InstantiatedRig;
  createNeutralInstance(neutralKind: NeutralKindIndex, enableShadow: boolean): InstantiatedRig;
  createWardMesh(wardKind: "ward_obs" | "ward_sentry", team: TeamId): THREE.Group;
  createRuneMesh(kind: RuneKind, colorHex: string): THREE.Group;
  dispose(): void;
}

const SKIN_TONE = "#d8b498";
const IRON_DARK = "#2c333d";
const IRON_BRIGHT = "#7c8899";

/**
 * Sets up the standard 19-21 bone humanoid hierarchy scaled by hero proportions.
 */
function setupHumanoidSkeleton(
  b: ProceduralRigBuilder,
  bodyScale: number,
  shoulderWidthScale: number,
  includeSigil: boolean,
): { s: number; sx: number; thighX: number; hemIdx: number } {
  const s = bodyScale;
  const sx = Math.max(0.32, shoulderWidthScale * 0.92);
  const thighX = 0.174 * Math.min(1.38, s);

  b.joint("hip", null, 0, 1.19, 0);
  b.joint("chest", "hip", 0, 1.39, 0);
  b.joint("head", "chest", 0, 2.1, 0.045);
  b.joint("locks", "head", 0, 2.38, -0.14);
  const hemIdx = b.joint("hem", "chest", 0, 1.92, -0.28);
  if (includeSigil) {
    b.joint("sigil", "chest", -0.82, 1.86, 0.52);
  }

  for (const side of [-1, 1] as const) {
    const tag = side < 0 ? "-1" : "1";
    b.joint(`arm${tag}`, "chest", side * sx, 1.91, 0);
    b.joint(`elbow${tag}`, `arm${tag}`, side * sx, 1.477, 0);
    b.joint(`hand${tag}`, `elbow${tag}`, side * sx, 1.071, 0);
    b.joint(`guard${tag}`, "chest", side * sx, 1.91, 0);

    b.joint(`thigh${tag}`, "hip", side * thighX, 1.19, 0);
    b.joint(`shin${tag}`, `thigh${tag}`, side * thighX, 0.66, 0);
    b.joint(`ankle${tag}`, `shin${tag}`, side * thighX, 0.161, 0);
  }
  b.joint("weapon", "hand1", sx, 1.071, 0.06);

  return { s, sx, thighX, hemIdx };
}

function buildHumanoidCoreBody(
  b: ProceduralRigBuilder,
  sx: number,
  thighX: number,
  darkCloth: string,
  coat: string,
  plate: string,
  trim: string,
  glow: string,
  bulkyFactor: number,
): void {
  const wScale = 0.88 + 0.24 * bulkyFactor;

  // Pelvis & fauld skirt
  b.useBone("hip");
  b.setPolish(0.28);
  b.loft(
    0,
    0,
    [
      { y: 1.04, rx: 0.25 * wScale, rz: 0.2 * wScale, color: darkCloth },
      { y: 1.18, rx: 0.27 * wScale, rz: 0.22 * wScale, color: coat },
      { y: 1.32, rx: 0.24 * wScale, rz: 0.19 * wScale, color: trim },
    ],
    coat,
    8,
  );
  // Belt buckle emblem
  b.setPolish(0.85);
  b.gem(0, 1.28, 0.22 * wScale, 0.065, 0.075, 0.04, trim, 0.35);

  // Armored chest & gorget
  b.useBone("chest");
  b.setPolish(0.68);
  b.loft(
    0,
    0,
    [
      { y: 1.31, rx: 0.24 * wScale, rz: 0.19 * wScale, color: coat },
      { y: 1.56, rx: 0.31 * wScale, rz: 0.24 * wScale, color: plate },
      { y: 1.84, rx: 0.37 * wScale, rz: 0.26 * wScale, color: plate },
      { y: 1.98, rx: 0.22 * wScale, rz: 0.18 * wScale, color: trim },
    ],
    plate,
    8,
  );
  // Chest arcane crest gem
  b.setPolish(0.92);
  b.gem(0, 1.72, 0.25 * wScale, 0.075, 0.1, 0.045, glow, 0.72);

  // Head & sculpted jaw/eyes
  b.useBone("head");
  b.setPolish(0.18);
  b.ball(0, 2.22, 0.04, 0.175, 0.205, 0.185, SKIN_TONE, 8);
  // Glowing hero eyes for dark-fantasy clarity
  b.gem(-0.06, 2.24, 0.19, 0.024, 0.016, 0.02, glow, 0.85);
  b.gem(0.06, 2.24, 0.19, 0.024, 0.016, 0.02, glow, 0.85);

  // Legs (thighs, greaves, armored boots)
  for (const side of [-1, 1] as const) {
    const tag = side < 0 ? "-1" : "1";
    const lx = side * thighX;

    b.useBone(`thigh${tag}`);
    b.setPolish(0.32);
    b.loft(
      lx,
      0,
      [
        { y: 0.68, rx: 0.095 * wScale, rz: 0.105 * wScale, color: darkCloth },
        { y: 0.94, rx: 0.12 * wScale, rz: 0.125 * wScale, color: darkCloth },
        { y: 1.18, rx: 0.13 * wScale, rz: 0.13 * wScale, color: coat },
      ],
      darkCloth,
      7,
    );

    b.useBone(`shin${tag}`);
    b.setPolish(0.7);
    b.loft(
      lx,
      0,
      [
        { y: 0.18, rx: 0.078 * wScale, rz: 0.085 * wScale, color: plate },
        { y: 0.44, rx: 0.098 * wScale, rz: 0.105 * wScale, color: plate },
        { y: 0.68, rx: 0.11 * wScale, rz: 0.115 * wScale, color: trim },
      ],
      plate,
      7,
    );

    b.useBone(`ankle${tag}`);
    b.setPolish(0.62);
    b.loft(
      lx,
      0.06,
      [
        { y: 0.02, rx: 0.092 * wScale, rz: 0.165 * wScale, color: IRON_DARK },
        { y: 0.12, rx: 0.085 * wScale, rz: 0.135 * wScale, color: plate },
        { y: 0.2, rx: 0.075 * wScale, rz: 0.09 * wScale, color: trim },
      ],
      IRON_DARK,
      7,
    );

    // Pauldron guard
    b.useBone(`guard${tag}`);
    b.setPolish(0.82);
    b.ball(side * (sx + 0.03), 1.94, 0, 0.17 * wScale, 0.14 * wScale, 0.18 * wScale, plate, 7);
    b.gem(side * (sx + 0.12), 1.96, 0.08, 0.04, 0.05, 0.04, trim, 0.45);

    // Upper arm, forearm, gauntlet
    b.useBone(`arm${tag}`);
    b.setPolish(0.42);
    b.loft(
      side * sx,
      0,
      [
        { y: 1.48, rx: 0.078 * wScale, rz: 0.08 * wScale, color: darkCloth },
        { y: 1.72, rx: 0.095 * wScale, rz: 0.098 * wScale, color: coat },
        { y: 1.9, rx: 0.105 * wScale, rz: 0.105 * wScale, color: plate },
      ],
      coat,
      7,
    );

    b.useBone(`elbow${tag}`);
    b.setPolish(0.75);
    b.loft(
      side * sx,
      0,
      [
        { y: 1.08, rx: 0.072 * wScale, rz: 0.075 * wScale, color: plate },
        { y: 1.28, rx: 0.086 * wScale, rz: 0.088 * wScale, color: plate },
        { y: 1.48, rx: 0.084 * wScale, rz: 0.086 * wScale, color: trim },
      ],
      plate,
      7,
    );

    b.useBone(`hand${tag}`);
    b.setPolish(0.65);
    b.ball(side * sx, 1.03, 0.02, 0.072 * wScale, 0.075 * wScale, 0.08 * wScale, trim, 6);
  }
}

function buildHeroHeadgear(b: ProceduralRigBuilder, hero: HeroDef): void {
  const v = hero.visual;
  const h = v.rig.headgear;
  b.useBone("head");
  b.setPolish(0.84);

  switch (h) {
    case "frost_archmage_circlet":
      b.loft(0, 0.04, [
        { y: 2.34, rx: 0.19, rz: 0.2, color: v.trimHex },
        { y: 2.46, rx: 0.21, rz: 0.21, color: v.plateHex },
      ], v.trimHex, 8, 0.25);
      b.gem(0, 2.5, 0.21, 0.06, 0.11, 0.04, v.glowHex, 0.9);
      b.useBone("locks");
      b.loft(0, -0.14, [
        { y: 1.92, rx: 0.16, rz: 0.08, color: v.plateHex },
        { y: 2.26, rx: 0.19, rz: 0.13, color: v.secondaryColor },
        { y: 2.42, rx: 0.16, rz: 0.14, color: v.secondaryColor },
      ], v.secondaryColor, 7);
      break;

    case "drake_horned_helm":
      b.loft(0, 0.04, [
        { y: 2.12, rx: 0.22, rz: 0.23, color: v.plateHex },
        { y: 2.42, rx: 0.21, rz: 0.22, color: v.darkClothHex },
        { y: 2.56, rx: 0.09, rz: 0.11, color: v.trimHex },
      ], v.plateHex, 8);
      for (const side of [-1, 1] as const) {
        b.sweep([
          { x: side * 0.18, y: 2.36, z: 0.04, r: 0.065, color: v.trimHex },
          { x: side * 0.36, y: 2.52, z: -0.02, r: 0.048, color: v.accentColor },
          { x: side * 0.44, y: 2.78, z: 0.1, r: 0.018, color: v.glowHex, glimmer: 0.75 },
        ], v.trimHex, 6);
      }
      break;

    case "emerald_ranger_hood":
      b.setPolish(0.24);
      b.loft(0, 0.01, [
        { y: 2.04, rx: 0.23, rz: 0.24, color: v.coatHex },
        { y: 2.36, rx: 0.22, rz: 0.25, color: v.coatHex },
        { y: 2.58, rx: 0.06, rz: 0.14, dz: -0.16, color: v.darkClothHex },
      ], v.coatHex, 8);
      b.gem(0, 2.38, 0.24, 0.045, 0.06, 0.03, v.glowHex, 0.7);
      break;

    case "nightblade_cowl_mask":
      b.setPolish(0.28);
      b.loft(0, 0.02, [
        { y: 2.08, rx: 0.21, rz: 0.22, color: v.darkClothHex },
        { y: 2.36, rx: 0.21, rz: 0.23, color: v.coatHex },
        { y: 2.54, rx: 0.07, rz: 0.12, dz: -0.14, color: v.darkClothHex },
      ], v.darkClothHex, 8);
      b.plate([[-0.14, 0], [0, -0.06], [0.14, 0], [0.11, 0.08], [-0.11, 0.08]], 0.2, 0.04, v.plateHex, v.trimHex, 0.2, 0, 2.16);
      break;

    case "dawn_winged_helm":
      b.loft(0, 0.04, [
        { y: 2.08, rx: 0.22, rz: 0.23, color: v.plateHex },
        { y: 2.4, rx: 0.21, rz: 0.22, color: v.plateHex },
        { y: 2.54, rx: 0.08, rz: 0.12, color: v.trimHex },
      ], v.plateHex, 8);
      for (const side of [-1, 1] as const) {
        b.plate(
          [[0, 0], [side * 0.26, 0.18], [side * 0.34, 0.34], [side * 0.12, 0.26]],
          -0.02,
          0.035,
          v.trimHex,
          v.glowHex,
          0.55,
          side * 0.18,
          2.28,
        );
      }
      break;

    case "oceanic_coral_tiara":
      for (const side of [-1, 0, 1] as const) {
        b.sweep([
          { x: side * 0.11, y: 2.36, z: 0.12, r: 0.028, color: v.trimHex },
          { x: side * 0.2, y: 2.56 + (side === 0 ? 0.12 : 0), z: 0.16, r: 0.015, color: v.glowHex, glimmer: 0.8 },
        ], v.glowHex, 5);
      }
      b.gem(0, 2.44, 0.22, 0.055, 0.075, 0.04, v.glowHex, 0.9);
      break;

    case "dragoon_plumed_helm":
      b.loft(0, 0.04, [
        { y: 2.08, rx: 0.21, rz: 0.22, color: IRON_BRIGHT },
        { y: 2.4, rx: 0.2, rz: 0.22, color: v.plateHex },
        { y: 2.56, rx: 0.07, rz: 0.12, color: v.trimHex },
      ], v.plateHex, 8);
      b.useBone("locks");
      b.sweep([
        { x: 0, y: 2.56, z: 0.02, r: 0.065, color: v.primaryColor },
        { x: 0, y: 2.66, z: -0.22, r: 0.085, color: v.primaryColor },
        { x: 0, y: 2.28, z: -0.44, r: 0.045, color: v.glowHex, glimmer: 0.4 },
      ], v.primaryColor, 6);
      break;

    case "runesmith_brass_goggles":
      b.loft(0, 0.04, [
        { y: 2.32, rx: 0.2, rz: 0.21, color: v.coatHex },
        { y: 2.48, rx: 0.18, rz: 0.19, color: v.plateHex },
      ], v.plateHex, 8);
      for (const side of [-1, 1] as const) {
        b.ball(side * 0.085, 2.27, 0.21, 0.062, 0.062, 0.045, v.trimHex, 7);
        b.gem(side * 0.085, 2.27, 0.245, 0.042, 0.042, 0.025, v.accentColor, 0.9);
      }
      break;

    case "archdruid_antler_crown":
      b.loft(0, 0.04, [
        { y: 2.28, rx: 0.2, rz: 0.21, color: v.secondaryColor },
        { y: 2.48, rx: 0.19, rz: 0.19, color: v.plateHex },
      ], v.secondaryColor, 7);
      for (const side of [-1, 1] as const) {
        b.sweep([
          { x: side * 0.15, y: 2.42, z: 0.02, r: 0.045, color: v.trimHex },
          { x: side * 0.36, y: 2.72, z: -0.02, r: 0.032, color: v.trimHex },
          { x: side * 0.52, y: 3.02, z: 0.08, r: 0.016, color: v.glowHex, glimmer: 0.7 },
        ], v.trimHex, 5);
        b.sweep([
          { x: side * 0.32, y: 2.66, z: -0.01, r: 0.026, color: v.trimHex },
          { x: side * 0.28, y: 2.94, z: 0.12, r: 0.014, color: v.glowHex, glimmer: 0.7 },
        ], v.trimHex, 5);
      }
      break;

    case "stormlord_horned_crown":
      b.loft(0, 0.04, [
        { y: 2.34, rx: 0.2, rz: 0.2, color: v.plateHex },
        { y: 2.52, rx: 0.24, rz: 0.22, color: v.trimHex },
      ], v.plateHex, 6, 0.35);
      for (const side of [-1, 1] as const) {
        b.sweep([
          { x: side * 0.16, y: 2.42, z: 0.04, r: 0.04, color: v.trimHex },
          { x: side * 0.3, y: 2.74, z: 0.02, r: 0.02, color: v.glowHex, glimmer: 0.95 },
        ], v.glowHex, 5);
      }
      break;

    case "astral_halo_diadem":
      b.gem(0, 2.46, 0.2, 0.06, 0.09, 0.03, v.trimHex, 0.7);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        b.gem(Math.cos(a) * 0.34, 2.48 + Math.sin(a) * 0.34, -0.14, 0.035, 0.035, 0.025, v.glowHex, 0.9);
      }
      break;

    case "runeforged_iron_visor":
      b.loft(0, 0.04, [
        { y: 2.06, rx: 0.25, rz: 0.25, color: v.plateHex },
        { y: 2.42, rx: 0.24, rz: 0.24, color: IRON_DARK },
        { y: 2.58, rx: 0.16, rz: 0.16, color: v.trimHex },
      ], v.plateHex, 8);
      b.plate([[-0.15, -0.02], [0.15, -0.02], [0.15, 0.04], [-0.15, 0.04]], 0.25, 0.03, v.glowHex, v.glowHex, 0.95, 0, 2.26);
      break;

    case "solaris_winged_diadem":
      b.gem(0, 2.46, 0.2, 0.065, 0.085, 0.035, v.glowHex, 0.85);
      for (const side of [-1, 1] as const) {
        b.plate(
          [[0, 0], [side * 0.24, 0.12], [side * 0.3, 0.24], [side * 0.08, 0.18]],
          0.08,
          0.025,
          v.trimHex,
          v.glowHex,
          0.6,
          side * 0.14,
          2.36,
        );
      }
      break;

    case "duelist_arcane_crest":
      b.useBone("locks");
      b.loft(0, -0.06, [
        { y: 2.16, rx: 0.19, rz: 0.2, color: v.darkClothHex },
        { y: 2.42, rx: 0.2, rz: 0.21, color: v.coatHex },
        { y: 2.56, rx: 0.1, rz: 0.12, dz: -0.08, color: v.trimHex },
      ], v.darkClothHex, 8);
      b.useBone("head");
      b.gem(0, 2.46, 0.2, 0.05, 0.08, 0.03, v.glowHex, 0.85);
      break;

    case "seraphic_laurel_halo":
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        b.gem(Math.cos(a) * 0.26, 2.66, -0.02 + Math.sin(a) * 0.26, 0.032, 0.028, 0.032, v.trimHex, 0.92);
      }
      break;
  }
}

function buildHeroDrape(b: ProceduralRigBuilder, hero: HeroDef, hemIdx: number): void {
  const v = hero.visual;
  const d = v.rig.drape;
  b.useBone("chest");
  b.setPolish(0.22);

  if (d === "artificer_rune_pack") {
    b.setPolish(0.76);
    b.loft(0, -0.34, [
      { y: 1.45, rx: 0.24, rz: 0.16, color: v.secondaryColor },
      { y: 1.98, rx: 0.26, rz: 0.18, color: v.plateHex },
    ], v.plateHex, 6);
    for (const side of [-1, 1] as const) {
      b.loft(side * 0.15, -0.4, [
        { y: 1.65, rx: 0.065, rz: 0.065, color: v.trimHex },
        { y: 2.26, rx: 0.06, rz: 0.06, color: v.accentColor },
      ], v.accentColor, 6, 0.82);
    }
    return;
  }

  if (d === "floating_storm_halo") {
    b.setPolish(0.9);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const r = 0.62;
      b.gem(Math.cos(a) * r, 1.92 + Math.sin(a) * r, -0.34, 0.055, 0.085, 0.035, v.glowHex, 0.95);
    }
    return;
  }

  if (d === "orbiting_chrono_rings") {
    b.setPolish(0.9);
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      b.ball(Math.cos(a) * 0.56, 1.84 + Math.sin(a) * 0.44, -0.32, 0.045, 0.045, 0.025, v.trimHex, 5, 0.72);
    }
    return;
  }

  if (d === "colossus_pauldron_plates") {
    b.setPolish(0.88);
    // Glowing blue rune chest core & armored back bastion plates
    b.gem(0, 1.72, 0.34, 0.13, 0.16, 0.08, v.glowHex, 0.96);
    b.plate([[-0.38, 0], [0.38, 0], [0.46, 0.52], [-0.46, 0.52]], -0.34, 0.14, v.plateHex, v.trimHex, 0.12, 0, 1.52);
    return;
  }

  if (d === "seraphic_wing_mantle") {
    b.setPolish(0.55);
    for (const side of [-1, 1] as const) {
      b.plate(
        [
          [0, 0],
          [side * 0.55, 0.36],
          [side * 0.92, 0.62],
          [side * 0.78, 0.1],
          [side * 0.46, -0.34],
        ],
        -0.34,
        0.05,
        v.secondaryColor,
        v.glowHex,
        0.72,
        side * 0.14,
        1.78,
      );
    }
    return;
  }

  // Skinned multi-row cape / cloak / mantle / ribbons
  const wide = d === "dragonscale_war_cape" || d === "ancient_moss_mantle" || d === "crusader_tabard_cape" ? 0.44 : 0.36;
  const trimGlimmer = d === "archmage_frost_mantle" || d === "sunlit_dancer_ribbons" ? 0.5 : 0.18;
  b.drape(
    [
      { y: 1.94, z: -0.22, halfWidth: wide * 0.78, curveZ: -0.06, hemWeight: 0.0, color: v.coatHex },
      { y: 1.52, z: -0.28, halfWidth: wide * 0.94, curveZ: -0.08, hemWeight: 0.38, color: v.coatHex },
      { y: 1.04, z: -0.34, halfWidth: wide * 1.08, curveZ: -0.1, hemWeight: 0.78, color: v.darkClothHex },
      { y: 0.54, z: -0.4, halfWidth: wide * 1.18, curveZ: -0.12, hemWeight: 1.0, color: v.trimHex, glimmer: trimGlimmer },
    ],
    hemIdx,
    8,
  );
}

function buildHeroWeapon(b: ProceduralRigBuilder, hero: HeroDef, sx: number): void {
  const v = hero.visual;
  const w = v.rig.weapon;

  // Floating arcane sigil orb for mage / enchanter archetypes
  if (v.rig.floatingSigil) {
    b.useBone("sigil");
    b.setPolish(0.95);
    b.gem(-0.82, 1.86, 0.52, 0.14, 0.2, 0.14, v.glowHex, 0.95);
    b.loft(-0.82, 0.52, [
      { y: 1.82, rx: 0.22, rz: 0.22, color: v.trimHex },
      { y: 1.9, rx: 0.22, rz: 0.22, color: v.trimHex },
    ], v.trimHex, 8, 0.5);
  }

  b.useBone("weapon");
  b.setPolish(0.88);
  const rx = sx;
  const ry = 1.07;

  switch (w) {
    case "frost_staff":
      b.sweep([
        { x: rx, y: ry - 0.85, z: 0.1, r: 0.032, color: v.darkClothHex },
        { x: rx, y: ry + 0.95, z: 0.16, r: 0.036, color: v.trimHex },
        { x: rx, y: ry + 1.24, z: 0.2, r: 0.055, color: v.plateHex },
      ], v.trimHex, 6);
      b.gem(rx, ry + 1.42, 0.22, 0.14, 0.24, 0.14, v.glowHex, 0.96);
      break;

    case "dragon_greataxe":
      b.sweep([
        { x: rx, y: ry - 0.72, z: 0.1, r: 0.048, color: IRON_DARK },
        { x: rx, y: ry + 1.18, z: 0.22, r: 0.054, color: v.trimHex },
      ], IRON_DARK, 6);
      // Massive double-headed molten greataxe blades
      b.plate(
        [[0, -0.35], [0.46, -0.48], [0.54, 0], [0.46, 0.48], [0, 0.35], [-0.46, 0.48], [-0.54, 0], [-0.46, -0.48]],
        0.22,
        0.09,
        v.plateHex,
        v.glowHex,
        0.65,
        rx,
        ry + 1.0,
      );
      break;

    case "elven_longbow":
      b.useBone("hand-1");
      b.sweep([
        { x: -rx, y: ry - 0.78, z: 0.14, r: 0.025, color: v.trimHex },
        { x: -rx, y: ry - 0.36, z: 0.36, r: 0.036, color: v.coatHex },
        { x: -rx, y: ry, z: 0.44, r: 0.04, color: v.trimHex },
        { x: -rx, y: ry + 0.36, z: 0.36, r: 0.036, color: v.coatHex },
        { x: -rx, y: ry + 0.78, z: 0.14, r: 0.025, color: v.glowHex, glimmer: 0.7 },
      ], v.trimHex, 6);
      // Glowing emerald arrow nocked
      b.useBone("hand1");
      b.sweep([
        { x: rx, y: ry + 0.04, z: 0.02, r: 0.014, color: v.glowHex, glimmer: 0.85 },
        { x: rx, y: ry + 0.04, z: 0.78, r: 0.018, color: v.glowHex, glimmer: 0.95 },
      ], v.glowHex, 4, 0.9);
      break;

    case "shadow_daggers":
      for (const side of [-1, 1] as const) {
        b.useBone(side < 0 ? "hand-1" : "hand1");
        const hx = side * rx;
        b.plate(
          [[0, 0], [0.06, 0.08], [0.03, 0.68], [0, 0.84], [-0.05, 0.52], [-0.06, 0.08]],
          0.22,
          0.035,
          v.plateHex,
          v.glowHex,
          0.8,
          hx,
          ry - 0.08,
        );
      }
      break;

    case "paladin_hammer_shield":
      // Right hand: Dawnbringer Warhammer
      b.sweep([
        { x: rx, y: ry - 0.5, z: 0.12, r: 0.042, color: v.darkClothHex },
        { x: rx, y: ry + 0.96, z: 0.22, r: 0.046, color: v.trimHex },
      ], v.trimHex, 6);
      b.plate(
        [[-0.28, -0.18], [0.28, -0.18], [0.34, 0], [0.28, 0.18], [-0.28, 0.18], [-0.34, 0]],
        0.24,
        0.24,
        v.plateHex,
        v.glowHex,
        0.55,
        rx,
        ry + 0.98,
      );
      // Left hand: Heraldic Kite Shield
      b.useBone("hand-1");
      b.plate(
        [[-0.3, 0.36], [0.3, 0.36], [0.28, -0.12], [0, -0.52], [-0.28, -0.12]],
        0.24,
        0.09,
        v.plateHex,
        v.trimHex,
        0.35,
        -rx - 0.04,
        ry + 0.12,
      );
      b.gem(-rx - 0.04, ry + 0.18, 0.33, 0.09, 0.14, 0.04, v.accentColor, 0.8);
      break;

    case "tide_trident_orb":
      b.sweep([
        { x: rx, y: ry - 0.82, z: 0.12, r: 0.032, color: v.trimHex },
        { x: rx, y: ry + 1.05, z: 0.18, r: 0.036, color: v.trimHex },
      ], v.trimHex, 6);
      for (const prong of [-1, 0, 1] as const) {
        b.sweep([
          { x: rx + prong * 0.16, y: ry + 1.04, z: 0.18, r: 0.026, color: v.trimHex },
          { x: rx + prong * 0.2, y: ry + 1.46 + (prong === 0 ? 0.16 : 0), z: 0.2, r: 0.012, color: v.glowHex, glimmer: 0.92 },
        ], v.glowHex, 5);
      }
      break;

    case "crimson_lance":
      b.sweep([
        { x: rx, y: ry - 0.88, z: 0.08, r: 0.038, color: v.darkClothHex },
        { x: rx, y: ry + 0.4, z: 0.22, r: 0.075, color: v.trimHex },
        { x: rx, y: ry + 1.72, z: 0.42, r: 0.016, color: v.glowHex, glimmer: 0.72 },
      ], v.plateHex, 7);
      break;

    case "rune_handcannon":
      b.sweep([
        { x: rx, y: ry + 0.04, z: -0.04, r: 0.085, color: v.secondaryColor },
        { x: rx, y: ry + 0.08, z: 0.46, r: 0.105, color: v.plateHex },
        { x: rx, y: ry + 0.1, z: 0.86, r: 0.125, color: v.trimHex },
      ], v.plateHex, 8);
      b.gem(rx, ry + 0.1, 0.92, 0.075, 0.075, 0.05, v.accentColor, 0.95);
      break;

    case "oak_root_gauntlets":
      for (const side of [-1, 1] as const) {
        b.useBone(side < 0 ? "hand-1" : "hand1");
        const hx = side * rx;
        b.ball(hx, ry - 0.02, 0.06, 0.2, 0.22, 0.22, v.secondaryColor, 7);
        b.gem(hx, ry - 0.02, 0.26, 0.08, 0.1, 0.06, v.glowHex, 0.88);
      }
      break;

    case "storm_scepter":
      b.sweep([
        { x: rx, y: ry - 0.64, z: 0.1, r: 0.034, color: v.darkClothHex },
        { x: rx, y: ry + 0.96, z: 0.18, r: 0.04, color: v.trimHex },
      ], v.trimHex, 6);
      b.gem(rx, ry + 1.18, 0.2, 0.15, 0.22, 0.15, v.glowHex, 0.98);
      break;

    case "astral_astrolabe":
      b.gem(rx, ry + 0.34, 0.32, 0.12, 0.12, 0.12, v.glowHex, 0.95);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        b.ball(rx + Math.cos(a) * 0.26, ry + 0.34 + Math.sin(a) * 0.26, 0.32, 0.032, 0.032, 0.032, v.trimHex, 5, 0.72);
      }
      break;

    case "iron_colossus_fists":
      for (const side of [-1, 1] as const) {
        b.useBone(side < 0 ? "hand-1" : "hand1");
        const hx = side * rx;
        b.ball(hx, ry - 0.04, 0.06, 0.22, 0.24, 0.24, v.plateHex, 7);
        b.gem(hx + side * 0.12, ry, 0.18, 0.075, 0.09, 0.06, v.glowHex, 0.92);
      }
      break;

    case "sun_glaives":
      for (const side of [-1, 1] as const) {
        b.useBone(side < 0 ? "hand-1" : "hand1");
        const hx = side * rx;
        b.plate(
          [[0, 0.38], [0.28, 0.22], [0.36, -0.06], [0.18, -0.34], [0.12, -0.06], [0.06, 0.16], [-0.14, 0.24]],
          0.22,
          0.045,
          v.plateHex,
          v.glowHex,
          0.85,
          hx,
          ry + 0.06,
        );
      }
      break;

    case "runeblade_rapier":
      b.ball(rx, ry + 0.06, 0.14, 0.095, 0.095, 0.095, v.trimHex, 6);
      b.sweep([
        { x: rx, y: ry + 0.1, z: 0.18, r: 0.034, color: v.plateHex },
        { x: rx, y: ry + 1.24, z: 0.42, r: 0.012, color: v.glowHex, glimmer: 0.92 },
      ], v.glowHex, 5);
      break;

    case "seraphic_harp":
      b.useBone("hand-1");
      b.sweep([
        { x: -rx, y: ry - 0.16, z: 0.18, r: 0.035, color: v.trimHex },
        { x: -rx + 0.18, y: ry + 0.34, z: 0.28, r: 0.032, color: v.trimHex },
        { x: -rx + 0.42, y: ry + 0.22, z: 0.26, r: 0.028, color: v.glowHex, glimmer: 0.85 },
        { x: -rx + 0.24, y: ry - 0.18, z: 0.18, r: 0.032, color: v.trimHex },
      ], v.trimHex, 5);
      b.gem(-rx + 0.2, ry + 0.08, 0.24, 0.08, 0.14, 0.02, v.glowHex, 0.9);
      break;
  }
}

function buildHeroBlueprint(hero: HeroDef): BuiltRigBlueprint {
  const v = hero.visual;
  const b = new ProceduralRigBuilder(1.19);
  const { s, sx, thighX, hemIdx } = setupHumanoidSkeleton(
    b,
    v.rig.bodyScale,
    v.rig.shoulderWidthScale,
    v.rig.floatingSigil,
  );
  const bulky = Math.max(0, (s - 0.92) / 0.65);

  buildHumanoidCoreBody(b, sx, thighX, v.darkClothHex, v.coatHex, v.plateHex, v.trimHex, v.glowHex, bulky);
  buildHeroHeadgear(b, hero);
  buildHeroDrape(b, hero, hemIdx);
  buildHeroWeapon(b, hero, sx);

  return b.build(v.glowHex);
}

/**
 * Western ironclad melee footman & hooded crossbow/longbow ranged minion.
 */
function buildMinionBlueprint(kind: "creep" | "ranged" | "turret" | "guardian", team: TeamId): BuiltRigBlueprint {
  const isAzure = team === "azure";
  const primary = isAzure ? "#2D8CE8" : "#D93829";
  const darkCoat = isAzure ? "#152b47" : "#421818";
  const glow = isAzure ? "#63DAFF" : "#FF6240";
  const trim = "#C99A44";

  if (kind === "turret") {
    const b = new ProceduralRigBuilder(0.9);
    b.joint("hip", null, 0, 0.9, 0);
    b.joint("chest", "hip", 0, 1.1, 0);
    b.useBone("hip");
    b.setPolish(0.76);
    b.loft(0, 0, [
      { y: 0.05, rx: 0.52, rz: 0.52, color: IRON_DARK },
      { y: 0.65, rx: 0.24, rz: 0.24, color: trim },
    ], IRON_DARK, 6);
    b.useBone("chest");
    b.ball(0, 1.12, 0, 0.34, 0.24, 0.42, "#9c7238", 7);
    b.sweep([
      { x: 0, y: 1.16, z: 0.12, r: 0.08, color: trim },
      { x: 0, y: 1.18, z: 0.94, r: 0.06, color: glow, glimmer: 0.85 },
    ], trim, 6);
    b.sweep([
      { x: -0.62, y: 1.14, z: 0.28, r: 0.04, color: trim },
      { x: 0, y: 1.14, z: 0.56, r: 0.05, color: "#9c7238" },
      { x: 0.62, y: 1.14, z: 0.28, r: 0.04, color: trim },
    ], trim, 5);
    return b.build(glow);
  }

  if (kind === "guardian") {
    const b = new ProceduralRigBuilder(1.19);
    const { sx, thighX } = setupHumanoidSkeleton(b, 1.25, 0.54, false);
    buildHumanoidCoreBody(b, sx, thighX, "#2a2018", "#355430", "#587842", "#9ec965", "#a8f573", 0.9);
    b.useBone("head");
    b.sweep([
      { x: -0.14, y: 2.38, z: 0, r: 0.04, color: "#5c4632" },
      { x: -0.32, y: 2.75, z: 0.04, r: 0.02, color: "#a8f573", glimmer: 0.7 },
    ], "#5c4632", 5);
    b.sweep([
      { x: 0.14, y: 2.38, z: 0, r: 0.04, color: "#5c4632" },
      { x: 0.32, y: 2.75, z: 0.04, r: 0.02, color: "#a8f573", glimmer: 0.7 },
    ], "#5c4632", 5);
    return b.build("#9ef075");
  }

  const b = new ProceduralRigBuilder(1.19);
  const { sx, thighX, hemIdx } = setupHumanoidSkeleton(b, 0.74, 0.35, false);
  buildHumanoidCoreBody(b, sx, thighX, darkCoat, primary, IRON_BRIGHT, trim, glow, 0.1);

  b.useBone("head");
  b.setPolish(0.8);
  if (kind === "creep") {
    // Iron knight kettle-helm + heater shield + broadsword
    b.loft(0, 0.04, [
      { y: 2.18, rx: 0.24, rz: 0.25, color: IRON_BRIGHT },
      { y: 2.42, rx: 0.2, rz: 0.21, color: IRON_DARK },
    ], IRON_BRIGHT, 8);
    b.useBone("hand-1");
    b.plate([[-0.22, 0.24], [0.22, 0.24], [0.18, -0.16], [0, -0.34], [-0.18, -0.16]], 0.2, 0.07, primary, trim, 0.25, -sx, 1.08);
    b.useBone("weapon");
    b.plate([[-0.05, 0], [0.05, 0], [0.03, 0.85], [0, 0.98], [-0.03, 0.85]], 0.16, 0.04, IRON_BRIGHT, glow, 0.35, sx, 1.05);
  } else {
    // Hooded faction archer + bow
    b.loft(0, 0.02, [
      { y: 2.12, rx: 0.21, rz: 0.22, color: primary },
      { y: 2.44, rx: 0.14, rz: 0.18, dz: -0.08, color: darkCoat },
    ], primary, 7);
    b.useBone("chest");
    b.drape(
      [
        { y: 1.9, z: -0.2, halfWidth: 0.26, curveZ: -0.05, hemWeight: 0, color: primary },
        { y: 1.05, z: -0.3, halfWidth: 0.34, curveZ: -0.08, hemWeight: 1, color: darkCoat },
      ],
      hemIdx,
      6,
    );
    b.useBone("hand-1");
    b.sweep([
      { x: -sx, y: 0.5, z: 0.14, r: 0.024, color: trim },
      { x: -sx, y: 1.08, z: 0.38, r: 0.032, color: trim },
      { x: -sx, y: 1.66, z: 0.14, r: 0.024, color: glow, glimmer: 0.6 },
    ], trim, 5);
  }

  return b.build(glow);
}

/**
 * Neutral Creeps (0: Elder Stag, 1: Runestone Golem, 2: Sylvan Sprite, 3: Arcane Elder Wyrm Boss).
 */
function buildNeutralBlueprint(kind: NeutralKindIndex): BuiltRigBlueprint {
  const def = NEUTRAL_CREEPS[kind] ?? NEUTRAL_CREEPS[0]!;

  if (kind === 3) {
    // Arcane Elder Wyrm Boss — winged dark-epic Western dragon with glowing core
    const b = new ProceduralRigBuilder(1.85);
    b.joint("hip", null, 0, 1.65, 0);
    b.joint("head", "hip", 0, 2.6, 1.4);
    b.joint("tail", "hip", 0, 1.4, -1.15);
    b.joint("wing-1", "hip", -0.58, 2.05, 0.15);
    b.joint("wing1", "hip", 0.58, 2.05, 0.15);

    b.useBone("hip");
    b.setPolish(0.75);
    // Dragon torso & blazing chest core
    b.ball(0, 1.72, 0.15, 0.78, 0.68, 1.25, "#232e52", 9);
    b.gem(0, 1.74, 1.05, 0.34, 0.38, 0.24, "#ffd46e", 0.96);
    // Dorsal obsidian spine ridge
    for (let i = 0; i < 5; i++) {
      b.gem(0, 2.38 - i * 0.06, 0.85 - i * 0.45, 0.1, 0.28, 0.14, "#d9a443", 0.55);
    }

    // Dragon neck, jaw & swept curved horns
    b.useBone("head");
    b.sweep([
      { x: 0, y: 2.05, z: 0.95, r: 0.36, color: "#283661" },
      { x: 0, y: 2.55, z: 1.38, r: 0.32, color: "#2e4073" },
      { x: 0, y: 2.52, z: 2.05, r: 0.22, color: "#3d56a6" },
    ], "#2e4073", 7);
    b.gem(-0.18, 2.66, 1.82, 0.065, 0.045, 0.05, "#ffdd66", 0.98);
    b.gem(0.18, 2.66, 1.82, 0.065, 0.045, 0.05, "#ffdd66", 0.98);
    for (const side of [-1, 1] as const) {
      b.sweep([
        { x: side * 0.22, y: 2.74, z: 1.46, r: 0.085, color: "#d9a443" },
        { x: side * 0.58, y: 3.12, z: 1.15, r: 0.055, color: "#f2cf7e" },
        { x: side * 0.78, y: 3.45, z: 0.72, r: 0.02, color: "#ffe596", glimmer: 0.7 },
      ], "#d9a443", 5);
    }

    // Articulated tail
    b.useBone("tail");
    b.sweep([
      { x: 0, y: 1.45, z: -0.9, r: 0.34, color: "#232e52" },
      { x: 0, y: 1.18, z: -1.8, r: 0.22, color: "#1c2440" },
      { x: 0, y: 1.05, z: -2.7, r: 0.08, color: "#d9a443", glimmer: 0.5 },
    ], "#232e52", 6);

    // Sweeping dark-sapphire & gold dragon wings
    for (const side of [-1, 1] as const) {
      b.useBone(side < 0 ? "wing-1" : "wing1");
      b.setPolish(0.45);
      b.plate(
        [
          [0, 0],
          [side * 1.1, 0.92],
          [side * 2.25, 1.18],
          [side * 1.95, 0.15],
          [side * 1.4, -0.45],
          [side * 0.55, -0.22],
        ],
        -0.08,
        0.08,
        "#1d294a",
        "#63b8ff",
        0.38,
        side * 0.55,
        2.05,
      );
    }
    return b.build("#ffd46e");
  }

  if (kind === 1) {
    // Runestone Golem
    const b = new ProceduralRigBuilder(1.1);
    b.joint("hip", null, 0, 1.05, 0);
    b.joint("head", "hip", 0, 1.95, 0.1);
    b.useBone("hip");
    b.setPolish(0.55);
    b.ball(0, 1.15, 0, 0.68, 0.72, 0.56, "#394352", 7);
    b.ball(-0.76, 1.02, 0.12, 0.28, 0.44, 0.28, "#4c586b", 6);
    b.ball(0.76, 1.02, 0.12, 0.28, 0.44, 0.28, "#4c586b", 6);
    b.gem(0, 1.24, 0.54, 0.18, 0.24, 0.12, def.accentColor, 0.92);
    b.useBone("head");
    b.ball(0, 1.95, 0.12, 0.34, 0.3, 0.32, "#4c586b", 6);
    b.gem(0, 1.96, 0.42, 0.12, 0.06, 0.05, def.accentColor, 0.95);
    return b.build(def.accentColor);
  }

  if (kind === 2) {
    // Sylvan Sprite
    const b = new ProceduralRigBuilder(1.25);
    b.joint("hip", null, 0, 1.25, 0);
    b.joint("head", "hip", 0, 1.65, 0);
    b.useBone("hip");
    b.setPolish(0.6);
    b.gem(0, 1.28, 0, 0.36, 0.58, 0.36, def.primaryColor, 0.78);
    for (const side of [-1, 1] as const) {
      b.plate(
        [[0, 0], [side * 0.58, 0.32], [side * 0.46, -0.24]],
        -0.16,
        0.04,
        "#94f7be",
        "#ffffff",
        0.75,
        side * 0.22,
        1.35,
      );
    }
    return b.build(def.primaryColor);
  }

  // Kind 0: Elder Stag
  const b = new ProceduralRigBuilder(0.95);
  b.joint("hip", null, 0, 0.95, 0);
  b.joint("head", "hip", 0, 1.55, 0.55);
  b.useBone("hip");
  b.setPolish(0.35);
  b.ball(0, 0.95, 0, 0.36, 0.34, 0.68, "#3e6948", 7);
  for (const sx of [-0.22, 0.22]) {
    for (const sz of [-0.42, 0.42]) {
      b.loft(sx, sz, [
        { y: 0.05, rx: 0.06, rz: 0.06, color: "#28382c" },
        { y: 0.85, rx: 0.08, rz: 0.08, color: "#3e6948" },
      ], "#3e6948", 5);
    }
  }
  b.useBone("head");
  b.ball(0, 1.54, 0.58, 0.2, 0.22, 0.28, "#4c7d56", 6);
  for (const side of [-1, 1] as const) {
    b.sweep([
      { x: side * 0.12, y: 1.72, z: 0.54, r: 0.036, color: def.accentColor },
      { x: side * 0.34, y: 2.08, z: 0.46, r: 0.022, color: "#ffe185", glimmer: 0.78 },
    ], def.accentColor, 5);
  }
  return b.build(def.accentColor);
}

export function createHeroModelLibrary(): HeroModelLibrary {
  const heroBlueprints = new Map<number, BuiltRigBlueprint>();
  const minionBlueprints = new Map<string, BuiltRigBlueprint>();
  const neutralBlueprints = new Map<NeutralKindIndex, BuiltRigBlueprint>();
  const sharedGeos: THREE.BufferGeometry[] = [];
  const sharedMats: THREE.Material[] = [];

  const wardBaseGeo = new THREE.CylinderGeometry(0.14, 0.24, 0.48, 6);
  const wardCrystalGeo = new THREE.OctahedronGeometry(0.22, 0);
  const wardHaloGeo = new THREE.TorusGeometry(0.32, 0.03, 6, 18);
  wardHaloGeo.rotateX(Math.PI / 2);
  const runeCrystalGeo = new THREE.OctahedronGeometry(0.38, 0);
  const runeRingGeo = new THREE.TorusGeometry(0.56, 0.045, 8, 24);
  runeRingGeo.rotateX(Math.PI / 2);
  sharedGeos.push(wardBaseGeo, wardCrystalGeo, wardHaloGeo, runeCrystalGeo, runeRingGeo);

  const wardStoneMat = new THREE.MeshStandardMaterial({ color: "#2a313c", roughness: 0.7, metalness: 0.4 });
  sharedMats.push(wardStoneMat);

  function getHeroBlueprint(heroIndex: number): BuiltRigBlueprint {
    const clampedIdx = ((heroIndex % HEROES.length) + HEROES.length) % HEROES.length;
    let bp = heroBlueprints.get(clampedIdx);
    if (!bp) {
      bp = buildHeroBlueprint(HEROES[clampedIdx]!);
      heroBlueprints.set(clampedIdx, bp);
    }
    return bp;
  }

  return {
    createHeroInstance(heroIndex: number, team: TeamId, enableShadow: boolean): InstantiatedRig {
      const clampedIdx = ((heroIndex % HEROES.length) + HEROES.length) % HEROES.length;
      const hero = HEROES[clampedIdx]!;
      const bp = getHeroBlueprint(clampedIdx);
      const rig = instantiateRig(bp, hero.visual.glowHex, enableShadow);
      const scale = 0.76 + (hero.visual.rig.bodyScale - 1.0) * 0.26;
      rig.root.scale.setScalar(scale);

      // Subtle faction foot ring under hero for unmistakable teamfight readability
      const ringGeo = new THREE.RingGeometry(0.68, 0.82, 24);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color: team === "azure" ? "#54c8ff" : "#ff5a40",
        transparent: true,
        opacity: 0.68,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.y = 0.06;
      rig.root.add(ring);
      sharedGeos.push(ringGeo);
      sharedMats.push(ringMat);

      return rig;
    },

    createMinionInstance(kind, team, enableShadow): InstantiatedRig {
      const key = `${kind}:${team}`;
      let bp = minionBlueprints.get(key);
      if (!bp) {
        bp = buildMinionBlueprint(kind, team);
        minionBlueprints.set(key, bp);
      }
      const rig = instantiateRig(bp, undefined, enableShadow);
      const sc = kind === "turret" ? 0.86 : kind === "guardian" ? 0.78 : 0.64;
      rig.root.scale.setScalar(sc);
      return rig;
    },

    createNeutralInstance(neutralKind, enableShadow): InstantiatedRig {
      let bp = neutralBlueprints.get(neutralKind);
      if (!bp) {
        bp = buildNeutralBlueprint(neutralKind);
        neutralBlueprints.set(neutralKind, bp);
      }
      const rig = instantiateRig(bp, undefined, enableShadow);
      const sc = neutralKind === 3 ? 1.08 : neutralKind === 1 ? 0.84 : 0.78;
      rig.root.scale.setScalar(sc);
      return rig;
    },

    createWardMesh(wardKind, team): THREE.Group {
      const g = new THREE.Group();
      const base = new THREE.Mesh(wardBaseGeo, wardStoneMat);
      base.position.y = 0.24;
      g.add(base);

      const col = wardKind === "ward_sentry" ? "#6ec6ff" : "#ffcf5c";
      const mat = new THREE.MeshBasicMaterial({ color: col });
      sharedMats.push(mat);
      const crystal = new THREE.Mesh(wardCrystalGeo, mat);
      crystal.scale.set(0.85, 1.45, 0.85);
      crystal.position.y = 0.92;
      crystal.name = "crystal";
      g.add(crystal);

      const haloMat = new THREE.MeshBasicMaterial({
        color: team === "azure" ? "#54c8ff" : "#ff5a40",
        transparent: true,
        opacity: 0.72,
      });
      sharedMats.push(haloMat);
      const halo = new THREE.Mesh(wardHaloGeo, haloMat);
      halo.position.y = 0.92;
      g.add(halo);
      return g;
    },

    createRuneMesh(_kind, colorHex): THREE.Group {
      const g = new THREE.Group();
      const mat = new THREE.MeshBasicMaterial({ color: colorHex });
      const ringMat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.7,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      sharedMats.push(mat, ringMat);

      const crystal = new THREE.Mesh(runeCrystalGeo, mat);
      crystal.scale.set(0.9, 1.5, 0.9);
      crystal.position.y = 0.95;
      crystal.name = "crystal";
      g.add(crystal);

      const ring = new THREE.Mesh(runeRingGeo, ringMat);
      ring.position.y = 0.35;
      ring.name = "ring";
      g.add(ring);
      return g;
    },

    dispose(): void {
      for (const bp of heroBlueprints.values()) bp.geometry.dispose();
      for (const bp of minionBlueprints.values()) bp.geometry.dispose();
      for (const bp of neutralBlueprints.values()) bp.geometry.dispose();
      for (const geo of sharedGeos) geo.dispose();
      for (const mat of sharedMats) mat.dispose();
      heroBlueprints.clear();
      minionBlueprints.clear();
      neutralBlueprints.clear();
      sharedGeos.length = 0;
      sharedMats.length = 0;
    },
  };
}
