import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { BrowserProjectSchema, type ReviewedModule } from "../protocol/src/browser-dependencies.js";
import { sha256Hex } from "../protocol/src/node-hash.js";
import { loadProjectDependencyOptions, projectDependencyGuidance } from "../core/src/project-dependencies.js";
import { Phaser2DEngineAdapter, reviewedModuleDigest } from "./phaser-2d/src/adapter.js";
import { Three3DEngineAdapter, reviewedModuleDigest as threeDigest } from "./three-3d/src/adapter.js";

const math: ReviewedModule = {
  name: "math-kit", version: "1.0.0", capability: "math", platform: "browser", license: "MIT",
  origin: "offline fixture", imports: {}, source: "export const double = (n: number) => n * 2;",
};
const mathKey = reviewedModuleDigest(math);
const solver: ReviewedModule = {
  ...math, name: "solver-kit", capability: "solver", imports: { "math-kit": mathKey },
  source: 'import { double } from "math-kit"; export const solve = (n: number) => "offline-checked:" + double(n);',
};
const solverKey = reviewedModuleDigest(solver);
const locks = { "solver-kit": solverKey, "math-kit": mathKey };
const request = { version: 1, entry: "main.ts", dependencyRequests: { "solver-kit": "1.0.0" } };
const limits = { timeoutMs: 30_000 };
const engines = [["three", Three3DEngineAdapter], ["phaser", Phaser2DEngineAdapter]] as const;

it("keeps v1 locks portable and rejects scripts, package redirects and engine shadowing", () => {
  expect(threeDigest(solver)).toBe(solverKey);
  expect(solverKey).toBe(sha256Hex(JSON.stringify({ ...solver, imports: [["math-kit", mathKey]] })));
  for (const item of [{ ...solver, scripts: { install: "ignored" } }, { ...solver, name: "three" },
    { ...solver, name: "@pressmake/game-sdk" }, { ...solver, imports: { "../math": mathKey } }]) {
    expect(() => reviewedModuleDigest(item)).toThrow();
  }
  for (const item of [{ scripts: {} }, { entry: "../main.ts" }, { dependencies: { phaser: mathKey } },
    { dependencyRequests: { "../escape": "1.0.0" } }, { dependencyRequests: { math: "file:../" } }]) {
    expect(BrowserProjectSchema.safeParse({ ...request, ...item }).success).toBe(false);
  }
});

it.each(engines)("uses only explicit project approvals and complete immutable locks in %s", async (_name, Engine) => {
  const base = await mkdtemp(path.join(tmpdir(), "offline-modules-"));
  try {
    const cacheDir = path.join(base, "approved");
    const root = path.join(base, "project");
    const parentPackage = path.join(base, "node_modules", "solver-kit");
    for (const dir of [root, parentPackage, cacheDir]) await mkdir(dir, { recursive: true });
    const parentSource = path.join(parentPackage, "index.js");
    await writeFile(parentSource, 'throw new Error("unapproved parent package")');
    await writeFile(path.join(root, "index.html"), '<script type="module" src="./assets/main.js"></script>');
    await writeFile(path.join(root, "main.ts"), 'import { solve } from "solver-kit"; console.log(solve(8));');
    const describe = (doc: object) => writeFile(path.join(root, "voxa.project.json"), JSON.stringify(doc));
    await describe(request);
    const empty = new Engine();
    const first = await empty.inspectProjectDependencies(root);
    expect(first.requests[0]?.status).toBe("pending");
    expect(first.builtins).toContain("@pressmake/game-sdk");
    expect((await empty.validate(root, limits)).issues[0]?.message).toContain("dependencyRequests");
    const revoke = new AbortController();
    const grant = { projectId: "project-a", digests: [solverKey, mathKey], revoked: revoke.signal };
    const load = (projectId = "project-a") => loadProjectDependencyOptions({ cacheDir, projectId, approval: grant });
    const file = (digest: string) => path.join(cacheDir, digest + ".json");
    await writeFile(file(solverKey), JSON.stringify(solver));
    await expect(load()).rejects.toMatchObject({ code: "ENOENT" });
    await expect(load("project-b")).rejects.toThrow(/different project/);
    await writeFile(file(mathKey), JSON.stringify({ ...math, origin: "drift" }));
    await expect(load()).rejects.toThrow(/digest mismatch/);
    await writeFile(file(mathKey), JSON.stringify(math));
    const mutableApproval = { ...grant, digests: [solverKey] };
    const authorized = loadProjectDependencyOptions({ cacheDir, projectId: grant.projectId, approval: mutableApproval });
    mutableApproval.digests.push(mathKey);
    expect((await authorized).approvedDependencies.map(m => m.name)).toEqual([solver.name]);
    const incomplete = new Engine({ approvedDependencies: [solver] });
    const missing = await incomplete.inspectProjectDependencies(root);
    expect(missing.requests[0]).toMatchObject({ status: "conflict", reason: expect.stringContaining("math-kit") });
    const ambiguous = new Engine({ approvedDependencies: [solver, math, { ...solver, license: "changed" }] });
    expect((await ambiguous.inspectProjectDependencies(root)).requests[0]?.status).toBe("conflict");
    const adapter = new Engine(await load());
    const proposal = await adapter.inspectProjectDependencies(root);
    expect(proposal.requests).toEqual([{ name: "solver-kit", version: "1.0.0", status: "available", dependencies: locks }]);
    expect(proposal.approved[0]).toMatchObject({ origin: solver.origin, license: solver.license });
    expect(proposal.approved[0]).not.toHaveProperty("source");
    const guidance = await projectDependencyGuidance(adapter, root);
    expect(guidance).toContain(mathKey);
    expect(guidance).not.toContain(solver.origin);
    // Availability alone does not authorize a project import.
    expect((await adapter.validate(root, limits)).issues[0]?.message).toContain(solverKey);
    await describe({ ...request, dependencies: { "solver-kit": solverKey } });
    expect((await adapter.validate(root, limits)).issues[0]?.message).toContain("transitive lock for math-kit");
    await describe({ ...request, dependencies: { ...locks, "math-kit": "a".repeat(64) } });
    expect((await adapter.validate(root, limits)).issues[0]?.message).toContain("Digest mismatch");
    await describe({ ...request, dependencies: locks });
    expect((await empty.validate(root, limits)).ok).toBe(false);
    const cancelled = new AbortController();
    const pending = adapter.validateAndBuild(root, path.join(base, "cancelled"), { ...limits, signal: cancelled.signal });
    cancelled.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const built = await adapter.validateAndBuild(root, path.join(base, "out"), limits);
    expect(built.validation.issues).toEqual([]);
    const bundle = await readFile(path.join(base, "out/assets/main.js"), "utf8");
    expect(bundle).toContain("offline-checked:");
    expect(bundle).not.toContain("unapproved parent");
    const fresh = new Engine(await load());
    const next = await fresh.build(root, path.join(base, "next"), limits);
    expect(next.artifactDigestHex).toBe(built.artifact!.artifactDigestHex);
    expect(next.builtFromSourceRev).toBe(built.artifact!.builtFromSourceRev);
    await expect(fresh.inspectProjectDependencies(root, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    const fp = await fresh.getCompilationFingerprint();
    revoke.abort();
    expect(await fresh.getCompilationFingerprint()).not.toBe(fp);
    expect((await fresh.inspectProjectDependencies(root)).approved).toEqual([]);
    expect((await fresh.validate(root, limits)).ok).toBe(false);
    await expect(load()).rejects.toMatchObject({ name: "AbortError" });
    await rm(file(mathKey));
    await symlink(parentSource, file(mathKey));
    await expect(loadProjectDependencyOptions({
      cacheDir, projectId: grant.projectId, approval: { ...grant, revoked: new AbortController().signal },
    })).rejects.toThrow(/symlink/i);
    expect(await readFile(parentSource, "utf8")).toContain("unapproved parent");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
