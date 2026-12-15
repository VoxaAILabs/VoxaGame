import path from "node:path";
import { tmpdir } from "node:os";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { Godot4EngineAdapter } from "./adapter.js";

it("accepts native settings without platform sidecars and checks supplied metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "voxa-native-"));
  try {
    const adapter = new Godot4EngineAdapter();
    await writeFile(path.join(root, "project.godot"), 'config_version=5\n[application]\nrun/main_scene="res://custom.tscn"\n');
    await writeFile(path.join(root, "custom.tscn"), '[gd_scene format=3]\n[node name="Root" type="Node"]\n');
    await copyFile(new URL("../templates/blank/export_presets.cfg", import.meta.url), path.join(root, "export_presets.cfg"));
    expect((await adapter.validate(root, { timeoutMs: 20000 })).issues).toEqual([]);
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src/config.json"), "{");
    expect((await adapter.validate(root, { timeoutMs: 20000 })).ok).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);
