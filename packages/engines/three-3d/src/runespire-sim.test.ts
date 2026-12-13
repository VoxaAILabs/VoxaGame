import { describe, expect, it } from "vitest";
import { HEROES } from "../templates/runespire-vale/src/data/heroes.ts";
import { ITEMS } from "../templates/runespire-vale/src/data/items.ts";
import { MAP_TOPOLOGY, projectOntoLane, sampleLanePoint } from "../templates/runespire-vale/src/data/map-topology.ts";
import { getUiStrings } from "../templates/runespire-vale/src/i18n.ts";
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

    // Park all 10 heroes at their fountains so we strictly observe pure creep lane marching & tower bypass
    // across all 6 routes (azure/vermilion x top/mid/bot) over 180 full seconds.
    type InternalUnitLike = {
      id: number;
      kind: string;
      team: string;
      x: number;
      z: number;
      dead: boolean;
      stun: number;
      root: number;
      lane?: number;
      aiDecisionTimer?: number;
    };
    const internalWorld = (sim as unknown as {
      world: {
        heroes: InternalUnitLike[];
        minions: InternalUnitLike[];
        towers: InternalUnitLike[];
        cores: [InternalUnitLike, InternalUnitLike];
      };
    }).world;

    const maxProgressByRoute = new Map<string, number>();
    const checkpointByMinion = new Map<
      number,
      { time: number; x: number; z: number; team: string; lane: number }
    >();
    const stallViolations: string[] = [];

    const totalTicks = 180 * 30;
    for (let tick = 0; tick < totalTicks; tick++) {
      // Keep heroes safely parked at fountain so lane waves clash cleanly without hero interference
      if (tick % 10 === 0) {
        for (const h of internalWorld.heroes) {
          h.x = h.team === "azure" ? -42 : 42;
          h.z = h.team === "azure" ? 42 : -42;
          if (typeof h.aiDecisionTimer === "number") h.aiDecisionTimer = 99;
        }
      }

      sim.step(FIXED_DT);

      // Inspect every 0.5s (15 ticks)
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
        const routeKey = `${m.team}-lane${m.lane}`;
        maxProgressByRoute.set(routeKey, Math.max(maxProgressByRoute.get(routeKey) ?? 0, progress));

        // Ensure minion never clips inside any living tower or core
        for (const t of snap.towers) {
          if (t.dead) continue;
          const dist = Math.hypot(m.x - t.x, m.z - t.z);
          expect(dist, `minion ${m.id} clipped into tower ${t.id}`).toBeGreaterThanOrEqual(
            m.bodyRadius + t.bodyRadius - 0.08,
          );
        }

        // Check whether minion is in non-combat marching state (no enemy within acquire range 9.0m)
        const enemies = m.team === "azure" ? enemiesByTeam.azure : enemiesByTeam.vermilion;
        const hasNearbyEnemy = enemies.some((e) => Math.hypot(e.x - m.x, e.z - m.z) <= 9.2);
        if (hasNearbyEnemy || m.stunned || m.rooted) {
          checkpointByMinion.delete(m.id);
          continue;
        }

        const prev = checkpointByMinion.get(m.id);
        if (!prev) {
          checkpointByMinion.set(m.id, { time: now, x: m.x, z: m.z, team: m.team, lane: m.lane });
        } else if (now - prev.time >= 3.0) {
          const moved = Math.hypot(m.x - prev.x, m.z - prev.z);
          if (moved < 0.5) {
            stallViolations.push(
              `minion ${m.id} (${m.team} lane ${m.lane}) stalled at (${m.x.toFixed(2)}, ${m.z.toFixed(2)}), moved ${moved.toFixed(3)}m in 3s`,
            );
          }
          checkpointByMinion.set(m.id, { time: now, x: m.x, z: m.z, team: m.team, lane: m.lane });
        }
      }

      if (tick % 300 === 0) sim.consumeEvents();
    }

    expect(stallViolations, `Stalled minions detected:\n${stallViolations.join("\n")}`).toEqual([]);

    // Every single one of the 6 routes MUST cleanly bypass both its own Tier 2 (0.159) & Tier 1 (0.335) towers
    // and advance all the way to the mid-lane clash zone (>= 0.45 * laneLen)
    for (const team of ["azure", "vermilion"] as const) {
      for (const lane of [0, 1, 2] as const) {
        const laneLen = MAP_TOPOLOGY.lanes[lane]!.totalLength;
        const routeKey = `${team}-lane${lane}`;
        const reached = maxProgressByRoute.get(routeKey) ?? 0;
        expect(
          reached,
          `Route ${routeKey} only reached ${reached.toFixed(1)}m / ${laneLen.toFixed(1)}m`,
        ).toBeGreaterThanOrEqual(laneLen * 0.45);
      }
    }

    // Dead-center head-on tower bypass test for heroes/units on all 3 lanes (lateral = 0)
    const nav = createNavGrid(MAP_TOPOLOGY);
    const allBuildings: DynamicObstacleCircle[] = MAP_TOPOLOGY.towers.map((t, idx) => ({
      id: 100 + idx,
      x: t.position.x,
      z: t.position.z,
      radius: t.bodyRadius,
      alive: true,
    }));
    for (const lane of [0, 1, 2] as const) {
      const laneLen = MAP_TOPOLOGY.lanes[lane]!.totalLength;
      const towerDist = laneLen * 0.159;
      const startPt = sampleLanePoint(lane, "azure", towerDist - 4.0, 0);
      const goalPt = sampleLanePoint(lane, "azure", towerDist + 5.0, 0);
      const body = {
        id: 500 + lane,
        x: startPt.x,
        z: startPt.z,
        yaw: 0,
        bodyRadius: 0.62,
        currentSpeed: 0,
      };
      for (let step = 0; step < 120; step++) {
        applyContinuousMove(nav, body, goalPt.x - body.x, goalPt.z - body.z, 5.2, FIXED_DT, allBuildings);
        expect(isPositionBlocked(nav, body.x, body.z, body.bodyRadius, allBuildings)).toBe(false);
      }
      const finalArc = projectOntoLane(lane, body);
      expect(finalArc, `Dead-center hero failed to pass lane ${lane} tower`).toBeGreaterThan(towerDist + 2.5);
    }
  });

  it("strictly prioritizes enemy heroes on Main Attack, prevents mode poisoning, supports dedicated Creep/Tower keys, and enables smooth Walk-A", () => {
    // Test with a MELEE hero (valerian, range ~2.25) so an enemy hero at 5.0m is OUTSIDE basic attack range
    // while enemy minion (2.0m) and enemy tower (3.0m) are CLOSER / INSIDE range!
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

    // Step 2s so first wave spawns
    for (let i = 0; i < 60; i++) sim.step(FIXED_DT);

    type MutableUnit = {
      id: number;
      isPlayer?: boolean;
      team: string;
      kind: string;
      x: number;
      z: number;
      elevationTier: number;
      hp: number;
      maxHp: number;
      dead: boolean;
      range: number;
      targetId: number | null;
      attackLeft: number;
      hasMoveGoal?: boolean;
      aiDecisionTimer?: number;
    };
    const placeUnit = (u: MutableUnit, x: number, z: number): void => {
      u.x = x;
      u.z = z;
      u.elevationTier = MAP_TOPOLOGY.sampleElevationTier(x, z);
    };
    const internalWorld = (sim as unknown as {
      world: {
        heroes: MutableUnit[];
        minions: MutableUnit[];
        towers: Array<MutableUnit & { lane: number; tier: number }>;
      };
    }).world;

    const player = internalWorld.heroes.find((h) => h.isPlayer)!;
    const enemyHeroes = internalWorld.heroes.filter((h) => h.team === "vermilion");
    const enemyHeroA = enemyHeroes[0]!;
    const enemyHeroB = enemyHeroes[1]!;
    const enemyMinion = internalWorld.minions.find((m) => m.team === "vermilion" && !m.dead)!;
    const enemyOuterMid = internalWorld.towers.find(
      (t) => t.team === "vermilion" && t.lane === 1 && t.tier === 1,
    )!;

    // Move unrelated heroes far away so test scenario is isolated
    for (const h of internalWorld.heroes) {
      if (h.id !== player.id && h.id !== enemyHeroA.id && h.id !== enemyHeroB.id) {
        h.x = h.team === "azure" ? -43 : 43;
        h.z = h.team === "azure" ? 43 : -43;
      }
      if (typeof h.aiDecisionTimer === "number") h.aiDecisionTimer = 99;
    }

    // Scenario A:
    // Player near enemy outer mid tower (3.0m away), enemy minion (2.0m away, inside melee range!),
    // enemy hero A (5.0m away, OUTSIDE melee range +2.75m!).
    player.x = enemyOuterMid.x - 3.0;
    player.z = enemyOuterMid.z;
    enemyMinion.x = player.x + 2.0;
    enemyMinion.z = player.z + 0.2;
    enemyMinion.hp = 150;
    enemyHeroA.x = player.x + 5.0;
    enemyHeroA.z = player.z;
    enemyHeroA.hp = enemyHeroA.maxHp;
    enemyHeroB.x = 40;
    enemyHeroB.z = -40;
    sim.step(FIXED_DT);

    // First tap Creep ("minion") and Tower ("tower") to verify neither poisons Main Attack!
    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(player.targetId).toBe(enemyMinion.id);

    expect(sim.issueBasicAttack("tower").ok).toBe(true);
    expect(player.targetId).toBe(enemyOuterMid.id);

    // Pre-lock stale minion target again, then trigger Main Attack ("auto")
    player.targetId = enemyMinion.id;
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHeroA.id);
    expect(sim.getHudSnapshot().player.targetId).toBe(enemyHeroA.id);

    // Scenario B: Two enemy heroes inside lock radius -> lowest_hp vs nearest
    enemyHeroA.x = player.x + 3.2;
    enemyHeroA.z = player.z;
    enemyHeroA.hp = enemyHeroA.maxHp; // higher HP, closer
    enemyHeroB.x = player.x + 5.8;
    enemyHeroB.z = player.z;
    enemyHeroB.hp = 140; // lower HP, farther
    sim.step(FIXED_DT);

    sim.setTargetPriority("lowest_hp");
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHeroB.id);

    sim.setTargetPriority("nearest");
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHeroA.id);

    // Scenario C: No enemy hero in lock radius -> Main Attack falls back to minion, then tower
    enemyHeroA.x = 42;
    enemyHeroA.z = -42;
    enemyHeroB.x = 42;
    enemyHeroB.z = -42;
    sim.step(FIXED_DT);

    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyMinion.id);

    // Dedicated Tower key still locks enemy outer tower even while minion is alive
    expect(sim.issueBasicAttack("tower").ok).toBe(true);
    expect(player.targetId).toBe(enemyOuterMid.id);

    // Remove nearby minions -> Main Attack falls back cleanly to enemy outer tower
    for (const m of internalWorld.minions) {
      if (m.team === "vermilion") {
        m.x = 42;
        m.z = -42;
      }
    }
    sim.step(FIXED_DT);
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyOuterMid.id);

    // Scenario D: Walk-A (chase enemy hero -> interrupt via joystick -> release stays stopped -> re-tap Attack re-locks!)
    placeUnit(player, -10, 10);
    placeUnit(enemyHeroA, -5.5, 5.5); // ~6.36m along open mid-lane highland diagonal (same elevationTier = 1)
    enemyHeroA.hp = enemyHeroA.maxHp;
    enemyHeroA.targetId = null;
    enemyHeroA.hasMoveGoal = false;
    sim.step(FIXED_DT);

    // 1. Tap Main Attack -> locks enemyHeroA and starts chasing toward (+X, -Z)
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHeroA.id);
    const startDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    const chasedDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    expect(chasedDist).toBeLessThan(startDist - 1.0);

    // 2. Push left joystick away (-X, +Z along mid lane) -> immediately interrupts chase and kites away
    sim.setMoveVector(-0.707, 0.707);
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    const kitedDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    expect(kitedDist).toBeGreaterThan(chasedDist + 1.0);

    // 3. Release joystick -> player stays stopped (does NOT snap back toward enemyHeroA)
    sim.clearMoveVector();
    const stoppedX = player.x;
    const stoppedZ = player.z;
    for (let i = 0; i < 10; i++) sim.step(FIXED_DT);
    expect(Math.hypot(player.x - stoppedX, player.z - stoppedZ)).toBeLessThan(0.05);

    // 4. Tap Main Attack again -> immediately re-locks enemyHeroA and resumes chasing/attacking!
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHeroA.id);
    const relockStartDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    for (let i = 0; i < 12; i++) sim.step(FIXED_DT);
    const relockEndDist = Math.hypot(enemyHeroA.x - player.x, enemyHeroA.z - player.z);
    expect(relockEndDist).toBeLessThan(relockStartDist - 1.0);

    // 5. While holding joystick with enemyHeroA inside attack range, tapping Main Attack fires immediately
    placeUnit(enemyHeroA, player.x + 1.4, player.z - 1.4);
    player.attackLeft = 0;
    const hpBefore = enemyHeroA.hp;
    sim.setMoveVector(-0.707, 0.707);
    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    for (let i = 0; i < 10; i++) sim.step(FIXED_DT);
    expect(enemyHeroA.hp).toBeLessThan(hpBefore);
    sim.clearMoveVector();

    // Verify bilingual Guide copy has zero legacy ground-click-to-move strings
    const zhGuide = JSON.stringify(getUiStrings("zh-CN").guide);
    const enGuide = JSON.stringify(getUiStrings("en").guide);
    expect(zhGuide).not.toMatch(/右键点击地面|点击地面移动/);
    expect(enGuide).not.toMatch(/right-click.*ground|click ground to move/i);
  });

  it("never moves backward when heroes or neutrals switch direction beside a tower (P1 bypass regression)", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 20261216,
      autoPlay: false,
      autoLearn: false,
    });

    // Step 15s so jungle camps spawn cleanly
    for (let i = 0; i < 450; i++) sim.step(FIXED_DT);

    type MutableHero = {
      id: number;
      isPlayer: boolean;
      team: string;
      x: number;
      z: number;
      bodyRadius: number;
      elevationTier: number;
      dead: boolean;
      stun: number;
      root: number;
    };
    type MutableNeutral = {
      id: number;
      x: number;
      z: number;
      homeX: number;
      homeZ: number;
      bodyRadius: number;
      elevationTier: number;
      dead: boolean;
      stun: number;
      root: number;
      leashing: boolean;
      aggroTargetId: number | null;
      leashRadius: number;
    };
    type MutableTower = {
      id: number;
      team: string;
      lane: number;
      tier: number;
      x: number;
      z: number;
      bodyRadius: number;
      dead: boolean;
    };
    const internalWorld = (sim as unknown as {
      world: {
        heroes: MutableHero[];
        neutrals: MutableNeutral[];
        towers: MutableTower[];
      };
    }).world;

    const player = internalWorld.heroes.find((h) => h.isPlayer)!;
    const azureMidOuter = internalWorld.towers.find(
      (t) => t.team === "azure" && t.lane === 1 && t.tier === 1,
    )!;
    expect(azureMidOuter.dead).toBe(false);

    // Place Valerian west of Azure Mid Outer Tower, 0.08m outside the collision rim
    const rimDist = player.bodyRadius + azureMidOuter.bodyRadius;
    player.x = azureMidOuter.x - (rimDist + 0.08);
    player.z = azureMidOuter.z;
    player.elevationTier = MAP_TOPOLOGY.sampleElevationTier(player.x, player.z);
    player.stun = 0;
    player.root = 0;

    // Frame 1: push straight east (1, 0) into the tower
    sim.setMoveVector(1, 0);
    sim.step(FIXED_DT);

    // Frame 2..31: switch joystick to (0.52, 0.855) — EVERY single frame MUST have strictly positive projection!
    const newDx = 0.52;
    const newDz = 0.855;
    const newMag = Math.hypot(newDx, newDz);
    const ux = newDx / newMag;
    const uz = newDz / newMag;
    sim.setMoveVector(newDx, newDz);

    for (let frame = 0; frame < 30; frame++) {
      const prevX = player.x;
      const prevZ = player.z;
      sim.step(FIXED_DT);
      const proj = (player.x - prevX) * ux + (player.z - prevZ) * uz;
      expect(
        proj,
        `Hero moved backward on frame ${frame} after switching direction beside tower: proj=${proj.toFixed(5)}m`,
      ).toBeGreaterThan(0);
      const towerClearance = Math.hypot(player.x - azureMidOuter.x, player.z - azureMidOuter.z);
      expect(towerClearance).toBeGreaterThanOrEqual(rimDist - 1e-4);
    }
    sim.clearMoveVector();

    // Neutral beast beside the same tower switching from chasing (east) to returning home (south-east)
    const neutral = internalWorld.neutrals.find((n) => !n.dead)!;
    expect(neutral).toBeDefined();
    const neutralRim = neutral.bodyRadius + azureMidOuter.bodyRadius;
    neutral.x = azureMidOuter.x - (neutralRim + 0.08);
    neutral.z = azureMidOuter.z;
    neutral.elevationTier = MAP_TOPOLOGY.sampleElevationTier(neutral.x, neutral.z);
    neutral.leashing = false;
    neutral.stun = 0;
    neutral.root = 0;
    // Chase target directly east through the tower for 1 frame
    const enemyDummy = internalWorld.heroes.find((h) => h.team === "vermilion" && !h.dead)!;
    enemyDummy.x = azureMidOuter.x + 4.0;
    enemyDummy.z = azureMidOuter.z;
    neutral.aggroTargetId = enemyDummy.id;
    neutral.leashRadius = 40;
    sim.step(FIXED_DT);

    // Now switch neutral to leashing/returning home (south-east of the tower)
    const prevNx = neutral.x;
    const prevNz = neutral.z;
    neutral.leashing = true;
    neutral.aggroTargetId = null;
    // Place home direction at (0.52, 0.855) from neutral
    (neutral as { homeX: number; homeZ: number }).homeX = prevNx + 5.2;
    (neutral as { homeX: number; homeZ: number }).homeZ = prevNz + 8.55;
    sim.step(FIXED_DT);

    const homeDx = neutral.homeX - prevNx;
    const homeDz = neutral.homeZ - prevNz;
    const homeMag = Math.hypot(homeDx, homeDz);
    const neutralProj =
      ((neutral.x - prevNx) * homeDx + (neutral.z - prevNz) * homeDz) / homeMag;
    expect(
      neutralProj,
      `Neutral moved backward on first leash frame beside tower: proj=${neutralProj.toFixed(5)}m`,
    ).toBeGreaterThan(0);
  });

  it("clears expired target locks even while stunned without leaking chase paths, and preserves locks when explicit target is protected (P2 #4 & #5)", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "normal",
      seed: 20261217,
      autoPlay: false,
      autoLearn: false,
    });

    for (let i = 0; i < 60; i++) sim.step(FIXED_DT);

    type MutableUnit = {
      id: number;
      isPlayer?: boolean;
      team: string;
      x: number;
      z: number;
      elevationTier: number;
      hp: number;
      maxHp: number;
      dead: boolean;
      stun: number;
      veil: number;
      targetId: number | null;
      hasMoveGoal?: boolean;
      aiDecisionTimer?: number;
    };
    const internalWorld = (sim as unknown as {
      world: {
        heroes: MutableUnit[];
        minions: MutableUnit[];
        towers: Array<MutableUnit & { lane: number; tier: number }>;
      };
    }).world;

    const place = (u: MutableUnit, x: number, z: number): void => {
      u.x = x;
      u.z = z;
      u.elevationTier = MAP_TOPOLOGY.sampleElevationTier(x, z);
    };

    const player = internalWorld.heroes.find((h) => h.isPlayer)!;
    const enemyHero = internalWorld.heroes.find((h) => h.team === "vermilion" && !h.dead)!;
    const enemyMinion = internalWorld.minions.find((m) => m.team === "vermilion" && !m.dead)!;
    const enemyInnerMid = internalWorld.towers.find(
      (t) => t.team === "vermilion" && t.lane === 1 && t.tier === 2,
    )!;
    const enemyOuterMid = internalWorld.towers.find(
      (t) => t.team === "vermilion" && t.lane === 1 && t.tier === 1,
    )!;
    expect(enemyOuterMid.dead).toBe(false);

    // Park other heroes away
    for (const h of internalWorld.heroes) {
      if (h.id !== player.id && h.id !== enemyHero.id) {
        place(h, h.team === "azure" ? -43 : 43, h.team === "azure" ? 43 : -43);
      }
      if (typeof h.aiDecisionTimer === "number") h.aiDecisionTimer = 99;
    }

    // --- Regression #4: Lock enemy 4.67m away -> stun player -> enemy turns invisible ->
    //     targetId MUST clear immediately during stun, and after stun expires hero MUST NOT walk along stale chase path!
    place(player, -10, 10);
    place(enemyHero, -10 + 3.3, 10 - 3.3); // 4.67m along mid lane (outside melee range -> creates chase path)
    enemyHero.targetId = null;
    enemyHero.hasMoveGoal = false;
    sim.step(FIXED_DT);

    expect(sim.issueBasicAttack("auto").ok).toBe(true);
    expect(player.targetId).toBe(enemyHero.id);
    expect(player.hasMoveGoal).toBe(true);

    // Stun player and make enemy invisible simultaneously
    player.stun = 0.4;
    enemyHero.veil = 5.0;
    sim.step(FIXED_DT);

    // Bridge/HUD snapshot MUST already report targetId === null while stunned (matches hidden 3D ring)
    expect(sim.getHudSnapshot().player.targetId).toBeNull();
    expect(sim.getRenderSnapshot().heroes.find((h) => h.isPlayer)!.targetId).toBeNull();

    // Advance past stun expiry (20 ticks = 0.67s > 0.4s stun) -> ZERO residual chase movement!
    const xWhileStunned = player.x;
    const zWhileStunned = player.z;
    for (let i = 0; i < 20; i++) sim.step(FIXED_DT);
    const residualDrift = Math.hypot(player.x - xWhileStunned, player.z - zWhileStunned);
    expect(residualDrift, `Leaked chase path moved player ${residualDrift.toFixed(3)}m after stun`).toBeLessThan(0.02);

    // Independent issueMoveTo command MUST still work cleanly
    expect(sim.issueMoveTo(player.x + 3.0, player.z - 3.0).ok).toBe(true);
    for (let i = 0; i < 15; i++) sim.step(FIXED_DT);
    expect(Math.hypot(player.x - xWhileStunned, player.z - zWhileStunned)).toBeGreaterThan(1.5);

    // --- Regression #5: Explicitly clicking a protected inner tower MUST fail & preserve existing lock,
    //     NEVER falling back to auto-lock a nearby enemy hero!
    enemyHero.veil = 0;
    place(player, enemyInnerMid.x - 4.0, enemyInnerMid.z + 4.0);
    place(enemyHero, player.x + 2.5, player.z - 2.5); // visible enemy hero right next to player
    place(enemyMinion, player.x + 1.8, player.z - 1.2);
    sim.step(FIXED_DT);

    // Establish an existing lock on enemyMinion first
    expect(sim.issueBasicAttack("minion").ok).toBe(true);
    expect(player.targetId).toBe(enemyMinion.id);

    // Explicitly click protected inner tower (outer tower is still alive!)
    const clickProtected = sim.issueBasicAttack("auto", enemyInnerMid.id);
    expect(clickProtected.ok).toBe(false);
    // Original lock MUST be preserved — MUST NOT switch to nearby enemyHero!
    expect(player.targetId).toBe(enemyMinion.id);

    // Also test with no existing lock: clicking protected inner tower keeps targetId === null
    sim.stop();
    expect(player.targetId).toBeNull();
    const clickProtectedIdle = sim.issueBasicAttack("auto", enemyInnerMid.id);
    expect(clickProtectedIdle.ok).toBe(false);
    expect(player.targetId).toBeNull();
  });
});
