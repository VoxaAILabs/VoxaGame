import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildActorContractFromInspection, buildMinimalValidGlb, encodePngRgba, inspectGlbBuffer, LocalCasStore,
  readGlbDocument, type ActorContractFile, type VerifiedSourceSnapshot,
} from "@pressmake/core";
import { normalizeSpriteFrameRgba, projectSpriteFrameAnchor } from "@pressmake/engine-phaser-2d";
import { AssetSlotEntrySchema, type AssetSlotEntry } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { BINDINGS_PATH, blocksAdoption, diffSlotBindings } from "./active-asset-bindings.js";
import { buildAssetReview } from "./host/turn-helpers/asset-review.js";
import { createStudioEngineAdapter } from "./project-lifecycle.js";
import { createHostProjectMediaContext, preparePromotedAssetSlotSync } from "./session/host-asset-adoption.js";

const socket = {
  slot: "hero", kind: "socket", bindingName: "rightHand", consumer: "player.equip",
  actionOrPose: "draw", required: true, tolerance: { position: 0.02, angleDeg: 8 },
};
const foot = {
  slot: "runner", kind: "footline", bindingName: "sole", consumer: "runner.land",
  actionOrPose: "land", required: true, tolerance: { position: 1 }, gameplayScale: 3,
  atlasPath: "assets/runner.atlas.json", frame: "land_00",
};
const hand = { ...foot, kind: "point", bindingName: "hilt", pointInTrim: { x: 0.75, y: 0.5 } };
const layout = {
  frame: { x: 0, y: 0, w: 10, h: 10 }, spriteSourceSize: { x: 3, y: 4, w: 10, h: 10 },
  sourceSize: { w: 16, h: 16 }, pivot: { x: 0.5, y: 0.75 }, rotated: false, trimmed: true,
};
const atlas = { frames: { land_00: layout } };
const manifestPath = "src/assets.manifest.json";
const actorPath = "assets/hero.actor.json";
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
type Item = { bytes: Buffer; slot: AssetSlotEntry; actor?: ActorContractFile };

function item(kind: "model3d" | "spritesheet", bytes: Buffer): Item {
  const slotId = kind === "model3d" ? "hero" : "runner";
  return { bytes, slot: AssetSlotEntrySchema.parse({
    slotId, kind, label: slotId, adoptedPath: kind === "model3d" ? "assets/hero.glb" : "assets/runner.png",
    adoptedHash: sha256Hex(bytes), provenance: { source: "procedural", license: "fixture" },
  }) };
}

function model(options: {
  node?: string | null; mapped?: string; parent?: string; x?: number; rootScale?: number; offset?: number;
  rotation?: number[]; mirror?: boolean; gripScale?: number; unused?: string | null; paint?: string;
} = {}): Item {
  const base = buildMinimalValidGlb({ generator: options.paint ?? "original" });
  const { doc } = readGlbDocument(base);
  const scale = options.rootScale ?? 1;
  const nodes: Record<string, unknown>[] = [
    { name: "Body", scale: [scale, scale, scale], children: [1, 2] },
    { name: "Surface", mesh: 0 },
    { name: options.parent ?? "Arm", translation: [options.offset ?? 0, 0, 0], children: options.node === null ? [] : [3] },
  ];
  if (options.node !== null) nodes.push({
    name: options.node ?? "Socket_rightHand", translation: [options.x ?? 0.25, 0.5, 0],
    rotation: options.rotation, scale: [options.mirror ? -1 : options.gripScale ?? 1, 1, 1],
  });
  if (options.unused !== null) {
    (nodes[0]!.children as number[]).push(nodes.length);
    nodes.push({ name: options.unused ?? "Socket_chest" });
  }
  doc.nodes = nodes;
  const data = json(doc);
  const padded = Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4, 32)]);
  const bytes = Buffer.concat([base.subarray(0, 20), padded, base.subarray(20 + base.readUInt32LE(12))]);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(padded.length, 12);
  const result = item("model3d", bytes);
  result.actor = buildActorContractFromInspection({
    actorId: "hero", role: "environment_prop", stylePreset: "pbr", sourceGlbPath: result.slot.adoptedPath,
    sourceGlbSha256: result.slot.adoptedHash, inspection: inspectGlbBuffer(bytes), targetHeightMeters: 1,
    socketMap: { chest: "Socket_chest", ...(options.mapped ? { rightHand: options.mapped } : {}) },
  });
  return result;
}

function sprite(bottomMargin = 2, targetAnchorX = 5, color = 90): Item {
  const rgba = new Uint8Array(8 * 8 * 4);
  for (let row = 2; row < 6; row++) {
    for (let col = 1; col < 5; col++) rgba.set([color, 120, 130, 255], (row * 8 + col) * 4);
  }
  const { image } = normalizeSpriteFrameRgba({ width: 8, height: 8, rgba }, {
    canvasWidth: 10, canvasHeight: 10, bottomMargin, targetAnchorX,
  });
  return item("spritesheet", encodePngRgba(image));
}

function filesOf(items: Item[], bindings?: unknown[]) {
  const files = new Map<string, Buffer>([[manifestPath, json({ schemaVersion: 1, slots: items.map(i => i.slot) })]]);
  if (bindings) files.set(BINDINGS_PATH, json({ schemaVersion: 1, bindings }));
  for (const { bytes, slot, actor } of items) {
    files.set(slot.adoptedPath, bytes);
    if (actor) files.set(actorPath, json(actor));
    if (slot.kind === "spritesheet") files.set(foot.atlasPath, json(atlas));
  }
  return files;
}

function compare(before: Item, after: Item, binding: unknown = socket) {
  const files = filesOf([before], [binding, { ...socket, slot: "untouched" }]);
  const source: VerifiedSourceSnapshot = {
    files: [...files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256Hex: sha256Hex(bytes) })),
    readFile: async file => files.get(file) ?? null,
  };
  return diffSlotBindings(source, before.slot, {
    path: after.slot.adoptedPath, bytes: after.bytes, digest: after.slot.adoptedHash, actor: after.actor,
  });
}

describe("fixed replacement matrix", () => {
  const mapped = (name: string) => model({ node: name, mapped: name });
  const grip = model(), run = sprite();
  const bad = [
    ["B1 authored socket deleted", grip, model({ node: null }), socket, "fallback_degraded"],
    ["B2 mapped socket deleted", mapped("Palm"), model({ mapped: "Palm", node: null }), socket, "fallback_degraded"],
    ["B3 same node reparented", grip, model({ parent: "Elbow", offset: 0.15 }), socket, "drift"],
    ["B4 local translation", grip, model({ x: 0.31 }), socket, "drift"],
    ["B5 reflected grip", grip, model({ mirror: true }), socket, "drift"],
    ["B6 half turn", grip, model({ rotation: [0, 1, 0, 0] }), socket, "drift"],
    ["B7 cutout footline", run, sprite(4), foot, "drift"],
    ["B8 weapon after horizontal trim", run, sprite(2, 7), hand, "drift"],
  ] as const;
  it.each(bad)("%s", async (_, before, after, binding, status) => {
    const diffs = await compare(before, after, binding);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      status, slot: binding.slot, previousDigest: before.slot.adoptedHash, candidateDigest: after.slot.adoptedHash,
      consumer: binding.consumer, actionOrPose: binding.actionOrPose, bindingName: binding.bindingName, tolerance: binding.tolerance,
    });
    expect(blocksAdoption(diffs[0]!)).toBe(true);
    if (status === "fallback_degraded") expect(diffs[0]!.candidateValue?.source).toBe("bbox-fallback");
    if (binding === foot) expect(diffs[0]!.candidateValue).toMatchObject({ sourcePosition: [10], position: [-6] });
    if (binding === hand) expect(diffs[0]!.candidateValue).toMatchObject({ sourcePosition: [11, 10], position: [9, -6] });
  });

  const good = [
    ["G1 mapped node renamed", mapped("Palm"), mapped("Grip"), socket],
    ["G2 authored node renamed and remapped", grip, mapped("GripV2"), socket],
    ["G3 compensated double scale", grip, model({ rootScale: 2 }), socket],
    ["G4 compensated half scale", grip, model({ rootScale: 0.5 }), socket],
    ["G5 unused mapped socket deleted", grip, model({ unused: null }), socket],
    ["G6 unused attachment changed", grip, model({ unused: "Mount_banner" }), socket],
    ["G7 deliberate lift within tolerance", run, sprite(3), { ...foot, tolerance: { position: 3 } }],
    ["G8 optional ornament", run, sprite(2, 7), { ...hand, consumer: "costume.tassel", required: false }],
  ] as const;
  it.each(good)("%s", async (_, before, after, binding) => {
    const diffs = await compare(before, after, binding);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.status).toBe(binding.required ? "ok" : "drift");
    expect(blocksAdoption(diffs[0]!)).toBe(false);
  });
});

it("restores a packed frame to source space and ignores the neighboring sprite", () => {
  const rgba = new Uint8Array(12 * 8 * 4).fill(255);
  const packed = {
    ...layout, frame: { x: 6, y: 1, w: 4, h: 4 }, spriteSourceSize: { x: 6, y: 8, w: 4, h: 4 },
  };
  const image = { width: 12, height: 8, rgba };
  expect(projectSpriteFrameAnchor(image, packed, 3, hand.pointInTrim)).toEqual({ source: [9, 10], position: [3, -6] });
  expect(projectSpriteFrameAnchor(image, packed, 3, "footline")?.position).toEqual([0]);
  expect(projectSpriteFrameAnchor(image, { ...packed, rotated: true }, 3, "footline")).toBeNull();
});

it("invalidates either digest independently and never substitutes a stale observation", async () => {
  const a = model(), b = model({ x: 0.4 }), c = model({ x: 0.4, paint: "blue" });
  expect((await compare(a, b))[0]?.status).toBe("drift");
  expect((await compare(c, b))[0]?.status).toBe("ok");
  expect((await compare(c, a))[0]?.status).toBe("drift");
  expect(await compare(a, a)).toEqual([]);
  expect((await compare(a, { ...b, bytes: c.bytes }))[0]?.status).toBe("unknown");
});

it("compares signed rotations and optionally enforces fitted attachment scale", async () => {
  const before = model();
  const scaled = model({ gripScale: 1.2 });
  const binding = { ...socket, tolerance: { ...socket.tolerance, relativeScale: 0.1 } };
  expect((await compare(before, scaled, binding))[0]?.status).toBe("drift");
  expect((await compare(before, scaled))[0]?.status).toBe("ok");
  expect((await compare(before, model({ rotation: [0, 0, 0, -1] })))[0]?.status).toBe("ok");
  const bone = await compare(model({ node: "Hand_R" }), model({ node: null }));
  expect(bone[0]).toMatchObject({ previousValue: { source: "bone" }, status: "fallback_degraded" });
});

it("never blocks a shader-driven consumer or an unobservable sprite", async () => {
  const diffs = [
    ...await compare(model(), model({ x: 2 }), { ...socket, kind: "custom-shader" }),
    ...await compare(sprite(), sprite(4), { ...foot, frame: "unknown" }),
  ];
  expect(diffs).toHaveLength(2);
  for (const diff of diffs) {
    expect(diff.status).toBe("unknown");
    expect(blocksAdoption(diff)).toBe(false);
  }
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture(original: Item, bindings?: unknown[]) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "active-bindings-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "project");
  const store = new LocalCasStore(path.join(root, "store"));
  await store.init();
  const other = original.actor ? sprite() : model();
  for (const [name, bytes] of filesOf([original, other], bindings)) {
    await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
    await writeFile(path.join(workspace, name), bytes);
  }
  const media = createHostProjectMediaContext({
    canonicalWorkspaceDir: workspace, metaDir: path.join(root, "private"), project: { projectId: "bindings" },
  });
  cleanup.push(async () => media.close());
  const ctx = { store, engine: createStudioEngineAdapter(original.actor ? "three-3d" : "phaser-2d") };
  const { sourceRev: baselineSourceRev } = await store.snapshotSource(workspace);
  async function prepare(candidate: Item) {
    await media.stageVerifiedAssetBytes(candidate.slot.adoptedPath, candidate.bytes, candidate.slot.provenance, candidate.actor);
    const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
      ctx, baselineSourceRev, slots: [candidate.slot, other.slot], mediaContext: media,
    });
    return applyVerifiedAssets!;
  }
  async function replace(candidate: Item) {
    const staging = await store.createIsolatedStagingFromSourceRev(baselineSourceRev);
    cleanup.push(staging.cleanup);
    await (await prepare(candidate))(staging.stagingWorkspace);
    return (await store.snapshotSource(staging.stagingWorkspace)).sourceRev;
  }
  const digest = "a".repeat(64);
  const review = (sourceRev: string, artifactDigestHex = digest) => buildAssetReview({
    sourceRev, artifactDigestHex, evidenceDir: store.evidenceDir, frames: [], targets: [], userAttachments: [],
    manifest: { artifactDigestHex: digest, frames: [] } as unknown as Parameters<typeof buildAssetReview>[0]["manifest"],
  });
  return { store, baselineSourceRev, workspace, replace, prepare, review };
}

describe("staged adoption and author review against the sealed result", () => {
  const examples = [
    ["3D", model(), model({ x: 0.4 }), model({ paint: "blue" }), socket,
      "drift hero.rightHand at player.equip authored Arm/Socket_rightHand [0.25,0.5,0] -> authored Arm/Socket_rightHand [0.4,0.5,0]. Retest draw."],
    ["2D", sprite(), sprite(4), sprite(2, 5, 110), foot,
      "drift runner.sole at runner.land footline land_00 [0]px -> footline land_00 [-6]px. Retest land."],
  ] as const;
  it.each(examples)("%s reports the exact change and clears it after repair", async (_, before, bad, fixed, binding, line) => {
    const { replace, review, baselineSourceRev } = await fixture(before, [
      { ...binding, required: false }, before.actor ? foot : socket,
    ]);
    const broken = await replace(bad);
    const result = await review(broken);
    expect(result.handoff.bindingFindings).toEqual([line]);
    expect(result.bindingDiffs).toHaveLength(1);
    expect(result.bindingDiffs?.[0]).toMatchObject({
      previousDigest: before.slot.adoptedHash, candidateDigest: bad.slot.adoptedHash, status: "drift",
    });
    expect((await review(baselineSourceRev)).handoff).not.toHaveProperty("bindingFindings");
    expect((await review(broken, "b".repeat(64))).handoff).not.toHaveProperty("bindingFindings");
    const repaired = await review(await replace(fixed));
    expect(repaired.bindingDiffs?.[0]).toMatchObject({ candidateDigest: fixed.slot.adoptedHash, status: "ok" });
    expect(repaired.handoff).not.toHaveProperty("bindingFindings");
  });

  it.each(examples)("%s gates a required regression before writing any bytes", async (_, before, bad, fixed, binding) => {
    const { prepare, workspace, replace } = await fixture(before, [binding]);
    const apply = await prepare(bad);
    await expect(apply(workspace)).rejects.toThrow("Retest " + binding.actionOrPose);
    expect(await readFile(path.join(workspace, before.slot.adoptedPath))).toEqual(before.bytes);
    await expect(replace(fixed)).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it("re-reads the final atlas pivot and trim offset even for reused image bytes", async () => {
    const pivot = { ...foot, kind: "pivot", bindingName: "origin" };
    const { store, workspace, prepare, review } = await fixture(sprite(), [pivot, foot]);
    const apply = await prepare(sprite(2, 5, 111));
    const shifted = { ...layout, pivot: { x: 0.5, y: 0.5 } };
    const file = path.join(workspace, foot.atlasPath);
    await writeFile(file, json({ frames: { land_00: shifted } }));
    await expect(apply(workspace)).rejects.toThrow("runner.origin");
    await writeFile(file, json(atlas));
    await apply(workspace);
    const current = async () => review((await store.snapshotSource(workspace)).sourceRev);
    expect((await current()).handoff).not.toHaveProperty("bindingFindings");
    await writeFile(file, json({ frames: { land_00: { ...layout, spriteSourceSize: { ...layout.spriteSourceSize, y: 2 } } } }));
    expect((await current()).bindingDiffs?.map(d => d.status)).toEqual(["ok", "drift"]);
    await writeFile(file, json({ frames: { land_00: shifted } }));
    expect((await current()).bindingDiffs?.[0]).toMatchObject({
      status: "drift", previousValue: { position: [24, 36] }, candidateValue: { position: [24, 24] },
    });
  });

  it("allows an unobservable required consumer and reports unknown", async () => {
    const { replace, review } = await fixture(model(), [{ ...socket, kind: "custom-shader" }]);
    const result = await review(await replace(model({ x: 0.7 })));
    expect(result.handoff.bindingFindings).toEqual(["unknown hero.rightHand at player.equip unknown -> unknown. Retest draw."]);
  });

  it("does no extra source reads or review work for an undeclared project", async () => {
    const { prepare, store, workspace, review } = await fixture(model());
    const open = store.openSourceSnapshot.bind(store);
    const reads: string[] = [];
    const snapshots = vi.spyOn(store, "openSourceSnapshot").mockImplementation(async rev => {
      const source = await open(rev);
      return { ...source, readFile: (name, limit) => {
        reads.push(name);
        return source.readFile(name, limit);
      } };
    });
    await (await prepare(model({ node: null })))(workspace);
    const { sourceRev } = await store.snapshotSource(workspace);
    const count = snapshots.mock.calls.length;
    const result = await review(sourceRev);
    expect(snapshots).toHaveBeenCalledTimes(count);
    expect(reads.filter(file => file !== manifestPath)).toEqual([]);
    expect(result.handoff).not.toHaveProperty("bindingFindings");
    expect(result).not.toHaveProperty("bindingDiffs");
  });
});
