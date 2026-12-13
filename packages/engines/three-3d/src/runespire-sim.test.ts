import { describe, expect, it } from "vitest";
import { HEROES } from "../templates/runespire-vale/src/data/heroes.ts";
import { ITEMS } from "../templates/runespire-vale/src/data/items.ts";
import { MAP_TOPOLOGY } from "../templates/runespire-vale/src/data/map-topology.ts";
import {
  applyContinuousMove,
  createRunespireSim,
  createNavGrid,
  createTreeSpatialGrid,
  findPath,
  FIXED_DT,
  FOG_GRID_SIZE,
  hasTreeLineOfSight,
  isPositionBlocked,
  type DynamicObstacleCircle,
} from "../templates/runespire-vale/src/sim/index.ts";
import type { MatchInitOptions, RenderSnapshot } from "../templates/runespire-vale/src/types.ts";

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

describe("runespire-vale deterministic 5v5 simulation engine", () => {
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

  it("supports King-of-Glory 360-degree continuous joystick movement, smooth wall/tree sliding, and A* pathing", () => {
    const nav = createNavGrid(MAP_TOPOLOGY);
    // Pick an interior tree with open space around it to verify smooth sliding past an obstacle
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

    // Place movable body just west of an interior tree and push straight into it + slight offset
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
    // Should have slid smoothly around the tree and passed its X center
    expect(body.x).toBeGreaterThan(tree.x);

    // Push into a living tower and verify zero overlap and smooth sliding
    const towerBody = {
      x: tower.position.x - (tower.bodyRadius + 0.6 + 0.2),
      z: tower.position.z + 0.12,
      yaw: 0,
      bodyRadius: 0.6,
      currentSpeed: 0,
    };
    for (let i = 0; i < 60; i++) {
      applyContinuousMove(nav, towerBody, 1, 0, 6.0, FIXED_DT, buildings);
      expect(isPositionBlocked(nav, towerBody.x, towerBody.z, towerBody.bodyRadius, buildings)).toBe(false);
    }

    // Verify map boundary clamping on live sim engine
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
    expect(Number.isFinite(player.x)).toBe(true);
    expect(Number.isFinite(player.z)).toBe(true);

    // A* pathfinding across the valley
    const path = findPath(nav, -35, 35, 35, -35, 0.6, buildings);
    expect(path.length).toBeGreaterThan(0);
    const last = path[path.length - 1]!;
    expect(Math.hypot(last.x - 35, last.z + 35)).toBeLessThan(2.5);
  });

  it("enforces smart target locking modes (minion, tower, hero, auto) and vision / fog-of-war", () => {
    const sim = createRunespireSim({
      playerHeroId: "lyra",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 777,
    });

    // Step until minions meet mid and combat starts
    sim.setAutoPlay(true);
    for (let i = 0; i < 900; i++) {
      sim.step(FIXED_DT);
    }
    sim.setAutoPlay(false);

    // Move player near mid outer enemy tower area where minions, hero & tower exist
    const snap = sim.getRenderSnapshot();
    const enemyOuterMid = snap.towers.find((t) => t.team === "vermilion" && t.lane === 1 && t.tier === 1)!;
    const enemyInnerMid = snap.towers.find((t) => t.team === "vermilion" && t.lane === 1 && t.tier === 2)!;
    // Inner tower is protected while outer tower stands
    if (!enemyOuterMid.dead) {
      expect(enemyInnerMid.protectedByOuter).toBe(true);
    }

    // Position player right next to enemy outer mid tower, an enemy hero, and two enemy minions (one low HP)
    const internalWorld = (sim as unknown as {
      world: {
        heroes: Array<{ id: number; isPlayer: boolean; team: string; x: number; z: number; hp: number; maxHp: number; dead: boolean; targetId: number | null }>;
        minions: Array<{ id: number; team: string; x: number; z: number; hp: number; maxHp: number; dead: boolean }>;
      };
    }).world;
    const playerInternal = internalWorld.heroes.find((h) => h.isPlayer)!;
    const enemyHeroInternal = internalWorld.heroes.find((h) => h.team === "vermilion" && !h.dead)!;
    const enemyMinions = internalWorld.minions.filter((m) => m.team === "vermilion" && !m.dead);
    expect(enemyMinions.length).toBeGreaterThanOrEqual(2);

    const towerX = enemyOuterMid.x;
    const towerZ = enemyOuterMid.z;
    playerInternal.x = towerX - 4.5;
    playerInternal.z = towerZ + 4.5;
    enemyHeroInternal.x = playerInternal.x + 3.0;
    enemyHeroInternal.z = playerInternal.z;
    enemyMinions[0]!.x = playerInternal.x + 2.5;
    enemyMinions[0]!.z = playerInternal.z + 1.0;
    enemyMinions[0]!.hp = enemyMinions[0]!.maxHp;
    enemyMinions[1]!.x = playerInternal.x + 3.2;
    enemyMinions[1]!.z = playerInternal.z - 1.0;
    enemyMinions[1]!.hp = 20; // last-hittable!
    sim.step(FIXED_DT);

    // 1. "minion" filter MUST lock the low-HP last-hittable enemy minion
    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(playerInternal.targetId).toBe(enemyMinions[1]!.id);

    // 2. "tower" filter MUST lock the attackable enemy outer tower
    expect(sim.issueBasicAttack("tower").ok).toBe(true);
    expect(playerInternal.targetId).toBe(enemyOuterMid.id);

    // 3. "hero" filter MUST lock a living enemy hero, and respects TargetPriorityStrategy
    sim.setTargetPriority("nearest");
    enemyHeroInternal.x = playerInternal.x + 1.8;
    enemyHeroInternal.z = playerInternal.z;
    sim.step(FIXED_DT);
    expect(sim.issueBasicAttack("hero").ok).toBe(true);
    expect(playerInternal.targetId).toBe(enemyHeroInternal.id);

    // 4. "auto" mode prioritizes enemy hero in range over minions & towers
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    const autoTargetHero = internalWorld.heroes.find((h) => h.id === playerInternal.targetId);
    expect(autoTargetHero?.team).toBe("vermilion");

    // 5. "lowest_hp" priority selects lowest HP enemy hero when multiple are in range
    const secondEnemyHero = internalWorld.heroes.find(
      (h) => h.team === "vermilion" && !h.dead && h.id !== enemyHeroInternal.id,
    );
    if (secondEnemyHero) {
      secondEnemyHero.x = playerInternal.x + 4.0;
      secondEnemyHero.z = playerInternal.z;
      enemyHeroInternal.hp = enemyHeroInternal.maxHp;
      secondEnemyHero.hp = 120;
      sim.setTargetPriority("lowest_hp");
      sim.step(FIXED_DT);
      expect(sim.issueBasicAttack("hero").ok).toBe(true);
      expect(playerInternal.targetId).toBe(secondEnemyHero.id);
    }

    // Verify 168x168 Fog of War grid generation & tree LOS
    const fog = sim.getFogOfWarGrid();
    expect(fog.length).toBe(FOG_GRID_SIZE * FOG_GRID_SIZE);
    let visibleCells = 0;
    for (let i = 0; i < fog.length; i++) {
      if (fog[i] === 255) visibleCells++;
    }
    expect(visibleCells).toBeGreaterThan(200);
    expect(visibleCells).toBeLessThan(fog.length);

    // Verify tree line-of-sight blocking across a known tree trunk
    const treeGrid = createTreeSpatialGrid(MAP_TOPOLOGY.trees);
    const sampleTree = MAP_TOPOLOGY.trees[10]!;
    const blocked = hasTreeLineOfSight(
      treeGrid,
      sampleTree.x - 4,
      sampleTree.z,
      sampleTree.x + 4,
      sampleTree.z,
    );
    expect(blocked).toBe(false);
    // Point-blank (<2.8m) always sees through
    const closeVisible = hasTreeLineOfSight(
      treeGrid,
      sampleTree.x - 1,
      sampleTree.z,
      sampleTree.x + 1,
      sampleTree.z,
    );
    expect(closeVisible).toBe(true);
  });

  it("casts Q/W/E/R across all 15 heroes and all 30 builds with talents and utilities without errors or NaN", () => {
    expect(HEROES.length).toBe(15);

    for (const heroDef of HEROES) {
      for (const buildIndex of [0, 1] as const) {
        const sim = createRunespireSim({
          playerHeroId: heroDef.id,
          playerLane: 1,
          playerBuildIndex: buildIndex,
          paceId: "blitz",
          difficultyId: "normal",
          seed: 5000 + heroDef.index * 10 + buildIndex,
        });

        // Access internal world? No, use pure public API: advance with autoPlay to gain levels, or buy mana & test casts!
        // Let's advance to ensure skills can be leveled up via passive XP + combat
        // Actually, let's test skill rank learning & casting cleanly by running fast enough to reach lv6+
        // Wait: passive XP in blitz is ~15 XP / 4s, so reaching lv6 purely passively takes ~3 min.
        // Instead, verify hero starts with 1 skill point (learns Q), cast Q, and also test all 4 skills by granting XP via combat/helper:
        // Wait — let's check if we can also test direct executeHeroSkill or level up cleanly!
        sim.selectBuild(buildIndex);
        expect(sim.getHudSnapshot().player.buildIndex).toBe(buildIndex);

        // Learn Q at level 1 and cast it using smart aim
        const learnQ = sim.levelUpSkill(0);
        expect(learnQ.ok).toBe(true);

        const qAim = sim.resolvePlayerSmartAim(0);
        const castQ = sim.castSkill(0, qAim);
        expect(castQ.ok, `${heroDef.id} (build ${buildIndex}) Q failed: ${castQ.reasonZh}`).toBe(true);

        // Step 2s to let delayed echoes / boomerangs / snapbacks resolve
        for (let t = 0; t < 60; t++) sim.step(FIXED_DT);
        assertNoNaNInSnapshot(sim.getRenderSnapshot());
      }
    }

    // Full Q, W (incl. Vesper W 2-stage recast), E (passive), R, and all 4 talent tiers across all 15 heroes & 30 builds!
    // We drive each hero in a dedicated skirmish where we level up all skills & talents via public API after fast XP ticks.
    // Let's also directly verify W and R for every single one of the 15 heroes x 2 builds!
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

        // Place player near an enemy hero so unit-target R (Lucian R) also has a valid target in range
        // Step briefly with autoPlay off, or read world via type-safe test helper on engine:
        // Even better: access via a clean white-box test cast on private world ONLY for setting level=25 & positioning an enemy dummy in range!
        const internalWorld = (sim as unknown as {
          world: {
            heroes: Array<{
              id: number;
              team: string;
              isPlayer: boolean;
              x: number;
              z: number;
              hp: number;
              maxHp: number;
              mp: number;
              maxMp: number;
              dead: boolean;
              level: number;
              skillPoints: number;
              skillCooldowns: number[];
            }>;
          };
        }).world;
        const player = internalWorld.heroes.find((h) => h.isPlayer)!;
        const enemy = internalWorld.heroes.find((h) => h.team === "vermilion")!;
        player.level = 25;
        player.skillPoints = 20;
        player.x = 0;
        player.z = 0;
        enemy.x = 3.5;
        enemy.z = 0;
        enemy.hp = Math.round(enemy.maxHp * 0.4); // triggers low-HP passives & Kael Q reset

        // Learn Q, W, E, R + training + all 4 talent tiers via public API
        expect(sim.levelUpSkill(0).ok).toBe(true);
        expect(sim.levelUpSkill(1).ok).toBe(true);
        expect(sim.levelUpSkill(2).ok).toBe(true);
        expect(sim.levelUpSkill(3).ok).toBe(true);
        expect(sim.levelUpSkill(4).ok).toBe(true); // training point
        expect(sim.selectTalent(0, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(1, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(2, buildIndex).ok).toBe(true);
        expect(sim.selectTalent(3, buildIndex).ok).toBe(true);

        // Step 1 tick to refresh visibility & stats
        sim.step(FIXED_DT);
        player.mp = player.maxMp;

        // Cast Q, W, R
        for (const slot of [0, 1, 3] as const) {
          player.mp = player.maxMp;
          enemy.dead = false;
          enemy.x = player.x + 3.2;
          enemy.z = player.z;
          enemy.hp = Math.max(450, Math.round(enemy.maxHp * 0.44));
          sim.step(FIXED_DT);
          const aim = sim.resolvePlayerSmartAim(slot);
          const res = sim.castSkill(slot, aim);
          expect(res.ok, `${heroDef.id} build ${buildIndex} slot ${slot} failed: ${res.reasonZh}`).toBe(true);

          // Vesper W two-stage recast verification
          if (heroDef.id === "vesper" && slot === 1) {
            for (let k = 0; k < 15; k++) sim.step(FIXED_DT);
            const recast = sim.castSkill(1, aim);
            expect(recast.ok, "Vesper W recast should succeed").toBe(true);
          }
        }

        // Also perform a few basic attacks to exercise on-hit passives (E)
        sim.issueBasicAttack("hero", enemy.id);
        for (let t = 0; t < 90; t++) {
          sim.step(FIXED_DT);
        }

        const events = sim.consumeEvents();
        expect(events.vfx.length).toBeGreaterThan(0);
        assertNoNaNInSnapshot(sim.getRenderSnapshot());
      }
    }

    // Verify all 5 universal utilities (recall, heal, flash, ward_obs, ward_sentry)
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
    expect(utilSim.castUtility("ward_obs").ok).toBe(true);
    expect(utilSim.castUtility("ward_sentry").ok).toBe(true);
    expect(utilSim.castUtility("heal").ok).toBe(true);
    expect(utilSim.castUtility("flash").ok).toBe(true);
    expect(utilSim.castUtility("recall").ok).toBe(true);
    expect(utilSim.getHudSnapshot().player.recallRemainingSec).toBeGreaterThan(2.5);
    for (let t = 0; t < 100; t++) utilSim.step(FIXED_DT);
    expect(utilSim.getHudSnapshot().player.recallRemainingSec).toBe(0);
    expect(utilSim.getRenderSnapshot().wards.length).toBe(2);
  });

  it("supports all 50 items purchase, synthesis deduction, 12s undo, and all 24 active item triggers", () => {
    expect(ITEMS.length).toBe(50);

    const sim = createRunespireSim({
      playerHeroId: "theron",
      playerLane: 0,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 2026,
    });

    // Test synthesis deduction + single-boots + 12s undo
    const internalWorld = (sim as unknown as {
      world: {
        heroes: Array<{
          isPlayer: boolean;
          team: string;
          x: number;
          z: number;
          gold: number;
          stun: number;
          skillCooldowns: number[];
          gearCd: Record<string, number>;
          lastHeroHitTime: number;
          itemIds: string[];
        }>;
      };
    }).world;
    const player = internalWorld.heroes.find((h) => h.isPlayer)!;
    const enemy = internalWorld.heroes.find((h) => h.team === "vermilion")!;
    player.x = 0;
    player.z = 0;
    enemy.x = 3;
    enemy.z = 0;
    player.gold = 5000;

    // Buy component leather_boots (310) then upgrade to windstrider_boots (1050 -> effective 740)
    expect(sim.buyItem("leather_boots").ok).toBe(true);
    expect(player.gold).toBe(5000 - 310);
    expect(sim.buyItem("windstrider_boots").ok).toBe(true);
    expect(player.gold).toBe(5000 - 1050);
    expect(sim.getHudSnapshot().player.itemIds).toEqual(["windstrider_boots"]);

    // Single-boots rule blocks buying steel_greaves while wearing windstrider_boots
    expect(sim.buyItem("steel_greaves").ok).toBe(false);

    // Undo within 12s restores exact gold & previous leather_boots
    expect(sim.getHudSnapshot().canUndoPurchase).toBe(true);
    expect(sim.undoLastPurchase().ok).toBe(true);
    expect(player.gold).toBe(5000 - 310);
    expect(sim.getHudSnapshot().player.itemIds).toEqual(["leather_boots"]);

    // Sell refund 65%
    expect(sim.sellItem(0).ok).toBe(true);
    expect(sim.getHudSnapshot().player.itemIds).toEqual([]);

    // Verify quick-buy suggestions
    const quickBuys = sim.getQuickBuySuggestions();
    expect(quickBuys.length).toBeGreaterThan(0);

    // Purchase every one of the 50 items and trigger every one of the 24 active items
    let activeTriggered = 0;
    for (const item of ITEMS) {
      player.itemIds = [];
      player.gold = 10000;
      player.gearCd = {};
      player.lastHeroHitTime = -999;

      const buyRes = sim.buyItem(item.id);
      expect(buyRes.ok, `buyItem(${item.id}) failed: ${buyRes.reasonZh}`).toBe(true);
      expect(sim.getHudSnapshot().player.itemIds).toContain(item.id);

      if (item.active) {
        if (item.active.activeEffectKey === "reset") {
          player.skillCooldowns[0] = 5;
        }
        if (item.active.activeEffectKey === "cleanse") {
          player.stun = 1.5; // Verify usable while stunned!
        }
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
        // Advance briefly for delayed effects (e.g. meteor)
        for (let k = 0; k < 35; k++) sim.step(FIXED_DT);
      }
    }
    expect(activeTriggered).toBe(24);
    assertNoNaNInSnapshot(sim.getRenderSnapshot());
  });

  it("runs a full 5v5 AI match for 180 seconds with waves, camps, runes, boss, leveling, shopping, and combat without NaN", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "hard",
      seed: 20261213,
      autoPlay: true,
      autoLearn: true,
    });

    let sawMinions = false;
    let sawNeutrals = false;
    let sawActiveRune = false;
    let sawBoss = false;

    const totalTicks = 180 * 30; // 180 seconds at 30 Hz = 5,400 ticks
    for (let tick = 0; tick < totalTicks; tick++) {
      sim.step(FIXED_DT);
      if (tick % 300 === 0) {
        const snap = sim.getRenderSnapshot();
        if (snap.minions.length > 0) sawMinions = true;
        if (snap.neutrals.length > 0) sawNeutrals = true;
        if (snap.runes.some((r) => r.active)) sawActiveRune = true;
        if (snap.neutrals.some((n) => n.isBoss && !n.dead)) sawBoss = true;
        sim.consumeEvents();
      }
      if (sim.getHudSnapshot().winner !== null) break;
    }

    const hud = sim.getHudSnapshot();
    const snap = sim.getRenderSnapshot();
    assertNoNaNInSnapshot(snap);

    expect(hud.timeSec).toBeGreaterThanOrEqual(179.9);
    expect(sawMinions).toBe(true);
    expect(sawNeutrals).toBe(true);
    expect(sawActiveRune).toBe(true);
    expect(sawBoss).toBe(true);

    // Heroes should have leveled up, bought items, and damaged towers or scored kills
    const maxLevel = Math.max(...hud.heroes.map((h) => h.level));
    const totalItemsBought = hud.heroes.reduce((acc, h) => acc + h.itemIds.length, 0);
    const totalKills = hud.scores[0] + hud.scores[1];
    const damagedTowers = hud.towers.filter((t) => t.hp < t.maxHp || t.dead).length;

    expect(maxLevel).toBeGreaterThanOrEqual(5);
    expect(totalItemsBought).toBeGreaterThanOrEqual(10);
    expect(totalKills + damagedTowers).toBeGreaterThan(0);
  });
});
