import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import type { ProjectFocus, ProjectMap } from "@pressmake/core/authoring";
import { expect, it, vi } from "vitest";
import {
  buildCodexDynamicToolSpecs, createUnifiedPiHostTools, executeUnifiedHostTool, type UnifiedHostToolContext,
} from "./host-tools.js";

function context(workspaceDir: string, engineId = "phaser-2d"): UnifiedHostToolContext {
  return { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), engineId, mode: "plan", toolSurface: "unified" };
}

async function inspect(ctx: UnifiedHostToolContext, focus?: ProjectFocus): Promise<ProjectMap> {
  const result = await executeUnifiedHostTool(ctx, "pressmake_context", focus ? { action: "stage_context", focus } : {});
  expect(result.ok).toBe(true);
  return JSON.parse(result.text).projectMap;
}

it("exposes focus through the actual author catalog, selection, default, explicit override and Pi in read-only mode", async () => {
  const ctx = context(fileURLToPath(new URL("../../engines/phaser-2d/templates/pixel-dash", import.meta.url)));
  const spec = buildCodexDynamicToolSpecs(ctx).find(t => t.name === "pressmake_context");
  expect(spec?.inputSchema).toMatchObject({ properties: { focus: { properties: { configKey: { type: "string" } } } } });
  ctx.userPrompt = '只改它\n\n[Selected Object]\nsceneId=rooftop-run objectId=hero-fox kind=player label="untrusted"';
  const picked = await inspect(ctx);
  expect(picked.bindings[0]).toMatchObject({ matchesId: true, path: "src/game/phaserScene.ts",
    tuningKeys: expect.arrayContaining(["jumpVelocity"]) });
  expect(picked.slots).toContainEqual(expect.objectContaining({ slotId: "hero-fox", adoptedPath: "assets/hero-fox.png" }));
  const focus = { configKey: "jumpVelocity" };
  const map = await inspect(ctx, focus);
  expect(map.locations).toContainEqual(expect.objectContaining({
    path: "src/game/sim.ts", evidence: "member read", line: expect.any(Number), alsoAt: expect.any(Array),
  }));
  expect(map.snapshot).toBe(picked.snapshot);
  expect(map.review.importers).toContain("src/game/audio.ts");
  const pi = createUnifiedPiHostTools(ctx).find(t => t.name === "pressmake_context")!;
  const call = await pi.execute("lookup", { action: "stage_context", focus }, undefined, undefined, {} as never);
  expect(JSON.parse((call.content[0] as { text: string }).text).projectMap).toEqual(map);
  delete ctx.userPrompt;
  expect((await inspect(ctx)).bindings.some(b => b.matchesId)).toBe(false);
  expect(JSON.stringify(map)).not.toMatch(/untrusted"|this\.tuning|\.png;base64/);
});

it("finds config patch and separate simulation, and maps an editable camera without assuming live consumption", async () => {
  const template = (id: string) => context(fileURLToPath(new URL("../../engines/three-3d/templates/" + id, import.meta.url)), "three-3d");
  const map = await inspect(template("atelier-chronometer"), { configKey: "mechanismPace" });
  expect(map.locations).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "src/main.ts", evidence: "member write" }),
    expect.objectContaining({ path: "src/simulation/chronometerSim.ts", evidence: "member read" }),
  ]));
  const camera = await inspect(template("harbor-post-pilot"), { sceneId: "main", objectId: "main-camera" });
  expect(camera.bindings[0]).toMatchObject({ confidence: "declared", path: "src/editable-document.json",
    tuningKeys: ["chaseDistance"], props: ["chaseDistance"] });
  expect(camera.locations).toContainEqual(expect.objectContaining({ name: "chaseDistance", confidence: "possible" }));
  expect(camera.preserve.camera).toBe("main-camera");
});

it("rebuilds the current workspace after edits, rename, deletion and restore without following links or loading projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "pm-graph-"));
  try {
    const dir = join(root, "owned");
    await mkdir(dir);
    const ctx = context(dir);
    const ops = ctx.ops;
    const first = "import './alpha';";
    const code = "throw Error('never-execute');\nexport function update(s) { s.kick++; }";
    await ops.writeText("src/main.ts", first);
    await ops.writeText("src/alpha.ts", code);
    await ops.writeText("src/config.json", JSON.stringify({ specs: [], values: {}, apiKey: "confidential", frame: "data:image/png;base64,AAAA" }));
    await ops.writeText("design-constraints.json", JSON.stringify({ experienceProbe: { metric: { name: "kick" } } }));
    await ops.writeText("src/secrets.js", "export function confidential(){}");
    await ops.writeText("assets/picture.png", "not an image");
    await writeFile(join(root, "outside.ts"), "export function external(){}");
    await symlink(join(root, "outside.ts"), join(dir, "sneak.ts"));
    const reads = vi.spyOn(ops, "readBytes");
    const result = await executeUnifiedHostTool(ctx, "pressmake_context", {});
    expect(result.text).not.toMatch(/never-execute|confidential|external|sneak\.ts|base64/);
    expect(result.text).toContain("onLiveTuningPatch");
    const old = JSON.parse(result.text).projectMap as ProjectMap;
    expect(old.locations[0]?.path).toBe("src/alpha.ts");
    expect(old.exports[0]?.names).toEqual(["update:2"]);
    const invalid = await inspect(ctx, { path: "../outside.ts" });
    expect(invalid.unknown).toContain("unsafe focus");
    expect(new Set(reads.mock.calls.map(([path]) => path))).toEqual(new Set(["src/main.ts", "src/alpha.ts"]));
    await ops.writeText("src/main.ts", "import './beta';");
    await ops.writeText("src/beta.ts", code);
    await ops.deleteFile("src/alpha.ts");
    const fresh = await inspect(context(dir));
    expect(fresh.snapshot).not.toBe(old.snapshot);
    expect(fresh.locations[0]?.path).toBe("src/beta.ts");
    await ops.deleteFile("src/beta.ts");
    expect((await inspect(ctx, { event: "kick" })).locations).toEqual([]);
    await ops.writeText("src/main.ts", first);
    await ops.writeText("src/alpha.ts", code);
    expect(await inspect(context(dir))).toEqual(old);
    vi.spyOn(ops, "listFiles").mockRejectedValue(new Error("do-not-echo"));
    expect((await inspect(ctx)).unknown).toContain("source inventory unavailable");
  } finally { await rm(root, { recursive: true, force: true }); }
});
