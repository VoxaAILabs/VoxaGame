import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { executeUnifiedHostTool } from "@pressmake/agent";
import { createRestrictedWorkspaceOps, encodePngRgba, inspectEmbeddedGlbTextures, inspectGlbBufferAsync, MediaJobJournal } from "@pressmake/core";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { exportSealedArtifactToZip, extractZipEntries } from "@pressmake/studio-host";
import { InMemorySecretStore, prepareAndScanCloudPublishManifest } from "@pressmake/studio-host/main";
import { buildPortalProjectUrl, CLOUD_API_ROUTES, validateRemixBundleManifest } from "@pressmake/cloud-contract";
import { DesktopAiRuntime } from "../ai-runtime.js";
import { masterAccountScope, VoxaMasterStore } from "./voxa-private-masters.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));

const account = "vx_fixture_local_account_only";
const projectId = "test-project";
const voxaModelId = "private_source_model_123";
const accountScope = masterAccountScope({ protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: account })!;
const marker = "private unused original binary payload";
const roots: string[] = [];
const runtimes: DesktopAiRuntime[] = [];
async function directory() {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "voxa-private-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.disposeAll()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.unstubAllGlobals();
});

// Original height fields with embedded textures and a canary in the unused BIN tail.
function terrain(seed: number, binarySize = 64 * 1024 ** 2) {
  const large = binarySize >= 64 * 1024 ** 2;
  const n = large ? 980 : 320;
  const size = large ? 4096 : 16;
  const png = encodePngRgba({ width: size, height: size, rgba: new Uint8Array(size * size * 4).fill(200 + seed) });
  const uvs = new Float32Array((n + 1) ** 2 * 2);
  const positions = new Float32Array((n + 1) ** 2 * 3);
  const indices = new Uint32Array(n * n * 6);
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) {
    const i = y * (n + 1) + x;
    positions.set([x / n, Math.sin(x / 9) * Math.cos(y / (7 + seed)) * 0.1, y / n], 3 * i);
    uvs.set([x / n, y / n], i * 2);
    if (x < n && y < n) indices.set([i, i + n + 1, i + 1, i + 1, i + n + 1, i + n + 2], 6 * (y * n + x));
  }
  const json = JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: voxaModelId, extras: { source: voxaModelId } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 0 }] }],
    images: [{ mimeType: "image/png", bufferView: 3 }], textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min: [0,-0.1,0], max: [1,0.1,1] },
      { bufferView: 1, componentType: 5125, count: indices.length, type: "SCALAR" },
      { bufferView: 2, componentType: 5126, count: uvs.length / 2, type: "VEC2" },
    ],
    buffers: [{ byteLength: binarySize }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
      { buffer: 0, byteOffset: positions.byteLength + indices.byteLength, byteLength: uvs.byteLength },
      { buffer: 0, byteOffset: positions.byteLength + indices.byteLength + uvs.byteLength, byteLength: png.length },
    ],
  });
  const jsonSize = Math.ceil(json.length / 4) * 4;
  const glb = Buffer.alloc(28 + jsonSize + binarySize);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.byteLength, 8);
  glb.writeUInt32LE(jsonSize, 12);
  glb.write("JSON" + json.padEnd(jsonSize), 16);
  glb.writeUInt32LE(binarySize, 20 + jsonSize);
  glb.write("BIN", 24 + jsonSize);
  glb.set(new Uint8Array(positions.buffer), 28 + jsonSize);
  glb.set(new Uint8Array(indices.buffer), 28 + jsonSize + positions.byteLength);
  glb.set(new Uint8Array(uvs.buffer), 28 + jsonSize + positions.byteLength + indices.byteLength);
  glb.set(png, 28 + jsonSize + positions.byteLength + indices.byteLength + uvs.byteLength);
  glb.write(marker, glb.length - marker.length);
  return glb;
}

async function fixture(bytes: Buffer) {
  const root = await directory();
  const store = new InMemorySecretStore();
  await store.setSecret("voxa3d", account);
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input).startsWith("https://cdn.voxa3d.ai/")) return new Response(new Uint8Array(bytes));
    const rpc = JSON.parse(String(init?.body));
    const name = rpc.params.name;
    if (name !== "get_task" && name !== "text_to_3d") throw new Error("Unexpected provider action");
    const payload = name === "get_task" ? {
      status: "SUCCEEDED", id: "task_1", model_id: voxaModelId, mode: "textured",
      model_urls: { glb: "https://cdn.voxa3d.ai/file.glb?signature=private-credential" },
    } : { status: "PENDING", id: "task_1" };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: payload } });
  });
  const open = () => {
    const runtime = new DesktopAiRuntime(store, { settingsFilePath: path.join(root, "ai.json"), fetchImpl });
    runtimes.push(runtime);
    return runtime;
  };
  const generate = (runtime: DesktopAiRuntime) => runtime.generateModel3d({
    projectId, providerId: "voxa3d", modelId: "textured", prompt: "A rocky terrain",
    skipReferenceImage: true, idempotencyKey: "terrain-one", targetPolycount: 50_000,
  }, new AbortController().signal);
  return { root, store, open, generate, fetchImpl, privateRoot: path.join(root, "private-voxa-originals") };
}

async function verifyPublicFiles(root: string, candidate: Buffer, secrets: string[]) {
  const filesDir = path.join(root, "project");
  await mkdir(path.join(filesDir, "assets"), { recursive: true });
  await writeFile(path.join(filesDir, "index.html"), "<!doctype html><title>Terrain</title>");
  await writeFile(path.join(filesDir, "assets/terrain.glb"), candidate);
  const { manifest } = await prepareAndScanCloudPublishManifest({
    filesDir, engineId: "three-3d", servingProfile: "standard-static",
  });
  expect(manifest.files.map(f => f.path).sort()).toEqual(["assets/terrain.glb", "index.html"]);
  const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest(manifest);
  const zip = path.join(root, "public.zip");
  await exportSealedArtifactToZip({
    manifest: canonicalManifest, outDir: filesDir, artifactDigestHex, artifactDigestLabel, durationMs: 1, warnings: [],
  }, zip);
  const exported = extractZipEntries(await readFile(zip));
  expect(exported.size).toBe(2);
  expect(sha256Hex(exported.get("assets/terrain.glb")!)).toBe(sha256Hex(candidate));
  const release = "k9m4p2x7q3n8v5r1";
  const remix = validateRemixBundleManifest({
    schemaVersion: 1, sourceReleaseId: release, sourceTitle: "Terrain", sourceDescription: "A landscape",
    sourceTags: [], sourceEngineId: "three-3d", sourceServingProfile: "standard-static",
    sourceAuthor: { id: "usr_1", handle: "test", displayName: "Test" },
    sourcePlayUrl: buildPortalProjectUrl("terrain"), sourceProjectSlug: "terrain",
    sourceProjectUrl: buildPortalProjectUrl("terrain"), sourcePublishedAt: "2026-12-07T12:00:00.000Z",
    entry: "index.html", artifactDigestHex, fileCount: manifest.files.length, totalBytes: manifest.totalBytes,
    files: manifest.files.map(f => ({ ...f, downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(release, f.path) })),
  });
  expect(remix).toMatchObject({ ok: true });
  for (const secret of secrets) {
    expect(JSON.stringify({ manifest, remix })).not.toContain(secret);
    for (const data of exported.values()) expect(data.includes(secret)).toBe(false);
  }
}

it.each([1, 3])("retains 64 MiB terrain %i across restart and derives two offline tiers", async seed => {
  const source = terrain(seed);
  expect((await inspectGlbBufferAsync(source)).triangleCount).toBe(1_920_800);
  expect(inspectEmbeddedGlbTextures(source)).toMatchObject([{ width: 4096, height: 4096 }]);
  const hash = sha256Hex(source);
  const { root, privateRoot, open, generate, fetchImpl, store } = await fixture(source);
  const initial = open();
  const result = await generate(initial);
  expect(result.outcome).toBe("completed");
  if (result.outcome !== "completed") throw new Error("Missing runtime");
  const runtimeHash = sha256Hex(result.bytes);
  expect(runtimeHash).not.toBe(hash);
  await initial.disposeAll();
  runtimes.pop();
  const journal = new MediaJobJournal(path.join(root, "media-jobs.sqlite"));
  const job = journal.getJobByOperationId(projectId, "model3d", "terrain-one")!;
  journal.close();
  expect(job.contentHash).toBe(runtimeHash);
  expect(JSON.stringify(job.checkpoint)).not.toContain(voxaModelId);
  expect(sha256Hex(await readFile(job.localPath!))).toBe(runtimeHash);
  const secrets = [privateRoot, account, accountScope, voxaModelId, job.jobId, "task_1", hash, marker, "signature=private-credential"];
  const workspaceDir = path.join(root, "game");
  await mkdir(workspaceDir);
  const toolResponse = await executeUnifiedHostTool({
    workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute",
    callbacks: { generateModel3d: async () => result },
  }, "pressmake_generate_3d_model", { prompt: "A rocky terrain", outputPath: "assets/terrain.glb" });
  expect(toolResponse.ok, toolResponse.text).toBe(true);
  const model = await readFile(path.join(workspaceDir, "assets/terrain.glb"));
  expect(sha256Hex(model)).toBe(runtimeHash);
  for (const secret of secrets) {
    expect(JSON.stringify({ ...result, bytes: undefined, receipt: job.resultJson })).not.toContain(secret);
    expect(model.includes(secret)).toBe(false);
    expect(JSON.stringify(toolResponse)).not.toContain(secret);
  }

  fetchImpl.mockClear().mockRejectedValue(new Error("Offline"));
  vi.stubGlobal("fetch", fetchImpl);
  const restarted = open();
  const recovered = await restarted.resumeMediaOperation(projectId, "model3d", "terrain-one", new AbortController().signal);
  if (recovered.kind !== "model3d" || recovered.result.outcome !== "completed") throw new Error("Missing cached runtime");
  expect(sha256Hex(recovered.result.bytes)).toBe(runtimeHash);
  const listing = await restarted.privateVoxaMaster(projectId, { action: "list" });
  expect(listing).toMatchObject({ status: "listed", entries: [{ status: "saved" }] });
  if (listing.status !== "listed") throw new Error("No saved original");
  for (const secret of secrets) expect(JSON.stringify(listing)).not.toContain(secret);
  const id = listing.entries[0]!.id;
  const original = path.join(privateRoot, id + ".glb");
  const metadata = await readFile(path.join(privateRoot, id + ".json"), "utf8");
  expect(JSON.parse(metadata)).toMatchObject({
    projectId, accountScope, sourceKind: "voxa3d-original-static", jobId: job.jobId,
    masterSha256: hash, voxaModelId, byteLength: source.length, derivationParams: { targetPolycount: 50000 },
  });
  expect(metadata).not.toMatch(/https?:|signature=|\?/);
  expect(metadata).not.toContain(account);
  const hashes = new Set<string>();
  for (const tier of ["standard", "hero"] as const) {
    const local = await restarted.privateVoxaMaster(projectId, { action: "derive", id, tier });
    expect(local.status).toBe("candidate");
    if (local.status !== "candidate") throw new Error("Missing candidate");
    const info = await inspectGlbBufferAsync(local.bytes, { strictGeometry: { maxTriangles: 100000, maxVertices: 300000 } });
    expect(info).toMatchObject({ valid: true, selfContained: true, geometryVerified: true });
    expect(info.triangleCount).toBeGreaterThan(tier === "standard" ? 0 : 50000);
    expect(info.triangleCount).toBeLessThanOrEqual(tier === "standard" ? 50000 : 100000);
    expect(inspectEmbeddedGlbTextures(local.bytes)).toMatchObject([{ width: 2048, height: 2048 }]);
    hashes.add(sha256Hex(local.bytes));
    expect(sha256Hex(await readFile(original))).toBe(hash);
    expect(sha256Hex(await readFile(job.localPath!))).toBe(runtimeHash);
    expect(await readdir(root)).not.toContain("project");
    if (tier === "hero") await verifyPublicFiles(root, local.bytes, [...secrets, id]);
  }
  expect(hashes.size).toBe(2);
  for (const otherProject of [true, false]) {
    const project = otherProject ? "another-project" : projectId;
    if (!otherProject) await store.setSecret("voxa3d", "different-key");
    expect(await restarted.privateVoxaMaster(project, { action: "list" })).toEqual({ status: "listed", entries: [] });
    for (const action of ["delete", "derive"] as const) {
      expect(await restarted.privateVoxaMaster(project, { action, id, tier: "hero" })).toEqual({ status: "unavailable" });
    }
  }
  await store.setSecret("voxa3d", account);
  source[source.length - 1] = source[source.length - 1]! ^ 1;
  await writeFile(original, source);
  expect(await restarted.privateVoxaMaster(projectId, { action: "derive", id, tier: "hero" })).toEqual({ status: "corrupt" });
  expect(await restarted.privateVoxaMaster(projectId, { action: "delete", id })).toEqual({ status: "deleted" });
  expect((await readdir(privateRoot)).filter(name => /\.(glb|json)$/.test(name))).toEqual([]);
  expect(await restarted.privateVoxaMaster(projectId, { action: "derive", id, tier: "standard" })).toEqual({ status: "unavailable" });
  expect(fetchImpl).not.toHaveBeenCalled();
}, 120_000);

it("reports a failed private write even after restart without failing or exposing the runtime", async () => {
  const fixtureData = await fixture(terrain(2, 5 * 1024 ** 2));
  const save = vi.spyOn(VoxaMasterStore.prototype, "save").mockRejectedValueOnce(
    Object.assign(new Error("disk full " + fixtureData.privateRoot), { code: "ENOSPC" }),
  );
  try {
    const runtime = fixtureData.open();
    const result = await fixtureData.generate(runtime);
    expect(save).toHaveBeenCalledOnce();
    expect(result.outcome).toBe("completed");
    expect(JSON.stringify({ ...result, bytes: undefined })).not.toContain(fixtureData.privateRoot);
    const restarted = fixtureData.open();
    expect(await restarted.privateVoxaMaster(projectId, { action: "list" })).toMatchObject({
      status: "listed", entries: [{ status: "save-failed" }],
    });
    expect((await readdir(fixtureData.privateRoot)).filter(n => n.endsWith(".glb"))).toEqual([]);
  } finally {
    save.mockRestore();
  }
});

async function boundStore(quota?: number) {
  const root = await directory();
  const scope = { projectId, accountScope, jobId: "original-test" };
  const jobs = [{ ...scope, status: "completed" as const, createdAt: new Date().toISOString() }];
  const bytes = terrain(4, 5 * 1024 ** 2);
  const input = {
    projectId, jobId: scope.jobId, voxaModelId, sourceKind: "voxa3d-original-static" as const,
    bytes, masterSha256: sha256Hex(bytes), byteLength: bytes.length,
    derivationParams: { profile: "static" as const, targetPolycount: 50000, maxTextureDimension: 2048 },
  };
  const store = new VoxaMasterStore(root, quota);
  await store.bind(scope);
  const name = (await readdir(root)).find(n => n.endsWith(".json"))!;
  return { root, id: name.slice(0, 64), scope, jobs, input, store };
}

it("guards quota before writing and keeps an explicit private warning", async () => {
  const { root, scope, store, input, jobs } = await boundStore(1024);
  await expect(store.save(scope, input)).rejects.toThrow("Storage limit");
  await store.failure(scope, "save-failed");
  expect(await new VoxaMasterStore(root).run(accountScope, jobs, { action: "list" })).toMatchObject({
    entries: [{ status: "quota" }],
  });
  expect((await readdir(root)).some(name => name.endsWith(".glb"))).toBe(false);
});

it("cleans abandoned temp and uncommitted blob, preserves retries, then reclaims a journal orphan", async () => {
  const { root, scope, id, input, jobs } = await boundStore();
  const blob = path.join(root, id + ".glb");
  const temp = ".pm-tmp-" + crypto.randomUUID();
  await writeFile(path.join(root, temp), input.bytes.subarray(0, 1024));
  await writeFile(blob, input.bytes);
  const store = new VoxaMasterStore(root);
  await store.cleanup(() => jobs[0]!);
  expect(await readdir(root)).not.toContain(temp);
  await expect(readFile(blob)).rejects.toMatchObject({ code: "ENOENT" });
  await Promise.all([store.save(scope, input), store.save(scope, input)]);
  await store.cleanup(() => jobs[0]!);
  expect(sha256Hex(await readFile(blob))).toBe(input.masterSha256);
  await expect(store.save(scope, { ...input, voxaModelId: "different" })).rejects.toThrow("Conflicting");
  expect(sha256Hex(await readFile(blob))).toBe(input.masterSha256);
  await store.cleanup(() => null);
  expect((await readdir(root)).filter(n => /\.(glb|json)$/.test(n))).toEqual([]);
});

it("rejects forged metadata, invalid lengths, mismatched hashes and unauthorized resume", async () => {
  const { input, store, scope, root } = await boundStore();
  for (const patch of [
    { sourceKind: "cloud-export" }, { byteLength: input.bytes.length - 1 }, { masterSha256: "0".repeat(64) },
    { voxaModelId: "model?signature=secret" }, { projectId: "other" }, { url: "https://cdn.test/?secret" },
  ]) await expect(store.save(scope, { ...input, ...patch } as typeof input)).rejects.toThrow();
  await expect(store.save({ ...scope, accountScope: "f".repeat(64) }, input)).rejects.toThrow("No submission binding");
  expect((await readdir(root)).some(n => n.endsWith(".glb"))).toBe(false);
});

it("isolates the same provider key across desktop users, including logout", async () => {
  const { open, generate, fetchImpl } = await fixture(terrain(3, 5 * 1024 ** 2));
  const runtime = open();
  const owner = "owner-of-this-session";
  let identity: string | null = owner;
  runtime.bindMasterAccount(async () => identity);
  await generate(runtime);
  fetchImpl.mockClear();
  const list = await runtime.privateVoxaMaster(projectId, { action: "list" });
  if (list.status !== "listed") throw new Error("Missing backup");
  const id = list.entries[0]!.id;
  for (const outsider of ["co-user", null]) {
    identity = outsider;
    expect(await runtime.privateVoxaMaster(projectId, { action: "list" })).toEqual({ status: "listed", entries: [] });
    expect(await runtime.privateVoxaMaster(projectId, { action: "derive", id, tier: "hero" })).toEqual({ status: "unavailable" });
    expect(await runtime.privateVoxaMaster(projectId, { action: "delete", id })).toEqual({ status: "unavailable" });
  }
  identity = owner;
  expect(await runtime.privateVoxaMaster(projectId, { action: "list" })).toEqual(list);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("handles a legacy project with no private receipt without contacting the provider", async () => {
  const { open, fetchImpl } = await fixture(Buffer.alloc(0));
  const runtime = open();
  expect(await runtime.privateVoxaMaster(projectId, { action: "list" })).toEqual({ status: "listed", entries: [] });
  expect(await runtime.privateVoxaMaster(projectId, { action: "derive", id: "a".repeat(64), tier: "hero" }))
    .toEqual({ status: "unavailable" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("honors the original game cap and rejects an incompatible runtime profile", async () => {
  for (const profile of ["static", "animated-humanoid"] as const) {
    const { input, scope, jobs, store, id } = await boundStore();
    await store.save(scope, { ...input, derivationParams: { ...input.derivationParams, profile, maxGameTriangles: 20_000 } });
    const preview = await store.run(accountScope, jobs, { action: "derive", tier: "hero", id });
    if (profile === "static") {
      expect(preview.status).toBe("candidate");
      if (preview.status === "candidate") expect((await inspectGlbBufferAsync(preview.bytes)).triangleCount).toBeLessThanOrEqual(20_000);
    } else {
      expect(preview).toEqual({ status: "over-budget" });
    }
  }
});

it("refuses to retain embedded signed links and removes them from runtime metadata", async () => {
  const bytes = terrain(7, 5 * 1024 ** 2);
  const link = "https://a.test/?sig=1";
  const start = bytes.indexOf(voxaModelId);
  bytes.write(link.padEnd(voxaModelId.length, "x"), start);
  const { open, generate, privateRoot } = await fixture(bytes);
  const runtime = open();
  const result = await generate(runtime);
  expect(result.outcome).toBe("completed");
  if (result.outcome === "completed") expect(Buffer.from(result.bytes).includes(link)).toBe(false);
  expect(await runtime.privateVoxaMaster(projectId, { action: "list" })).toMatchObject({
    entries: [{ status: "unverified" }],
  });
  expect((await readdir(privateRoot)).some(name => name.endsWith(".glb"))).toBe(false);
});

it("rejects a damaged index before derivation but still allows the owner to delete it", async () => {
  const { store, scope, jobs, root, input, id } = await boundStore();
  await store.save(scope, input);
  await writeFile(path.join(root, id + ".json"), "{");
  await store.cleanup(() => jobs[0]!);
  expect(await store.run(accountScope, jobs, { action: "derive", tier: "hero", id })).toEqual({ status: "corrupt" });
  expect(await store.run(accountScope, jobs, { action: "delete", id })).toEqual({ status: "deleted" });
  expect((await readdir(root)).filter(n => /\.(glb|json)$/.test(n))).toEqual([]);
});
