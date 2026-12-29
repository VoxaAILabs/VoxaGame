import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { meetsGodotMinimumVersion, minimumGodotVersionForTemplate } from "@pressmake/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { TrajectoryPoint } from "../../../playtest/src/core-assertions.js";
import { readTemplateAssetConsumers } from "../../../protocol/src/node/template-asset-consumer.js";
import { Godot4EngineAdapter } from "./adapter.js";
import { runGodotHeadless } from "./runner.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const godotPath = process.env.PRESSMAKE_GODOT_BIN;
const engine = new Godot4EngineAdapter(godotPath ? { godotPath } : {});
const environment = await engine.detectEnvironment();

// Sample the initial scene after _ready, then disturb both simulation and rendered state.
const starters = [
  {
    id: "lantern-hopper",
    script: "scripts/main.gd",
    state: "player_pos, player_vel, collected[0]",
    disturb: ["player_pos = Vector2.ZERO", "player_vel = Vector2.ONE", "collected[0] = true"],
  },
  {
    id: "puzzle-room-3d",
    script: "scripts/main.gd",
    state: "player_cell, crate_cells[0], player_mesh.position, crate_a_mesh.position, crate_b_mesh.position, crystal_mesh.position, camera.fov",
    disturb: [
      "player_cell = Vector2i.ONE", "crate_cells[0] = Vector2i.ZERO", "player_mesh.position = Vector3.ONE",
      "crate_a_mesh.position = Vector3.ONE", "crate_b_mesh.position = Vector3.ONE", "crystal_mesh.position = Vector3.ONE",
      "camera.fov = 65.0",
    ],
  },
  {
    id: "forward-plus-3d",
    script: "scripts/Main.gd",
    state: "car_x, car_z, car_yaw, car_root.transform, active_cam_mode, camera.global_transform, camera.fov",
    disturb: ["car_x = -4.0", "car_z = -90.0", "car_yaw = 0.5", "active_cam_mode = 2", "_sync_car_and_camera(0.016, true)"],
  },
];

async function scaffold(id: string) {
  const root = await mkdtemp(path.join(tmpdir(), "godot-restart-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  await engine.scaffold(project, id, id);
  return { root, project };
}

it("pins the LF-normalized Lantern Hopper consumer for both stock predecessors", async () => {
  // Non-JS consumers support one previousHash per rule. Distribution graphs do not match script hashes.
  const rules = (await readTemplateAssetConsumers(templates))
    .filter(rule => rule.template === "lantern-hopper" && rule.slotId === "hero-lantern");
  const script = await readFile(path.join(templates, "lantern-hopper/scripts/main.gd"), "utf8");
  const currentHash = createHash("sha256").update(script.replace(/\r\n/g, "\n")).digest("hex");
  expect(rules.map(rule => rule.previousHash)).toEqual(expect.arrayContaining([
    "8dfea730a8be32d403fefe7c58ead63d957007a705caa8da54f9f8eb56e75e69",
    "fd192e3d16975751bce1667726d6643b31625f2f5646e7dfe5c737fbdf7939f4",
  ]));
  for (const rule of rules) expect(rule).toMatchObject({ file: "scripts/main.gd", currentHash });
});

function heroBounds(points: readonly TrajectoryPoint[]) {
  const first = points.find(point => point.tick === 1 && point.snapshot.phase === "playing");
  return first?.snapshot.objects.find(object => object.objectId === "hero-explorer")?.screenBounds;
}

function unavailableReason(id: string) {
  if (!environment.found) return "Godot not installed. Set GODOT_PATH to run the real restart tests.";
  const minimum = minimumGodotVersionForTemplate(id);
  if (environment.version && !meetsGodotMinimumVersion(environment.version, minimum)) {
    return `Requires Godot ${minimum}+ for ${id}.`;
  }
}

for (const { id, script, state, disturb } of starters) {
  describe(id, () => {
    it("resets typed arrays without untyped conditional array literals", async () => {
      const source = (await readFile(path.join(templates, id, script), "utf8")).replace(/\r\n/g, "\n");
      const reset = source.match(/^func _reset_run\([^\n]+\n(?:[ \t].*\n|\n)*/m)?.[0];
      expect(reset).toMatch(/recent_events\.clear\(\)\s+if auto_play:\s+recent_events\.append\("game_restart"\)/);
      expect(source).toMatch(/^var recent_events:\s*Array\[String\]/m);
      const fields = new Set(Array.from(source.matchAll(/\bvar\s+(\w+)\s*:\s*Array\[/g), match => match[1]));
      const assignments = source.replace(/\\\n/g, " ").matchAll(/^\s*(?:self\.)?(\w+)\s*=\s*(\([^)]*\)|.+)/gm);
      for (const [, field, value] of assignments) {
        if (fields.has(field)) expect(value, field).not.toMatch(/(?:^\(?\s*\[.*\]\s+if\b|\bif\b.*\belse\s*\[)/s);
      }
    });

    const skipReason = unavailableReason(id);

    for (const seed of [71, 0]) {
      const autoPlay = seed === 71;
      it(`resets to ${autoPlay ? "playing" : "menu"} with seed ${seed} in headless Godot`, async ({ skip }) => {
        if (skipReason) skip(skipReason);
        const { project } = await scaffold(id);
        const file = path.join(project, script);
        const source = await readFile(file, "utf8");
        const probe = `
func _probe_reset() -> void:
	var initial := [${state}]
	${disturb.join("\n\t")}
	tick = 99
	score = 10
	phase = "${autoPlay ? "menu" : "playing"}"
	recent_events.append("PREV")
	_reset_run(${seed}, ${autoPlay})
	print("RESET ", JSON.stringify({
		"seed": run_seed, "phase": phase, "tick": tick, "score": score, "events": recent_events,
		"initial": initial, "after": [${state}],
	}))
`;
        await writeFile(file, source.replace("func _ready() -> void:", '$&\n\tcall_deferred("_probe_reset")') + probe);
        const run = await runGodotHeadless(environment.executablePath!, project, { frames: 12 });
        // A GDScript exception can still exit with status zero.
        expect(run.errors, run.output).toEqual([]);
        expect(run.exitCode).toBe(0);
        const line = run.output.match(/^RESET (.+)$/m)?.[1];
        expect(line, run.output).toBeDefined();
        const { initial, after, ...summary } = JSON.parse(line!);
        expect(summary).toEqual({
          seed, phase: autoPlay ? "playing" : "menu", tick: 0, score: 0, events: autoPlay ? ["game_restart"] : [],
        });
        expect(after).toEqual(initial);
      }, 100_000);
    }

    it("passes all 12 desktop and mobile Web replay assertions", async ({ skip }) => {
      if (skipReason) skip(skipReason);
      if (!environment.webTemplatesInstalled) skip("Godot Web export templates are not installed.");
      const { PlaywrightPlaytestRunner } = await import("../../../playtest/src/runner.js");
      // Observe the original verifier's inputs. The evidence file only includes bounds on failures.
      const restart = id === "puzzle-room-3d"
        ? vi.spyOn(await import("../../../playtest/src/core-assertions.js"), "evaluateRestartCleanliness")
        : undefined;
      if (restart) onTestFinished(() => { restart.mockRestore(); });
      const { root, project } = await scaffold(id);
      const artifact = await engine.build(project, path.join(root, "web"), { timeoutMs: 60_000 });
      const profile = engine.playtestProfile({
        projectId: id, name: id, engineId: engine.id, skeletonId: id,
        servingProfile: "standard-static", createdAt: new Date().toISOString(),
      });
      const evidence = await new PlaywrightPlaytestRunner({ headless: true }).run({
        artifact, profile, seed: 42, startSceneId: profile.defaultSceneId, evidenceOutputDir: path.join(root, "proof"),
      });
      expect(evidence.assertions.filter(check => !check.passed)).toEqual([]);
      expect(evidence.consoleErrors).toEqual([]);
      expect(evidence.pageErrors).toEqual([]);
      expect(evidence.verificationLevel).toBe("gameplay_verified");
      expect(evidence.promotable).toBe(true);
      expect(evidence.assertions).toHaveLength(12);
      expect(profile.viewports.map(v => v.id)).toEqual(["desktop", "mobile"]);
      if (restart) expect(restart).toHaveBeenCalledTimes(2);
      for (const [index, viewport] of profile.viewports.entries()) {
        const checks = evidence.assertions.filter(check => check.viewportId === viewport.id && check.mandatory);
        expect(checks).toContainEqual(expect.objectContaining({ id: "restart_resets_state_cleanly", passed: true }));
        expect(checks.map(check => check.id).sort()).toEqual([...profile.mandatoryAssertions].sort());
        if (restart) {
          const [, , , control, replay] = restart.mock.calls[index]!;
          const baseline = heroBounds(control);
          expect(baseline, viewport.id).toBeDefined();
          expect(heroBounds(replay.points), viewport.id).toEqual(baseline);
        }
      }
    }, 300_000);
  });
}
