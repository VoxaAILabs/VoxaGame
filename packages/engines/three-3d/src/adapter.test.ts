import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Three3DEngineAdapter, reviewedModuleDigest, type ReviewedModule } from "./adapter.js";

it("builds custom module and worker entries from a locked graph and rejects escapes", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "voxa-entry-"));
  const root = path.join(base, "project");
  const out = path.join(base, "out");
  const limits = { timeoutMs: 30_000 };
  const math: ReviewedModule = {
    name: "math-kit", version: "1.0.0", license: "MIT", origin: "internal", platform: "browser",
    capability: "math", imports: {}, source: "export const scale = (n:number) => n * 2;",
  };
  const solver: ReviewedModule = {
    ...math, name: "solver-kit", capability: "solver", imports: { "math-kit": reviewedModuleDigest(math) },
    source: 'import { scale } from "math-kit"; export const solve = (n:number) => scale(n);',
  };
  const adapter = new Three3DEngineAdapter({ approvedDependencies: [solver, math] });
  const config = { version: 1, entry: "app/start.ts", workers: { layout: "workers/layout.ts" },
    dependencies: { ...solver.imports, "solver-kit": reviewedModuleDigest(solver) } };
  const write = (file: string, value: string) => writeFile(path.join(root, file), value);
  try {
    for (const folder of ["app", "workers", "tools", "shaders"]) await mkdir(path.join(root, folder), { recursive: true });
    await write("index.html", '<script type="module" src="./assets/main.js"></script>');
    await write("tools/geometry.ts", "export const size = 3;");
    await write("workers/layout.ts", 'import { solve } from "solver-kit"; postMessage(solve(2));');
    await write("shaders/sample.wgsl", "shader-source");
    await write("app/start.ts", 'import text from "../shaders/sample.wgsl"; import { size } from "../tools/geometry.js"; console.log(text, size);');
    const describe = (value: unknown) => write("voxa.project.json", JSON.stringify(value));
    await describe(config);
    await mkdir(path.join(root, "assets/blender/jobs/park"), { recursive: true });
    await write("assets/blender/jobs/park/block.glb", "runtime");
    await write("assets/blender/jobs/park/block.blend", "master");
    const result = await adapter.validateAndBuild(root, out, limits);
    expect(await readFile(path.join(out, "assets/blender/jobs/park/block.glb"), "utf8")).toBe("runtime");
    await expect(readFile(path.join(out, "assets/blender/jobs/park/block.blend"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.validation.issues).toEqual([]);
    expect(await readFile(path.join(out, "assets/main.js"), "utf8")).toContain("shader-source");
    expect(await readFile(path.join(out, "assets/worker-layout.js"), "utf8")).toContain("postMessage");
    const again = await adapter.build(root, out + "2", limits);
    expect(again.artifactDigestHex).toBe(result.artifact?.artifactDigestHex);
    expect(again.builtFromSourceRev).toBe(result.artifact?.builtFromSourceRev);
    await write("assets/blender/jobs/park/block.blend", "revised master");
    const offline = await adapter.build(root, out + "3", limits);
    expect(offline.builtFromSourceRev).not.toBe(again.builtFromSourceRev);
    expect(offline.artifactDigestHex).toBe(again.artifactDigestHex);
    await describe({ ...config, dependencies: { "solver-kit": reviewedModuleDigest(solver) } });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe({ ...config, dependencies: { ...config.dependencies, "solver-kit": "a".repeat(64) } });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe({ ...config, entry: "../escape.ts" });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe(config);
    await write("workers/layout.ts", 'import { solve } from "solver-kit"; postMessage(solve("bad"));');
    expect((await adapter.validate(root, limits)).issues.some(issue => issue.message.includes("TS2345"))).toBe(true);
    await write("workers/layout.ts", 'import "https://invalid.example/tool";');
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await write("workers/layout.ts", 'postMessage(1);');
    await symlink(path.join(root, "app/start.ts"), path.join(root, "entry.ts"));
    await describe({ ...config, entry: "entry.ts" });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
  } finally { await rm(base, { recursive: true, force: true }); }
}, 60_000);

it.each([undefined, "generic-interactive"] as const)("requires a renderer even for blank (%s)", archetypeId => {
  const adapter = new Three3DEngineAdapter();
  const profile = adapter.playtestProfile({
    ...(archetypeId ? { archetypeId } : {}),
    projectId: "proj-boot-timeout",
    name: "Boot Timeout Check",
    engineId: "three-3d",
    skeletonId: "blank",
    servingProfile: "standard-static",
    createdAt: new Date().toISOString(),
  });
  expect(profile.requiresWebGL).toBe(true);
  expect(profile.bootTimeoutMs).toBe(30_000);
});
