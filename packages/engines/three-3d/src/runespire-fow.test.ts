import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createRunespireSim,
  FIXED_DT,
  FOG_GRID_SIZE,
  sampleFogBufferAtWorld,
  type SimUnit,
  type SimWorldState,
} from "../templates/runespire-vale/src/sim/index.ts";
import { RunespireMinimapRenderer } from "../templates/runespire-vale/src/ui/minimap.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.resolve(__dirname, "../templates/runespire-vale");

function getInternalWorld(sim: ReturnType<typeof createRunespireSim>): SimWorldState {
  return (sim as unknown as { world: SimWorldState }).world;
}

function getInternalCallbacks(sim: ReturnType<typeof createRunespireSim>): {
  emit: (type: string, src: SimUnit, tgt: SimUnit | null, extra?: Record<string, unknown>) => void;
  shoot: (attacker: SimUnit, target: SimUnit) => void;
} {
  return (sim as unknown as { cb: { emit: (type: string, src: SimUnit, tgt: SimUnit | null, extra?: Record<string, unknown>) => void; shoot: (attacker: SimUnit, target: SimUnit) => void } }).cb;
}

describe("runespire-vale Fog of War & default AI difficulty invariants", () => {
  it("Probe 1: aligns Sentry Ward 5m vision across sim.visible(), 168x168 fogGrid, and RenderSnapshot", () => {
    const sim = createRunespireSim({
      playerHeroId: "elara",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 1001,
    });
    const w = getInternalWorld(sim);

    // Park all azure mobile units in base so ONLY the Sentry Ward reveals mid
    for (const u of w.units) {
      if (u.team === 0 && (u.type === "hero" || u.type === "creep" || u.type === "ranged")) {
        u.x = -42;
        u.z = 42;
      }
    }

    const player = w.player;
    player.x = -2;
    player.z = 2;
    const placeRes = sim.castUtility("ward_sentry", {
      kind: "circle_aoe",
      dirX: 1,
      dirZ: -1,
      targetX: 0,
      targetZ: 0,
    });
    expect(placeRes.ok).toBe(true);

    player.x = -42;
    player.z = 42;

    const ward = w.wards[0]!;
    expect(ward.vision).toBe(5);

    const enemy = w.heroes.find((h) => h.team === 1)!;
    enemy.dead = false;
    enemy.veil = 0;

    // Enemy at 8.0m from Sentry Ward (outside 5m sight, inside old buggy 12m BASE_VISION.ward)
    enemy.x = 5.66;
    enemy.z = -5.66;

    const fog = sim.getFogOfWarGrid();
    expect(sim.visible(enemy, 0)).toBe(false);
    expect(sampleFogBufferAtWorld(fog, enemy.x, enemy.z)).toBe(0);
    expect(sampleFogBufferAtWorld(fog, 0, 0)).toBe(1);

    // Enemy at 3.5m from Sentry Ward (inside 5m sight) MUST be visible in both sim & fogGrid
    enemy.x = 2.47;
    enemy.z = -2.47;
    expect(sim.visible(enemy, 0)).toBe(true);
    expect(sampleFogBufferAtWorld(fog, enemy.x, enemy.z)).toBeGreaterThan(0.5);

    // RenderSnapshot shares the exact same unified 168x168 fogGrid & exploredGrid
    const snap = sim.getRenderSnapshot();
    expect(snap.fogGrid?.length).toBe(FOG_GRID_SIZE * FOG_GRID_SIZE);
    expect(snap.exploredGrid?.length).toBe(FOG_GRID_SIZE * FOG_GRID_SIZE);
    expect(sampleFogBufferAtWorld(snap.fogGrid, 5.66, -5.66)).toBe(0);
  });

  it("Probe 2: blocks damage popup leaks on blind AoE, attack VFX leaks from fog, and spatial kill VFX in deep fog while keeping global killFeed", () => {
    const sim = createRunespireSim({
      playerHeroId: "lyra",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 2002,
    });
    sim.levelUpSkill(0);
    const w = getInternalWorld(sim);
    const cb = getInternalCallbacks(sim);

    for (const u of w.units) {
      if (u.team === 0 && (u.type === "hero" || u.type === "creep" || u.type === "ranged")) {
        u.x = -42;
        u.z = 42;
      }
    }

    const player = w.player;
    const enemy = w.heroes.find((h) => h.team === 1)!;
    const tree = w.topology.trees.find((t) => Math.abs(t.x) < 20 && Math.abs(t.z) < 20)!;
    player.x = tree.x - 3.5;
    player.z = tree.z;
    enemy.x = tree.x + 3.5;
    enemy.z = tree.z;
    enemy.hp = 1000;
    enemy.maxHp = 1000;
    enemy.turnAt = 9999;

    expect(sim.visible(enemy, 0)).toBe(false);
    sim.consumeEvents();

    // 2a. Blind Lyra Q into fog behind tree deals damage, but leaks ZERO popups & ZERO hit VFX
    const castRes = sim.castSkill(0, {
      kind: "circle_aoe",
      dirX: 1,
      dirZ: 0,
      targetX: enemy.x,
      targetZ: enemy.z,
    });
    expect(castRes.ok).toBe(true);

    let leakedPopups = 0;
    let leakedHitVfx = 0;
    for (let i = 0; i < 30; i++) {
      sim.step(FIXED_DT);
      const ev = sim.consumeEvents();
      for (const p of ev.popups) {
        if (Math.hypot(p.x - enemy.x, p.z - enemy.z) < 2.5) leakedPopups++;
      }
      for (const v of ev.vfx) {
        if (v.kind === "hit" && v.targetId === enemy.id) leakedHitVfx++;
      }
    }
    expect(enemy.hp).toBeLessThan(1000);
    expect(leakedPopups).toBe(0);
    expect(leakedHitVfx).toBe(0);

    // 2b. Hidden enemy attacking visible player from behind tree leaks ZERO attack VFX from fog
    enemy.x = tree.x + 3.5;
    enemy.z = tree.z;
    enemy.range = 10;
    enemy.attackLeft = 0;
    player.x = tree.x - 3.5;
    player.z = tree.z;
    sim.consumeEvents();
    expect(sim.visible(enemy, 0)).toBe(false);
    expect(sim.visible(player, 0)).toBe(true);

    cb.shoot(enemy, player);
    const atkEvs = sim.consumeEvents();
    expect(atkEvs.vfx.filter((v) => v.kind === "attack" && v.sourceId === enemy.id)).toHaveLength(0);

    // 2c. Enemy killed in deep fog leaks ZERO 3D kill VFX, while global killFeed & audio still announce
    const deepEnemy = w.heroes.find((h) => h.team === 1 && h !== enemy)!;
    deepEnemy.x = 30;
    deepEnemy.z = -30;
    const beast = w.units.find((u) => u.type === "beast" && !u.dead)!;
    beast.x = 31;
    beast.z = -30;
    sim.consumeEvents();
    expect(sim.visible(deepEnemy, 0)).toBe(false);

    const feedBefore = sim.getHudSnapshot().killFeed.length;
    cb.emit("kill", beast, deepEnemy, { amount: 250 });
    const killEvs = sim.consumeEvents();
    expect(killEvs.vfx.filter((v) => v.kind === "kill")).toHaveLength(0);
    expect(killEvs.audio.some((a) => a.kind === "kill")).toBe(true);
    expect(sim.getHudSnapshot().killFeed.length).toBe(feedBefore + 1);
  });

  it("Probe 3: hides fogged river runes and prevents live enemy camp clearing from leaking through minimap fog memory", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 3003,
    });
    const w = getInternalWorld(sim);

    // Activate river rune at (-9, -9) while all azure units are parked in base
    for (const u of w.units) {
      if (u.team === 0 && (u.type === "hero" || u.type === "creep" || u.type === "ranged")) {
        u.x = -42;
        u.z = 42;
      }
    }
    w.runes[0].active = true;
    const snapFogged = sim.getRenderSnapshot();
    expect(snapFogged.runes[0]!.visibleToPlayer).toBe(false);

    // Move player next to rune (-9, -9) -> rune becomes visible
    w.player.x = -9;
    w.player.z = -7;
    const snapLit = sim.getRenderSnapshot();
    expect(snapLit.runes[0]!.visibleToPlayer).toBe(true);

    // Enemy camp in deep fog: clear its stacks in simulation and verify minimap camp memory does NOT leak
    const enemyCamp = w.camps.find((c) => c.x > 15 && c.z < 0)!;
    expect(enemyCamp).toBeDefined();
    w.player.x = -42;
    w.player.z = 42;

    const minimap = new RunespireMinimapRenderer(320);
    const campMemory = (minimap as unknown as { campLastKnownActive: Map<number, boolean> }).campLastKnownActive;
    const drawCampPips = (
      minimap as unknown as {
        drawCampPips: (
          ctx: Record<string, unknown>,
          size: number,
          hud: ReturnType<typeof sim.getHudSnapshot>,
          ren: ReturnType<typeof sim.getRenderSnapshot>,
        ) => void;
      }
    ).drawCampPips.bind(minimap);
    const noopCtx = {
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
    };

    // Frame 1: camp is alive and in fog -> remembered as active
    drawCampPips(noopCtx, 320, sim.getHudSnapshot(), sim.getRenderSnapshot());
    expect(campMemory.get(enemyCamp.id)).toBe(true);

    // Enemy clears camp in fog (stacks -> 0, camp.visible === false) -> memory MUST stay true (no maphack!)
    enemyCamp.stacks = 0;
    const afterClearSnap = sim.getRenderSnapshot();
    const campSnap = afterClearSnap.camps!.find((c) => c.id === enemyCamp.id)!;
    expect(campSnap.visible).toBe(false);
    drawCampPips(noopCtx, 320, sim.getHudSnapshot(), afterClearSnap);
    expect(campMemory.get(enemyCamp.id)).toBe(true);

    // Player walks up to scout the empty camp -> now visible, memory updates to false!
    w.player.x = enemyCamp.x - 2;
    w.player.z = enemyCamp.z;
    const scoutedSnap = sim.getRenderSnapshot();
    expect(scoutedSnap.camps!.find((c) => c.id === enemyCamp.id)!.visible).toBe(true);
    drawCampPips(noopCtx, 320, sim.getHudSnapshot(), scoutedSnap);
    expect(campMemory.get(enemyCamp.id)).toBe(false);
  });

  it("Probe 4: defaults AI difficulty to novice (difficultyIndex = 0) across sim and config.json while keeping allied bots normal", async () => {
    const sim = createRunespireSim();
    const hud = sim.getHudSnapshot();
    expect(hud.difficultyId).toBe("novice");

    const w = getInternalWorld(sim);
    const enemyHero = w.heroes.find((h) => h.team === 1)!;
    const allyBot = w.heroes.find((h) => h.team === 0 && !h.isPlayer)!;
    expect(enemyHero.brain.id).toBe("novice");
    expect(allyBot.brain.id).toBe("normal");

    const cfgRaw = await readFile(path.join(TEMPLATE_ROOT, "src/config.json"), "utf8");
    const cfg = JSON.parse(cfgRaw) as {
      specs: Array<{ key: string; defaultValue: unknown }>;
      values: { difficultyIndex: number };
    };
    const diffSpec = cfg.specs.find((s) => s.key === "difficultyIndex");
    expect(diffSpec?.defaultValue).toBe(0);
    expect(cfg.values.difficultyIndex).toBe(0);
  });

  it("Probe 5: prevents joystick Walk-A from firing through fog on the tick the hero ducks behind a tree", () => {
    const sim = createRunespireSim({
      playerHeroId: "lyra",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 5005,
    });
    const w = getInternalWorld(sim);
    for (const u of w.units) {
      if (u.team === 0 && (u.type === "hero" || u.type === "creep" || u.type === "ranged")) {
        u.x = -42;
        u.z = 42;
      }
    }

    const player = w.player;
    const enemy = w.heroes.find((h) => h.team === 1)!;
    // Pick a highland tree on the enemy side (>18m from azure buildings) where stepping -Z by 0.14m breaks LOS
    const tree = w.topology.trees.find((t) => {
      if (t.x < 4 || t.z > -4 || Math.abs(t.x) >= 34 || Math.abs(t.z) >= 34) return false;
      const zLine = t.z + t.radius + 0.03;
      if (
        w.topology.sampleElevationTier(t.x - 2.8, zLine) !== 1 ||
        w.topology.sampleElevationTier(t.x + 2.8, zLine) !== 1
      ) {
        return false;
      }
      if (w.buildings.some((b) => b.team === 0 && Math.hypot(b.x - t.x, b.z - t.z) < 18)) return false;
      player.x = t.x - 2.8;
      player.z = zLine;
      enemy.x = t.x + 2.8;
      enemy.z = zLine;
      if (!sim.visible(enemy, 0)) return false;
      player.z = zLine - 0.14;
      return !sim.visible(enemy, 0);
    })!;
    expect(tree).toBeDefined();
    // Place player & enemy horizontally across the tree at z = tree.z + tree.radius + 0.03
    enemy.x = tree.x + 2.8;
    enemy.z = tree.z + tree.radius + 0.03;
    enemy.turnAt = 9999;
    player.x = tree.x - 2.8;
    player.z = tree.z + tree.radius + 0.03;
    player.attackLeft = 0;

    // Ensure target is visible initially and lock focus
    expect(sim.visible(enemy, 0)).toBe(true);
    expect(sim.issueBasicAttack("hero", enemy.id).ok).toBe(true);
    player.attackLeft = 0;
    sim.consumeEvents();

    // Move player in -Z direction (~0.18m) so the sightline midpoint drops inside tree.radius on this tick
    sim.setMoveVector(0, -1);
    sim.step(FIXED_DT);
    const evs = sim.consumeEvents();
    expect(sim.visible(enemy, 0)).toBe(false);
    expect(evs.vfx.filter((v) => v.kind === "attack" && v.sourceId === player.id)).toHaveLength(0);
  });

  it("Probe 6: accumulates exploredGrid persistently during movement and resets cleanly on sim.reset()", () => {
    const sim = createRunespireSim({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 6006,
    });
    const w = getInternalWorld(sim);

    // Enemy jungle corner (24, -24) starts unexplored (0)
    expect(sampleFogBufferAtWorld(sim.getExploredFogGrid(), 24, -24)).toBe(0);

    // Move player to (24, -24) and step -> becomes both visible and explored
    w.player.x = 24;
    w.player.z = -24;
    sim.getFogOfWarGrid();
    expect(sampleFogBufferAtWorld(sim.getFogOfWarGrid(), 24, -24)).toBe(1);
    expect(sampleFogBufferAtWorld(sim.getExploredFogGrid(), 24, -24)).toBe(1);

    // Move player back to base -> (24, -24) is no longer currently visible, but REMAINS explored!
    w.player.x = -39;
    w.player.z = 39;
    expect(sampleFogBufferAtWorld(sim.getFogOfWarGrid(), 24, -24)).toBe(0);
    expect(sampleFogBufferAtWorld(sim.getExploredFogGrid(), 24, -24)).toBe(1);

    // Reset match -> exploredGrid is cleanly cleared back to 0 at (24, -24)!
    sim.reset({
      playerHeroId: "valerian",
      playerLane: 1,
      playerBuildIndex: 0,
      paceId: "blitz",
      difficultyId: "novice",
      seed: 6007,
    });
    expect(sampleFogBufferAtWorld(sim.getExploredFogGrid(), 24, -24)).toBe(0);
  });
});
