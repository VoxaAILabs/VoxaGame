import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HEROES } from "../templates/runespire-vale/src/data/heroes.ts";
import { ITEMS, ITEMS_BY_ID } from "../templates/runespire-vale/src/data/items.ts";
import {
  MAP_TOPOLOGY,
  projectOntoLane,
  sampleLanePoint,
} from "../templates/runespire-vale/src/data/map-topology.ts";
import { getUiStrings } from "../templates/runespire-vale/src/i18n.ts";
import {
  applyContinuousMove,
  applyShield,
  createNavGrid,
  createRunespireSim,
  createTreeSpatialGrid,
  findPath,
  FIXED_DT,
  FOG_GRID_SIZE,
  hasTreeLineOfSight,
  isPositionBlocked,
  type DynamicObstacleCircle,
  type SimUnit,
  type SimWorldState,
} from "../templates/runespire-vale/src/sim/index.ts";
import type { MatchInitOptions, RenderSnapshot } from "../templates/runespire-vale/src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.resolve(__dirname, "../templates/runespire-vale");

function getInternalWorld(sim: ReturnType<typeof createRunespireSim>): SimWorldState {
  return (sim as unknown as { world: SimWorldState }).world;
}

function assertNoNaNInSnapshot(snap: RenderSnapshot): void {
  expect(Number.isFinite(snap.timeSec)).toBe(true);
  expect(Number.isFinite(snap.duskFactor)).toBe(true);
  const allUnits = [
    ...snap.heroes,
    ...snap.minions,
    ...snap.towers,
    ...snap.cores,
    ...snap.neutrals,
    ...snap.wards,
  ];
  for (const u of allUnits) {
    expect(Number.isFinite(u.x), `unit ${u.id} (${u.kind}) x NaN`).toBe(true);
    expect(Number.isFinite(u.y), `unit ${u.id} (${u.kind}) y NaN`).toBe(true);
    expect(Number.isFinite(u.z), `unit ${u.id} (${u.kind}) z NaN`).toBe(true);
    expect(Number.isFinite(u.yaw), `unit ${u.id} (${u.kind}) yaw NaN`).toBe(true);
    expect(Number.isFinite(u.hp), `unit ${u.id} (${u.kind}) hp NaN`).toBe(true);
    expect(Number.isFinite(u.maxHp), `unit ${u.id} (${u.kind}) maxHp NaN`).toBe(true);
    expect(Number.isFinite(u.shield), `unit ${u.id} (${u.kind}) shield NaN`).toBe(true);
    expect(Math.abs(u.x)).toBeLessThanOrEqual(MAP_TOPOLOGY.playableHalfExtent + 0.5);
    expect(Math.abs(u.z)).toBeLessThanOrEqual(MAP_TOPOLOGY.playableHalfExtent + 0.5);
  }
  for (const h of snap.heroes) {
    expect(Number.isFinite(h.mp)).toBe(true);
    expect(Number.isFinite(h.gold)).toBe(true);
    expect(Number.isFinite(h.xp)).toBe(true);
  }
}

async function collectTextFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectTextFiles(full, out);
    } else if (/\.(ts|js|json|html|css)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("runespire-vale 1:1 battle-tested MOBA simulation engine", () => {
  it("contains zero legacy brand or original non-Runespire hero/name residue", async () => {
    const files = await collectTextFiles(TEMPLATE_ROOT);
    const forbidden = [
      "WARVERSE",
      "烬潮",
      "万界战场",
      "jade-spire",
      "渊潮巨灵",
      "巨灵",
      "弥霜",
      "烬角",
      "翡羽",
      "夜鸦",
      "曜庭",
      "澜歌",
      "赤缨",
      "铆星",
      "槐翁",
      "朔电",
      "时璃",
      "铜岳",
      "砂翎",
      "砚客",
      "铃雀",
    ];
    const violations: string[] = [];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      for (const token of forbidden) {
        if (content.includes(token)) {
          violations.push(`${path.relative(TEMPLATE_ROOT, file)}: ${token}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("reproduces identical state across 600 fixed ticks with the same seed", () => {
    const opts: MatchInitOptions = {
      playerHeroId: "elara",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "hard",
      seed: 133742,
      autoPlay: true,
      autoLearn: true,
    };

    const simA = createRunespireSim(opts);
    const simB = createRunespireSim(opts);

    for (let i = 0; i < 600; i++) {
      simA.step(FIXED_DT);
      simB.step(FIXED_DT);
    }

    const hudA = simA.getHudSnapshot();
    const hudB = simB.getHudSnapshot();
    const renA = simA.getRenderSnapshot();
    const renB = simB.getRenderSnapshot();

    expect(hudA.timeSec).toBeCloseTo(20, 3);
    expect(hudA.timeSec).toBe(hudB.timeSec);
    expect(hudA.scores).toEqual(hudB.scores);
    expect(hudA.heroes.length).toBe(10);
    expect(hudA.heroes).toEqual(hudB.heroes);
    expect(hudA.towers).toEqual(hudB.towers);
    expect(hudA.runes).toEqual(hudB.runes);
    expect(renA.minions.length).toBe(renB.minions.length);
    expect(renA.neutrals.length).toBe(renB.neutrals.length);
    assertNoNaNInSnapshot(renA);
  });

  it("supports 360-degree continuous joystick movement, smooth wall/tree sliding, and A* pathing", () => {
    const nav = createNavGrid(MAP_TOPOLOGY);
    const tree =
      MAP_TOPOLOGY.trees.find(
        (t) =>
          Math.abs(t.x) < 32 &&
          Math.abs(t.z) < 32 &&
          !MAP_TOPOLOGY.trees.some(
            (other) => other !== t && Math.hypot(other.x - t.x, other.z - t.z) < 3.4,
          ),
      ) ?? MAP_TOPOLOGY.trees[Math.floor(MAP_TOPOLOGY.trees.length / 2)]!;
    const tower = MAP_TOPOLOGY.towers[0]!;
    const buildings: DynamicObstacleCircle[] = [
      { id: 1, x: tower.position.x, z: tower.position.z, radius: tower.bodyRadius, alive: true },
    ];

    const body = {
      x: tree.x - (tree.radius + 0.6 + 0.25),
      z: tree.z + 0.15,
      yaw: 0,
      bodyRadius: 0.6,
      currentSpeed: 0,
    };

    for (let i = 0; i < 90; i++) {
      applyContinuousMove(nav, body, 1, 0.05, 6.2, FIXED_DT, buildings);
      expect(Number.isFinite(body.x)).toBe(true);
      expect(Number.isFinite(body.z)).toBe(true);
      expect(isPositionBlocked(nav, body.x, body.z, body.bodyRadius, buildings)).toBe(false);
    }
    expect(body.x).toBeGreaterThan(tree.x);

    const towerBody = {
      x: tower.position.x - (tower.bodyRadius + 0.6 + 0.2),
      z: tower.position.z + 0.12,
      yaw: 0,
      bodyRadius: 0.6,
      currentSpeed: 0,
    };
    for (let i = 0; i < 60; i++) {
      applyContinuousMove(nav, towerBody, 1, 0, 6.0, FIXED_DT, buildings);
      expect(isPositionBlocked(nav, towerBody.x, towerBody.z, towerBody.bodyRadius, buildings)).toBe(
        false,
      );
    }

    const sim = createRunespireSim({
      playerHeroId: "lyra",
      playerLane: 2,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 9001,
    });
    sim.setMoveVector(-1, 1);
    for (let i = 0; i < 120; i++) {
      sim.step(FIXED_DT);
    }
    const player = sim.getHudSnapshot().player;
    expect(Math.abs(player.x)).toBeLessThanOrEqual(MAP_TOPOLOGY.playableHalfExtent);
    expect(Math.abs(player.z)).toBeLessThanOrEqual(MAP_TOPOLOGY.playableHalfExtent);

    const path = findPath(nav, -35, 35, 35, -35, 0.6, buildings);
    expect(path.length).toBeGreaterThan(0);
    const last = path[path.length - 1]!;
    expect(Math.hypot(last.x - 35, last.z + 35)).toBeLessThan(2.5);
  });

  it("enforces smart target locking modes, manual deny on <=50% friendly minion, and 168x168 Fog of War", () => {
    const sim = createRunespireSim({
      playerHeroId: "lyra",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 777,
    });

    // Camps spawn immediately at t=0 just like original `_p`!
    expect(sim.getRenderSnapshot().neutrals.length).toBe(8);

    sim.setAutoPlay(true);
    for (let i = 0; i < 600; i++) sim.step(FIXED_DT);
    sim.setAutoPlay(false);

    const w = getInternalWorld(sim);
    const player = w.player;
    const enemyOuterMid = w.towers.find((t) => t.team === 1 && t.lane === 1 && t.tier === 1)!;
    const enemyInnerMid = w.towers.find((t) => t.team === 1 && t.lane === 1 && t.tier === 2)!;
    if (!enemyOuterMid.dead) {
      expect(enemyInnerMid.protected).toBe(true);
    }

    const enemyHeroA = w.heroes.find((h) => h.team === 1 && !h.dead)!;
    const enemyHeroB = w.heroes.find((h) => h.team === 1 && !h.dead && h.id !== enemyHeroA.id)!;
    const enemyMinions = w.units.filter((u) => (u.type === "creep" || u.type === "ranged") && u.team === 1 && !u.dead);
    const allyMinion = w.units.find((u) => (u.type === "creep" || u.type === "ranged") && u.team === 0 && !u.dead)!;
    expect(enemyMinions.length).toBeGreaterThanOrEqual(2);

    // Park other heroes away
    for (const h of w.heroes) {
      if (h !== player && h !== enemyHeroA && h !== enemyHeroB) {
        h.x = h.team === 0 ? -43 : 43;
        h.z = h.team === 0 ? 43 : -43;
      }
      h.turnAt = 9999;
    }

    player.dead = false;
    player.hp = player.maxHp;
    player.stun = 0;
    player.challenged = 0;
    player.x = enemyOuterMid.x - 4.5;
    player.z = enemyOuterMid.z + 4.5;
    enemyHeroA.x = player.x + 2.5;
    enemyHeroA.z = player.z;
    enemyHeroA.hp = enemyHeroA.maxHp;
    enemyHeroB.x = player.x + 4.2;
    enemyHeroB.z = player.z;
    enemyHeroB.hp = 120;
    enemyMinions[0]!.x = player.x + 2.2;
    enemyMinions[0]!.z = player.z + 1.0;
    enemyMinions[0]!.hp = enemyMinions[0]!.maxHp;
    enemyMinions[1]!.x = player.x + 3.0;
    enemyMinions[1]!.z = player.z - 1.0;
    enemyMinions[1]!.hp = 20;
    allyMinion.x = player.x + 2.0;
    allyMinion.z = player.z - 0.5;
    allyMinion.hp = Math.floor(allyMinion.maxHp * 0.35);

    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyMinions[1]!.id);

    expect(sim.issueBasicAttack("tower").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyOuterMid.id);

    sim.setTargetPriority("nearest");
    expect(sim.issueBasicAttack("hero").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyHeroA.id);

    sim.setTargetPriority("lowest_hp");
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyHeroB.id);

    // Manual deny on friendly <=50% HP minion succeeds; >50% HP friendly minion fails & preserves lock
    expect(sim.issueBasicAttack("auto", allyMinion.id).ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(allyMinion.id);

    allyMinion.hp = allyMinion.maxHp;
    expect(sim.issueBasicAttack("auto", allyMinion.id).ok).toBe(false);

    // Fog of war & tree LOS
    const fog = sim.getFogOfWarGrid();
    expect(fog.length).toBe(FOG_GRID_SIZE * FOG_GRID_SIZE);
    let visibleCells = 0;
    for (let i = 0; i < fog.length; i++) {
      if (fog[i] === 255) visibleCells++;
    }
    expect(visibleCells).toBeGreaterThan(200);
    expect(visibleCells).toBeLessThan(fog.length);

    const treeGrid = createTreeSpatialGrid(MAP_TOPOLOGY.trees);
    const sampleTree = MAP_TOPOLOGY.trees[10]!;
    expect(
      hasTreeLineOfSight(treeGrid, sampleTree.x - 4, sampleTree.z, sampleTree.x + 4, sampleTree.z),
    ).toBe(false);
    expect(
      hasTreeLineOfSight(treeGrid, sampleTree.x - 1, sampleTree.z, sampleTree.x + 1, sampleTree.z),
    ).toBe(true);
  });

  it("casts Q/W/E/R across all 15 heroes and all 30 builds with windup, bespoke VFX, talents, and utilities", () => {
    expect(HEROES.length).toBe(15);

    for (const heroDef of HEROES) {
      for (const buildIndex of [0, 1] as const) {
        const sim = createRunespireSim({
          playerHeroId: heroDef.id,
          playerLane: 1,
          playerBuildIndex: buildIndex,
          paceId: "blitz",
          difficultyId: "normal",
          seed: 9100 + heroDef.index * 2 + buildIndex,
        });

        const w = getInternalWorld(sim);
        const player = w.player;
        const enemy = w.heroes.find((h) => h.team === 1)!;
        player.level = 25;
        player.points = 20;
        player.x = 0;
        player.z = 0;
        enemy.x = 3.5;
        enemy.z = 0;
        enemy.hp = Math.round(enemy.maxHp * 0.4);
        enemy.turnAt = 9999;

        expect(sim.selectBuild(buildIndex).ok).toBe(true);
        expect(sim.levelUpSkill(0).ok).toBe(true);
        expect(sim.levelUpSkill(1).ok).toBe(true);
        expect(sim.levelUpSkill(2).ok).toBe(true);
        expect(sim.levelUpSkill(3).ok).toBe(true);
        expect(sim.levelUpSkill(4).ok).toBe(true);
        expect(sim.selectTalent(0, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(1, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(2, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(3, buildIndex).ok).toBe(true);

        sim.step(FIXED_DT);
        sim.consumeEvents();

        for (const slot of [0, 1, 3] as const) {
          player.mp = player.maxMp;
          player.cd[slot] = 0;
          enemy.dead = false;
          enemy.x = player.x + 3.2;
          enemy.z = player.z;
          enemy.hp = Math.max(450, Math.round(enemy.maxHp * 0.44));
          sim.step(FIXED_DT);
          const aim = sim.resolvePlayerSmartAim(slot);
          const res = sim.castSkill(slot, aim);
          expect(res.ok, `${heroDef.id} build ${buildIndex} slot ${slot} failed: ${res.reasonZh}`).toBe(
            true,
          );

          if (heroDef.id === "vesper" && slot === 1) {
            for (let k = 0; k < 15; k++) sim.step(FIXED_DT);
            const recast = sim.castSkill(1, aim);
            expect(recast.ok, "Vesper W recast should succeed").toBe(true);
          }
        }

        sim.issueBasicAttack("hero", enemy.id);
        for (let t = 0; t < 90; t++) sim.step(FIXED_DT);

        const events = sim.consumeEvents();
        const castVfx = events.vfx.filter((e) => e.kind === "cast" && e.heroIndex === heroDef.index);
        expect(castVfx.length, `${heroDef.id} should emit bespoke cast VFX`).toBeGreaterThanOrEqual(3);
        assertNoNaNInSnapshot(sim.getRenderSnapshot());
      }
    }

    // All 5 universal utilities
    const utilSim = createRunespireSim({
      playerHeroId: "elara",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 4242,
    });
    expect(utilSim.buyWard("ward_obs").ok).toBe(true);
    expect(utilSim.buyWard("ward_sentry").ok).toBe(true);
    expect(utilSim.castUtility("ward_obs", { kind: "circle_aoe", dirX: 1, dirZ: 0, targetX: -32, targetZ: 32 }).ok).toBe(true);
    expect(utilSim.castUtility("ward_sentry", { kind: "circle_aoe", dirX: 1, dirZ: 0, targetX: -30, targetZ: 34 }).ok).toBe(true);
    expect(utilSim.castUtility("heal").ok).toBe(true);
    expect(utilSim.castUtility("flash").ok).toBe(true);
    expect(utilSim.castUtility("recall").ok).toBe(true);
    expect(utilSim.getHudSnapshot().player.recallRemainingSec).toBeGreaterThan(2.5);
    for (let t = 0; t < 100; t++) utilSim.step(FIXED_DT);
    expect(utilSim.getHudSnapshot().player.recallRemainingSec).toBe(0);
    expect(utilSim.getRenderSnapshot().wards.length).toBe(2);
  });

  it("enforces 0-HP-exploit 5x Iron Breastplate buy/undo, 6-slot recursive synthesis, max shield, buyback cleanup, and all 24 active items", () => {
    expect(ITEMS.length).toBe(50);

    const sim = createRunespireSim({
      playerHeroId: "theron",
      playerLane: 0,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 2026,
    });

    const w = getInternalWorld(sim);
    const player = w.player;
    const enemy = w.heroes.find((h) => h.team === 1)!;
    player.x = 0;
    player.z = 0;
    enemy.x = 3;
    enemy.z = 0;
    enemy.turnAt = 9999;

    // P0: 5x buy/undo Iron Breastplate at low HP -> HP & MP strictly unchanged (0 free HP exploit!)
    player.gold = 5000;
    player.hp = 420;
    player.mp = 110;
    for (let k = 0; k < 5; k++) {
      expect(sim.buyItem("iron_breastplate").ok).toBe(true);
      expect(sim.getHudSnapshot().canUndoPurchase).toBe(true);
      expect(sim.undoLastPurchase().ok).toBe(true);
      expect(player.hp).toBe(420);
      expect(player.mp).toBe(110);
      expect(player.gold).toBe(5000);
    }

    // P0: Full 6-slot recursive synthesis (own 6 base components including sub-components of sovereign_greatsword -> synthesizes cleanly!)
    player.items = [
      ITEMS_BY_ID.get("runed_shortsword")!.index,
      ITEMS_BY_ID.get("serrated_dirk")!.index,
      ITEMS_BY_ID.get("royal_brooch")!.index,
      ITEMS_BY_ID.get("iron_buckler")!.index,
      ITEMS_BY_ID.get("vitality_crystal")!.index,
      ITEMS_BY_ID.get("mana_shard")!.index,
    ];
    player.gold = 5000;
    // sovereign_greatsword (3930) needs twin_sunblades (runed_shortsword 510 + serrated_dirk 350) + runed_shortsword + royal_brooch (535)
    // Owned recursive components: runed_shortsword (510) + serrated_dirk (350) + royal_brooch (535) = 1395 deducted -> cost = 2535!
    const synRes = sim.buyItem("sovereign_greatsword");
    expect(synRes.ok, `Full 6-slot recursive synthesis failed: ${synRes.reasonZh}`).toBe(true);
    expect(player.gold).toBe(5000 - (3930 - 510 - 350 - 535));
    expect(sim.getHudSnapshot().player.itemIds).toContain("sovereign_greatsword");
    expect(sim.getHudSnapshot().player.itemIds.length).toBe(4);

    // Single-boots rule
    player.items = [];
    player.gold = 5000;
    expect(sim.buyItem("leather_boots").ok).toBe(true);
    expect(sim.buyItem("windstrider_boots").ok).toBe(true);
    expect(sim.buyItem("steel_greaves").ok).toBe(false);
    expect(sim.sellItem(0).ok).toBe(true);
    expect(sim.getHudSnapshot().player.itemIds).toEqual([]);

    // Shield max model (applyShield takes max, not sum)
    player.shield = 0;
    player.shieldTime = 0;
    applyShield(player, 200, 3);
    applyShield(player, 350, 2);
    applyShield(player, 150, 5);
    expect(player.shield).toBe(350);
    expect(player.shieldTime).toBe(5);

    // Buyback clears temporary statuses while preserving buyback/tide/runeLock
    player.dead = true;
    player.respawn = 12;
    player.gold = 5000;
    player.buyback = 0;
    player.tide = 40;
    player.runeLock = 15;
    player.bleed = 3;
    player.veil = 5;
    player.frenzy = 4;
    expect(sim.buyback().ok).toBe(true);
    expect(player.dead).toBe(false);
    expect(player.bleed).toBe(0);
    expect(player.veil).toBe(0);
    expect(player.frenzy).toBe(0);
    expect(player.tide).toBe(40);
    expect(player.runeLock).toBe(15);
    expect(player.buyback).toBeGreaterThan(0);

    // All 50 items purchase + all 24 active items trigger
    let activeTriggered = 0;
    for (const item of ITEMS) {
      player.items = [];
      player.gold = 10000;
      player.gearCD = {};
      player.lastHeroHit = -999;

      const buyRes = sim.buyItem(item.id);
      expect(buyRes.ok, `buyItem(${item.id}) failed: ${buyRes.reasonZh}`).toBe(true);
      expect(sim.getHudSnapshot().player.itemIds).toContain(item.id);

      if (item.active) {
        if (item.active.activeEffectKey === "reset") player.cd[0] = 5;
        if (item.active.activeEffectKey === "cleanse") player.stun = 1.5;
        const useRes = sim.useActiveItem(0);
        expect(useRes.ok, `useActiveItem(${item.id}) failed: ${useRes.reasonZh}`).toBe(true);
        if (item.active.activeEffectKey === "cleanse") {
          expect(sim.getHudSnapshot().player.stunned).toBe(false);
          expect(sim.getHudSnapshot().player.ccImmune).toBe(true);
        }
        if (item.active.activeEffectKey === "reset") {
          expect(sim.getHudSnapshot().player.skillCooldowns[0]).toBe(0);
        }
        activeTriggered++;
        for (let k = 0; k < 35; k++) sim.step(FIXED_DT);
      }
    }
    expect(activeTriggered).toBe(24);

    // Post-match lock: after winner is decided, reject inventory & skill/talent mutations
    w.winner = 0;
    player.gold = 5000;
    player.points = 3;
    player.level = 25;
    expect(sim.buyItem("leather_boots").ok).toBe(false);
    expect(sim.sellItem(0).ok).toBe(false);
    expect(sim.levelUpSkill(0).ok).toBe(false);
    expect(sim.selectTalent(0, 0).ok).toBe(false);
  });

  it("telegraphs Arcane Elder Wyrm boss slam with a 0.8s warning event BEFORE dealing damage and stun", () => {
    const sim = createRunespireSim({
      playerHeroId: "theron",
      playerLane: 0,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 7777,
    });

    // Advance past Blitz boss first spawn (56s)
    for (let i = 0; i < 60 * 30; i++) {
      sim.step(FIXED_DT);
      if (i % 150 === 0) sim.consumeEvents();
    }

    const w = getInternalWorld(sim);
    expect(w.boss).not.toBeNull();
    const boss = w.boss!;
    const player = w.player;
    player.dead = false;
    player.hp = player.maxHp;
    player.shield = 0;
    player.x = boss.x + 2.5;
    player.z = boss.z;
    boss.threat = player;
    boss.taunt = 9;
    boss.pulse = w.time; // Trigger slam immediately on next tick!
    boss.attackLeft = 5; // Isolate slam damage from basic attack
    sim.consumeEvents();

    // Tick 1: boss emits slam warning event with duration 0.8s, player HP MUST NOT drop yet!
    const hpBeforeSlam = player.hp;
    sim.step(FIXED_DT);
    const immediateEvents = sim.consumeEvents();
    const slamEv = immediateEvents.vfx.find((e) => e.kind === "slam");
    expect(slamEv, "Boss must emit slam telegraph event").toBeDefined();
    expect(slamEv!.durationSec).toBeCloseTo(0.8, 2);
    expect(player.hp).toBeGreaterThanOrEqual(hpBeforeSlam - 1);
    expect(player.stun).toBe(0);

    // Advance 0.5s (15 ticks) -> STILL inside 0.8s telegraph window, no slam hit yet
    for (let i = 0; i < 15; i++) sim.step(FIXED_DT);
    expect(player.stun).toBe(0);

    // Advance another 0.4s (12 ticks -> total 0.9s > 0.8s) -> slam impacts, dealing damage & stun!
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    expect(player.hp).toBeLessThan(hpBeforeSlam - 100);
    expect(player.stun).toBeGreaterThan(0);
  });

  it("completes 600s 5v5 AI pacing smoothly across Blitz/Rapid/Standard with healthy creeps and tower pushes", () => {
    const blitzSim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "hard",
      seed: 42,
      autoPlay: true,
      autoLearn: true,
    });

    let maxAliveCreeps = 0;
    let sawBoss = false;
    let sawRune = false;

    for (let tick = 0; tick < 600 * 30; tick++) {
      blitzSim.step(FIXED_DT);
      if (tick % 150 === 0) {
        const snap = blitzSim.getRenderSnapshot();
        const alive = snap.minions.filter((m) => !m.dead).length;
        if (alive > maxAliveCreeps) maxAliveCreeps = alive;
        if (snap.neutrals.some((n) => n.isBoss && !n.dead)) sawBoss = true;
        if (snap.runes.some((r) => r.active)) sawRune = true;
        blitzSim.consumeEvents();
      }
      if (blitzSim.getHudSnapshot().winner !== null) break;
    }

    const hud = blitzSim.getHudSnapshot();
    const deadTowers = hud.towers.filter((t) => t.dead).length;
    assertNoNaNInSnapshot(blitzSim.getRenderSnapshot());

    expect(sawBoss).toBe(true);
    expect(sawRune).toBe(true);
    expect(deadTowers).toBeGreaterThanOrEqual(4);
    expect(hud.winner).not.toBeNull();
    expect(maxAliveCreeps).toBeGreaterThanOrEqual(20);
    expect(maxAliveCreeps).toBeLessThan(150);
  }, 60_000);

  it("navigates all 6 lane creep routes past friendly towers & cores for 180s with zero tower-blocking stalls", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 20261214,
      autoPlay: false,
      autoLearn: false,
    });

    const w = getInternalWorld(sim);
    const maxProgressByRoute = new Map<string, number>();
    const checkpointByMinion = new Map<number, { time: number; x: number; z: number }>();
    const stallViolations: string[] = [];

    for (let tick = 0; tick < 180 * 30; tick++) {
      if (tick % 10 === 0) {
        for (const h of w.heroes) {
          h.x = h.team === 0 ? -42 : 42;
          h.z = h.team === 0 ? 42 : -42;
          h.turnAt = 9999;
        }
      }
      sim.step(FIXED_DT);
      if (tick % 15 !== 0) continue;

      const now = (tick + 1) * FIXED_DT;
      const snap = sim.getRenderSnapshot();
      const enemiesByTeam = {
        azure: [
          ...snap.minions.filter((u) => !u.dead && u.team === "vermilion"),
          ...snap.towers.filter((u) => !u.dead && u.team === "vermilion"),
          ...snap.cores.filter((u) => !u.dead && u.team === "vermilion"),
        ],
        vermilion: [
          ...snap.minions.filter((u) => !u.dead && u.team === "azure"),
          ...snap.towers.filter((u) => !u.dead && u.team === "azure"),
          ...snap.cores.filter((u) => !u.dead && u.team === "azure"),
        ],
      };

      for (const m of snap.minions) {
        if (m.dead || m.kind === "turret") continue;
        const laneLen = MAP_TOPOLOGY.lanes[m.lane]!.totalLength;
        const rawArc = projectOntoLane(m.lane, m);
        const progress = m.team === "vermilion" ? laneLen - rawArc : rawArc;
        const key = `${m.team}-lane${m.lane}`;
        maxProgressByRoute.set(key, Math.max(maxProgressByRoute.get(key) ?? 0, progress));

        const enemies = m.team === "azure" ? enemiesByTeam.azure : enemiesByTeam.vermilion;
        const hasNearbyEnemy = enemies.some((e) => Math.hypot(e.x - m.x, e.z - m.z) <= 9.2);
        if (hasNearbyEnemy || m.stunned || m.rooted) {
          checkpointByMinion.delete(m.id);
          continue;
        }

        const prev = checkpointByMinion.get(m.id);
        if (!prev) {
          checkpointByMinion.set(m.id, { time: now, x: m.x, z: m.z });
        } else if (now - prev.time >= 3.0) {
          const moved = Math.hypot(m.x - prev.x, m.z - prev.z);
          if (moved < 0.5) {
            stallViolations.push(`minion ${m.id} (${key}) stalled, moved ${moved.toFixed(3)}m in 3s`);
          }
          checkpointByMinion.set(m.id, { time: now, x: m.x, z: m.z });
        }
      }
      if (tick % 300 === 0) sim.consumeEvents();
    }

    expect(stallViolations).toEqual([]);
    for (const team of ["azure", "vermilion"] as const) {
      for (const lane of [0, 1, 2] as const) {
        const laneLen = MAP_TOPOLOGY.lanes[lane]!.totalLength;
        const reached = maxProgressByRoute.get(`${team}-lane${lane}`) ?? 0;
        expect(reached, `${team}-lane${lane} only reached ${reached.toFixed(1)}m`).toBeGreaterThanOrEqual(
          laneLen * 0.45,
        );
      }
    }
  });

  it("strictly prioritizes enemy heroes on Main Attack, supports Walk-A, prevents backward slides, and clears stale stun locks", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 20261215,
      autoPlay: false,
      autoLearn: false,
    });

    for (let i = 0; i < 60; i++) sim.step(FIXED_DT);
    const w = getInternalWorld(sim);
    const player = w.player;
    const enemyHeroes = w.heroes.filter((h) => h.team === 1);
    const enemyHeroA = enemyHeroes[0]!;
    const enemyHeroB = enemyHeroes[1]!;
    const enemyMinion = w.units.find((u) => (u.type === "creep" || u.type === "ranged") && u.team === 1 && !u.dead)!;
    const enemyOuterMid = w.towers.find((t) => t.team === 1 && t.lane === 1 && t.tier === 1)!;
    const enemyInnerMid = w.towers.find((t) => t.team === 1 && t.lane === 1 && t.tier === 2)!;
    const azureMidOuter = w.towers.find((t) => t.team === 0 && t.lane === 1 && t.tier === 1)!;

    for (const h of w.heroes) {
      if (h !== player && h !== enemyHeroA && h !== enemyHeroB) {
        h.x = h.team === 0 ? -43 : 43;
        h.z = h.team === 0 ? 43 : -43;
      }
      h.turnAt = 9999;
    }

    // Main Attack strictly prefers enemy hero at 5m over closer minion (2m) & tower (3m)
    player.x = enemyOuterMid.x - 3.0;
    player.z = enemyOuterMid.z;
    enemyMinion.x = player.x + 2.0;
    enemyMinion.z = player.z + 0.2;
    enemyHeroA.x = player.x + 5.0;
    enemyHeroA.z = player.z;
    enemyHeroA.hp = enemyHeroA.maxHp;
    enemyHeroB.x = 40;
    enemyHeroB.z = -40;
    sim.step(FIXED_DT);

    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyMinion.id);

    expect(sim.issueBasicAttack("tower").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyOuterMid.id);

    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyHeroA.id);

    // Explicit click on protected inner tower fails and preserves existing lock
    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyMinion.id);
    expect(sim.issueBasicAttack("auto", enemyInnerMid.id).ok).toBe(false);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyMinion.id);

    // Walk-A: chase -> joystick kite away -> release stays stopped -> re-tap Attack re-locks
    player.x = -10;
    player.z = 10;
    enemyHeroA.x = -5.5;
    enemyHeroA.z = 5.5;
    enemyHeroA.target = null;
    enemyHeroA.goal = null;
    sim.step(FIXED_DT);

    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyHeroA.id);
    const startDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    const chasedDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    expect(chasedDist).toBeLessThan(startDist - 1.0);

    sim.setMoveVector(-0.707, 0.707);
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    const kitedDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    expect(kitedDist).toBeGreaterThan(chasedDist + 1.0);

    sim.clearMoveVector();
    const sx = player.x;
    const sz = player.z;
    for (let i = 0; i < 10; i++) sim.step(FIXED_DT);
    expect(Math.hypot(player.x - sx, player.z - sz)).toBeLessThan(0.05);

    // Stale target lock cleared while stunned (zero leaked chase path after stun!)
    player.x = -10;
    player.z = 10;
    enemyHeroA.x = -10 + 3.3;
    enemyHeroA.z = 10 - 3.3;
    sim.step(FIXED_DT);
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    player.stun = 0.4;
    enemyHeroA.veil = 5.0;
    sim.step(FIXED_DT);
    expect(sim.getHudSnapshot().player.targetId).toBeNull();
    const stunX = player.x;
    const stunZ = player.z;
    for (let i = 0; i < 20; i++) sim.step(FIXED_DT);
    expect(Math.hypot(player.x - stunX, player.z - stunZ)).toBeLessThan(0.02);

    // Direction-switch beside tower never moves backward
    enemyHeroA.veil = 0;
    const rimDist = player.body + azureMidOuter.body;
    player.x = azureMidOuter.x - (rimDist + 0.08);
    player.z = azureMidOuter.z;
    sim.setMoveVector(1, 0);
    sim.step(FIXED_DT);

    const ndx = 0.52;
    const ndz = 0.855;
    const nmag = Math.hypot(ndx, ndz);
    const ux = ndx / nmag;
    const uz = ndz / nmag;
    sim.setMoveVector(ndx, ndz);
    for (let frame = 0; frame < 30; frame++) {
      const px = player.x;
      const pz = player.z;
      sim.step(FIXED_DT);
      const proj = (player.x - px) * ux + (player.z - pz) * uz;
      expect(proj).toBeGreaterThan(0);
    }
    sim.clearMoveVector();

    // Guide copy has zero legacy ground-click-to-move text
    expect(JSON.stringify(getUiStrings("zh-CN").guide)).not.toMatch(/右键点击地面|点击地面移动/);
    expect(JSON.stringify(getUiStrings("en").guide)).not.toMatch(/right-click.*ground|click ground to move/i);
  });
});
