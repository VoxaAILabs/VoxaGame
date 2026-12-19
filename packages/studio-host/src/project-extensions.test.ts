import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as core from "@pressmake/core";
import { digestReviewedModule, type ReviewedModule } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildMinimalValidGlb, encodePngRgba, synthesizeProceduralWavBuffer } from "@pressmake/core";
import { StudioHost, type StudioProjectSnapshot } from "./host.js";
import { createDeterministicStudioSession } from "./project-lifecycle.js";
import { makePassingPlaytest } from "./session/handoff-playtest.fixture.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const scope = (snap: StudioProjectSnapshot) => ({ projectId: snap.project.projectId, projectSessionId: snap.projectSessionId });
const moduleA: ReviewedModule = {
  name: "local-scale", version: "1.0.0", platform: "browser", capability: "math", license: "MIT",
  origin: "audit fixture", imports: {}, source: "export const scale = (x:number) => x * 2;",
};
const digest = digestReviewedModule(moduleA, sha256Hex);
const pack = (module: ReviewedModule) => JSON.stringify({ version: 1, modules: [{ module, digest: digestReviewedModule(module, sha256Hex) }] });

async function fixture(engineId: "phaser-2d" | "three-3d" = "phaser-2d", driveHelperPath?: string) {
  const root = await mkdtemp(path.join(tmpdir(), "extension-host-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const store = path.join(root, "approved-extensions");
  const playtest = makePassingPlaytest();
  const start = (author?: () => ReturnType<typeof createDeterministicStudioSession>) => {
    const host = new StudioHost({ playtest, enginesOptions: { extensionStoreDir: store }, blenderExecutor: null, visualCriticAdapter: null,
      ...(driveHelperPath ? { driveHelperPath } : {}),
      ...(author ? { codingSessionFactory: author } : {}) });
    cleanup.push(async () => { await host.closeProject(); });
    return host;
  };
  const host = start();
  const game = path.join(root, "work");
  const snap = await host.createProject({
    targetDir: game, name: "Studio A", engineId,
    skeletonId: engineId === "phaser-2d" ? "pixel-dash" : "reedlight-post", autoBootstrapV1: false,
  });
  const file = path.join(root, "reviewed.json");
  await writeFile(file, pack(moduleA));
  return { root, store, host, snap, file, start, game, playtest };
}

async function prepare(host: StudioHost, snap: StudioProjectSnapshot, op: "approve" | "import" | "revoke", file?: string) {
  const result = await host.manageProjectExtension(op === "revoke" ? { ...scope(snap), action: op }
    : { ...scope(snap), action: op, file: file! });
  if (!("ticket" in result) || !result.ticket) throw new Error("Missing native approval ticket");
  return { details: result.details, ticket: result.ticket, finish: (action: "confirm" | "cancel" = "confirm") =>
    host.manageProjectExtension({ ...scope(snap), ticket: result.ticket!, action }) };
}

async function edit(host: StudioHost, marker: string) {
  const snap = await host.getProjectState();
  return host.submitManualFileEdit({
    ...scope(snap), expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion,
    edits: [
      { path: "voxa.project.json", content: JSON.stringify({ version: 1, entry: "src/main.ts", style: "src/style.css",
        dependencyRequests: { [moduleA.name]: moduleA.version }, dependencies: { [moduleA.name]: digest } }) },
      { path: "src/main.ts", content: `import { scale } from "local-scale"; console.log("${marker}", scale(3));` },
    ],
  });
}

it.each(["phaser-2d", "three-3d"] as const)("enforces host grants on %s creation, rebuild, reopen, copy and revoke", async engineId => {
  const { root, game, snap, host, start, file } = await fixture(engineId);
  const missing = await edit(host, "missing");
  expect(missing.committed).toBe(false);
  expect(missing.errorMessage).toMatch(/offline approval|Unapproved dependency/);
  const inspected = await prepare(host, snap, "approve", file);
  expect(inspected.details).toContain(digest);
  expect(inspected.details).toContain("audit fixture");
  expect(await inspected.finish()).toMatchObject({ action: "approved", count: 1 });
  await expect(inspected.finish()).rejects.toThrow(/失效/);
  const first = await edit(host, "first");
  expect(first.committed, first.errorMessage).toBe(true);
  expect(first.revision?.artifactDigestHex).toHaveLength(64);
  await host.closeProject();
  const reopened = start();
  const current = await reopened.openProject({ autoBootstrapV1: false, projectDir: game });
  const next = await edit(reopened, "after-reopen");
  expect(next.committed, next.errorMessage).toBe(true);
  expect(next.revision?.artifactDigestHex).not.toBe(first.revision?.artifactDigestHex);
  expect(reopened.getCompilationCacheStats().cachedReceiptCount).toBeGreaterThan(0);
  const ticket = await prepare(reopened, current, "revoke");
  await reopened.closeProject();
  const clone = path.join(root, "copy");
  await cp(game, clone, { recursive: true });
  const other = await reopened.openProject({ autoBootstrapV1: false, projectDir: clone });
  await expect(ticket.finish()).rejects.toThrow();
  expect(other.project.projectId).toBe(current.project.projectId);
  expect((await edit(reopened, "no-cross-project")).committed).toBe(false);
  const original = await reopened.openProject({ autoBootstrapV1: false, projectDir: game });
  expect(await (await prepare(reopened, original, "revoke")).finish()).toMatchObject({ action: "revoked" });
  expect(reopened.getCompilationCacheStats().cachedReceiptCount).toBe(0);
  expect((await edit(reopened, "after-reopen")).committed).toBe(false);
  // A sealed version remains playable. Its lock bytes are not a new build grant.
  const state = await reopened.getProjectState();
  const rollback = await reopened.submitRollback({ ...scope(state), targetRevision: first.revision!.revision,
    expectedRevision: state.pointers.previewRev!, expectedCasVersion: state.pointers.casVersion });
  expect(rollback.committed, rollback.errorMessage).toBe(true);
  expect(rollback.revision?.artifactDigestHex).toBe(first.revision?.artifactDigestHex);
  expect((await edit(reopened, "after-restore")).committed).toBe(false);
  expect((await reopened.getProjectState()).pointers.previewRev).toBe(first.revision?.revision);
  await reopened.closeProject();
  await reopened.openProject({ autoBootstrapV1: false, projectDir: game });
  expect((await edit(reopened, "after-reopen")).committed).toBe(false);
}, 60_000);

it("does not carry a revoked module grant into a previously reviewed turn restore", async () => {
  const { game, snap, host, start, file } = await fixture();
  await (await prepare(host, snap, "approve", file)).finish();
  expect((await edit(host, "approved")).committed).toBe(true);
  await host.closeProject();
  const reopened = start(() => {
    const session = createDeterministicStudioSession();
    const original = session.run.bind(session);
    session.run = async (request, emit) => {
      await writeFile(path.join(request.workspaceDir, "src/style.css"), ":root { --size: 2 }");
      return original(request, emit);
    };
    return session;
  });
  const opened = await reopened.openProject({ projectDir: game, autoBootstrapV1: false });
  const turn = await reopened.submitAgentTurn({ ...scope(opened), prompt: "Change menu size", expectedRevision: 1,
    expectedCasVersion: opened.pointers.casVersion, depthMode: "fast-prototype", maxAiRepairRounds: 0 });
  expect(turn.committed, turn.errorMessage).toBe(true);
  const later = await edit(reopened, "newer");
  expect(later.committed, later.errorMessage).toBe(true);
  const state = await reopened.getProjectState();
  const req = { ...scope(state), expectedRevision: 3, expectedCasVersion: state.pointers.casVersion, revision: 2,
    sourceRev: turn.revision!.sourceRev, expectedSourceRev: later.revision!.sourceRev };
  const plan = await reopened.previewTurnRestore(req);
  if (plan.status !== "ready") throw new Error(JSON.stringify(plan));
  await (await prepare(reopened, state, "revoke")).finish();
  const restore = await reopened.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "restore" });
  expect(restore).toMatchObject({ status: "executed", result: { committed: false, errorMessage: expect.stringMatching(/offline approval|Unapproved dependency/) } });
  const after = await reopened.getProjectState();
  expect(after.revisions).toEqual(state.revisions);
  expect(after.pointers.casVersion).toBe(req.expectedCasVersion);
  expect(await readFile(path.join(game, "src/style.css"), "utf8")).toContain("--size: 2");
});

it("refuses to trust the workspace, stale origins, invalid digests or a cancelled dialog", async () => {
  const { game, snap, host, file } = await fixture();
  await writeFile(path.join(game, "self.json"), pack(moduleA));
  await expect(prepare(host, snap, "approve", path.join(game, "self.json"))).rejects.toThrow(/工程/);
  const ticket = await prepare(host, snap, "approve", file);
  await writeFile(file, pack({ ...moduleA, origin: "other publisher" }));
  await expect(ticket.finish()).rejects.toThrow(/变化/);
  const cancelled = await prepare(host, snap, "approve", file);
  await cancelled.finish("cancel");
  await expect(cancelled.finish()).rejects.toThrow(/失效/);
  await writeFile(file, pack(moduleA).replace("MIT", "Modified"));
  await expect(prepare(host, snap, "approve", file)).rejects.toThrow(/摘要/);
  await expect(prepare(host, snap, "revoke")).rejects.toThrow(/没有/);
});

async function toolFixture(kind: "model3d" | "sfx" | "image" = "image", bootstrap = true, driveHelperPath?: string) {
  const data = await fixture(kind === "model3d" ? "three-3d" : "phaser-2d", driveHelperPath);
  const { root, host, snap } = data;
  if (bootstrap) {
    const boot = await host.ensureV1Bootstrapped(scope(snap));
    expect(boot?.committed, boot?.errorMessage).toBe(true);
  }
  const plugin = path.join(root, "plugins", "canvas-tool");
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(plugin, "pressmake-plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "canvas-tool", name: "Canvas", version: "1.0.0", permissions: ["network:media"],
    contributes: { assetGenerators: [{ id: "draw", name: "Draw", kind, entryPath: "draw.json" }] },
  }));
  await writeFile(path.join(plugin, "draw.json"), "{}");
  const output = path.join(root, kind === "model3d" ? "test.glb" : kind === "sfx" ? "cue.wav" : "test.png");
  const bytes = kind === "model3d" ? buildMinimalValidGlb({ triangles: 24 })
    : kind === "sfx" ? synthesizeProceduralWavBuffer({ preset: "win" }).wavBuffer : encodePngRgba({ width: 2, height: 2, rgba: Buffer.alloc(16, 255) });
  await writeFile(output, bytes);
  const record = { version: 1, pluginId: "canvas-tool", generatorId: "draw", outputSha256: sha256Hex(bytes),
    source: "local", attribution: { license: "CC0", author: "Local artist" } };
  await writeFile(output + ".voxa.json", JSON.stringify(record));
  return { ...data, output, bytes, record, plugin };
}

it("uses the host drive helper for the packaged extension store, cache, selections and approved output", async () => {
  const driveHelperPath = fileURLToPath(new URL("../../core/dist/bin/pressmake-drive-type.exe", import.meta.url));
  const authorize = vi.spyOn(core, "assertLocalNonNetworkRootAsync");
  const load = vi.spyOn(core, "loadProjectDependencyOptions");
  const stage = vi.spyOn(core, "withApprovedToolOutput");
  try {
    const { host, store, snap, file, output } = await toolFixture("image", true, driveHelperPath);
    expect(authorize).toHaveBeenCalledWith(store, { driveHelperPath });
    const cacheDir = path.join(await realpath(path.dirname(store)), path.basename(store), "modules");
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ cacheDir, driveHelperPath }));
    const forged = { ...scope(snap), action: "approve" as const, file, driveHelperPath: file };
    await expect(host.manageProjectExtension(forged)).rejects.toThrow();
    await (await prepare(host, snap, "approve", file)).finish();
    await (await prepare(host, snap, "import", output)).finish();
    for (const selected of [file, output]) expect(authorize).toHaveBeenCalledWith(selected, { driveHelperPath });
    expect(stage).toHaveBeenCalledWith(expect.objectContaining({ driveHelperPath }), expect.any(Function));
  } finally {
    authorize.mockRestore();
    load.mockRestore();
    stage.mockRestore();
  }
}, 60_000);

it.each(["model3d", "sfx", "image"] as const)("imports verified %s into a revision and preserves origin through reopen", async kind => {
  const { host, snap, output, record, game, start } = await toolFixture(kind);
  const pick = await prepare(host, snap, "import", output);
  expect(pick.details).toContain(record.outputSha256);
  const result = await pick.finish();
  if (!("recordPath" in result) || !result.recordPath || !result.targetPath) throw new Error("Missing import receipt");
  expect(result.revision).toBe(2);
  await host.closeProject();
  const reopened = await start().openProject({ autoBootstrapV1: false, projectDir: game });
  expect(reopened.pointers.previewRev).toBe(2);
  expect(sha256Hex(await readFile(path.join(game, result.targetPath)))).toBe(record.outputSha256);
  expect(await readFile(path.join(game, "CREDITS.md"), "utf8")).toContain("Local artist");
  const receipt = JSON.parse(await readFile(path.join(game, result.recordPath), "utf8"));
  expect(receipt).toMatchObject({ outputSha256: record.outputSha256, pluginId: "canvas-tool", generatorId: "draw",
    declaredPermissions: ["network:media"], grantedPermissions: [], attribution: record.attribution });
});

it("rejects replacement of a tool configuration, output or license during approval", async () => {
  const { host, snap, output, record, plugin } = await toolFixture();
  const approve = () => prepare(host, snap, "import", output);
  const first = await approve();
  await writeFile(path.join(plugin, "draw.json"), '{"changed":true}');
  await expect(first.finish()).rejects.toThrow(/变化/);
  const second = await approve();
  await writeFile(output + ".voxa.json", JSON.stringify({ ...record, attribution: { license: "different" } }));
  await expect(second.finish()).rejects.toThrow(/变化/);
  const third = await approve();
  await writeFile(output, "not a PNG");
  await expect(third.finish()).rejects.toThrow(/digest mismatch/);
  expect((await host.getProjectState()).pointers.previewRev).toBe(1);
});

it("withdraws live grants even when a real build has already entered verification", async () => {
  const { host, snap, file, playtest } = await fixture();
  await (await prepare(host, snap, "approve", file)).finish();
  let started!: (signal: AbortSignal) => void;
  const verification = new Promise<AbortSignal>(resolve => { started = resolve; });
  playtest.run = async ({ signal }) => {
    if (!signal) throw new Error("No signal forwarded");
    started(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const inFlight = edit(host, "withdraw");
  const signal = await verification;
  expect(host.getCompilationCacheStats().cachedReceiptCount).toBeGreaterThan(0);
  const revoke = await prepare(host, snap, "revoke");
  await revoke.finish();
  expect(signal.aborted).toBe(true);
  expect((await inFlight).committed).toBe(false);
  expect(host.getCompilationCacheStats().cachedReceiptCount).toBe(0);
  expect((await host.getProjectState()).pointers.previewRev).toBeNull();
});

it("never substitutes a drifted on-disk module when reopening", async () => {
  const { host, snap, start, store, file, game } = await fixture();
  await (await prepare(host, snap, "approve", file)).finish();
  await host.closeProject();
  await writeFile(path.join(store, "modules", digest + ".json"), JSON.stringify({ ...moduleA, origin: "swapped" }));
  const next = start();
  const current = await next.openProject({ projectDir: game, autoBootstrapV1: false });
  expect((await edit(next, "drift")).committed).toBe(false);
  const revoke = await prepare(next, current, "revoke");
  expect(revoke.details).toContain("损坏");
  await revoke.finish();
});

it("keeps two credited sources of identical bytes separate", async () => {
  const { host, snap, output, record, game } = await toolFixture();
  const first = await (await prepare(host, snap, "import", output)).finish();
  await writeFile(output + ".voxa.json", JSON.stringify({ ...record, source: "downloads",
    attribution: { license: "CC BY 4.0", author: "Second artist" } }));
  const second = await (await prepare(host, snap, "import", output)).finish();
  if (!("targetPath" in first) || !("targetPath" in second)) throw new Error("Expected two commits");
  expect(first.targetPath).not.toEqual(second.targetPath);
  const credits = await readFile(path.join(game, "CREDITS.md"), "utf8");
  expect(credits).toContain("Second artist");
  expect(credits).toContain("Local artist");
});

it("uses the sealed baseline for an initial import and rejects stale confirmation after a revision changes", async () => {
  const { host, snap, output } = await toolFixture("image", false);
  const first = await prepare(host, snap, "import", output);
  await expect(first.finish()).resolves.toMatchObject({ action: "imported", revision: 1 });
  const stale = await prepare(host, snap, "import", output);
  const current = await host.getProjectState();
  const result = await host.submitManualFileEdit({
    ...scope(current), expectedRevision: 1, expectedCasVersion: current.pointers.casVersion,
    edits: [{ path: "src/marker.ts", content: "export const marker = 1;" }],
  });
  expect(result.committed, result.errorMessage).toBe(true);
  await expect(stale.finish()).rejects.toThrow(/变化/);
});
