import { z } from "zod";
import {
  collectGltfSceneNodes, decodeImageRgba, inspectGlbBufferAsync, readGlbDocument, validateActorContractFile,
  type ActorContractFile, type GlbInspectionReport, type VerifiedSourceSnapshot,
} from "@pressmake/core";
import { MAX_MODEL3D_FILE_BYTES, type AssetSlotEntry } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { SpriteFrameLayout } from "@pressmake/engine-phaser-2d";

export const BINDINGS_PATH = "src/gameplay-bindings.json";
const label = z.string().trim().min(1).max(128).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
const unit = z.number().min(0).max(1);
const point = z.object({ x: unit, y: unit });
const distance = z.number().finite().nonnegative();

// The game declares consumers, not a catalog of available sockets or frames.
// A socketMap or an atlas entry alone says nothing about actual use.
const consumer = z.object({
  slot: label, bindingName: label, actionOrPose: label, consumer: label,
  required: z.boolean().default(false),
  tolerance: z.object({
    position: distance, angleDeg: distance.max(180).default(5), relativeScale: distance.optional(),
  }),
});
const socket = consumer.extend({
  kind: z.literal("socket"),
  // Extra uniform subject scale applied outside the fitted actor.
  gameplayScale: z.number().finite().positive().default(1),
});
const sprite = consumer.extend({
  kind: z.enum(["pivot", "footline", "point"]),
  gameplayScale: z.number().finite().positive(),
  atlasPath: label.regex(/^(?:src|assets)\/(?:[\w.-]+\/)*[\w.-]+\.json$/).refine(path => !path.split("/").includes("..")).optional(),
  frame: label.optional(), pointInTrim: point.optional(),
});
const observable = z.union([socket.strict(), sprite.strict()]);
type Consumer = z.infer<typeof consumer>;
type Binding = z.infer<typeof observable>;
type Value = {
  source: "mapped" | "authored" | "bone" | "bbox-fallback" | "pivot" | "footline" | "point";
  node: string | null;
  parent: string | null;
  position: number[];
  orientation?: number[];
  scale: number[];
  sourcePosition?: number[];
};
export type BindingDiff = Consumer & {
  previousDigest: string;
  candidateDigest: string;
  previousValue: Value | null;
  candidateValue: Value | null;
  status: "ok" | "drift" | "fallback_degraded" | "unknown";
};

const rect = z.object({
  x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
  w: z.number().int().positive(), h: z.number().int().positive(),
});
const frameLayout = z.object({
  frame: rect, rotated: z.boolean().default(false), spriteSourceSize: rect,
  sourceSize: rect.pick({ w: true, h: true }), pivot: point,
});

type ReadFile = VerifiedSourceSnapshot["readFile"];
type Asset = {
  bytes: Buffer;
  path: string;
  actor?: ActorContractFile | null | undefined;
  inspection?: GlbInspectionReport | undefined;
  readFile: ReadFile;
};

async function json(read: ReadFile, path: string) {
  const bytes = await read(path, 2 * 1024 * 1024);
  return bytes ? JSON.parse(bytes.toString("utf8")) : null;
}

async function observeSockets(asset: Asset, bindings: Binding[]): Promise<(Value | null)[]> {
  const { actor, bytes } = asset;
  const inspection = asset.inspection ?? await inspectGlbBufferAsync(bytes, { maxFileBytes: MAX_MODEL3D_FILE_BYTES });
  if (!inspection.bounds) throw new Error("Unknown actor bounds");
  const { doc } = readGlbDocument(bytes, MAX_MODEL3D_FILE_BYTES);
  // Validate the selected tree (including cycles) and pass only inert hierarchy
  // data to Three. No image, buffer, animation, URI or extension is loaded here.
  const tree = collectGltfSceneNodes(doc);
  const nodes = doc.nodes as Record<string, unknown>[];
  const scene = (doc.scenes as Record<string, unknown>[])[Number(doc.scene ?? 0)]!;
  const hierarchy = {
    asset: { version: "2.0" }, scenes: [{ name: scene.name, nodes: scene.nodes }],
    nodes: nodes.map(({ name, translation, rotation, scale, matrix, children, mesh }, index) =>
      tree.has(index) ? { name, translation, rotation, scale, matrix, children, mesh } : {}),
    // Preserve the mesh/bone distinction in the resolver's alias search.
    meshes: (doc.meshes as unknown[]).map(() => ({ primitives: [{ attributes: {} }] })),
    skins: (doc.skins as { joints: number[] }[] | undefined)?.map(({ joints }) => ({ joints })),
  };
  const { createConfiguredGltfLoader, resolveActorSockets } = await import("@pressmake/three-runtime/actor-loader");
  const loader = createConfiguredGltfLoader({ draco: false, meshopt: false, surfaceEvidence: false });
  const inner = (await loader.parseAsync(JSON.stringify(hierarchy), "")).scene;
  // Match loadActorWithContract in an isolated subject frame. No scene or
  // camera transform can contaminate the resulting socket world transform.
  const root = inner.clone(false);
  root.name = "pressmake_actor_root";
  root.add(inner);
  root.scale.setScalar(actor?.recommendedScale ?? 1);
  root.position.y = actor?.pivotOffsetY ?? 0;
  root.rotation.y = (actor?.facingYawDeg ?? 0) * Math.PI / 180;
  const resolver = resolveActorSockets(root, { contract: actor ?? null, restBounds: inspection.bounds });
  try {
    return bindings.map(binding => {
      if (binding.kind !== "socket") return null;
      const info = resolver.getSocketInfo(binding.bindingName);
      const transform = resolver.getSocketWorldTransform(binding.bindingName);
      if (!info || !transform) return null;
      const { position, quaternion, scale } = transform;
      const orientation = quaternion.normalize().toArray();
      const local = position.multiplyScalar(binding.gameplayScale).toArray();
      const fitted = scale.multiplyScalar(binding.gameplayScale).toArray();
      if (![...local, ...orientation, ...fitted].every(Number.isFinite) || fitted.includes(0)) return null;
      return {
        source: ({ "socket-map": "mapped", "author-node": "authored", bone: "bone", "aabb-anchor": "bbox-fallback" } as const)[info.source],
        node: info.matchedNodeName,
        parent: (info.source === "bone" ? info.parentNode.parent?.name : info.parentNode.name) || null,
        position: local, orientation, scale: fitted,
      };
    });
  } finally {
    resolver.dispose();
  }
}

async function observeSprites(asset: Asset, slot: AssetSlotEntry, bindings: Binding[]): Promise<(Value | null)[]> {
  const { projectSpriteFrameAnchor } = await import("@pressmake/engine-phaser-2d");
  const image = decodeImageRgba(asset.bytes);
  const { width: w, height: h } = image;
  const atlases = new Map<string, Promise<unknown>>();
  return Promise.all(bindings.map(async (binding): Promise<Value | null> => {
    if (binding.kind === "socket") return null;
    let layout: SpriteFrameLayout;
    if (binding.atlasPath && binding.frame) {
      const path = binding.atlasPath;
      if (!atlases.has(path)) atlases.set(path, json(asset.readFile, path).catch(() => null));
      const atlas = await atlases.get(path) as { frames?: Record<string, unknown> } | null;
      const parsed = frameLayout.safeParse(atlas?.frames?.[binding.frame]);
      if (!parsed.success) return null;
      layout = parsed.data;
    } else {
      if (binding.atlasPath || binding.frame || slot.kind !== "sprite" || !slot.anchor) return null;
      const frame = { x: 0, y: 0, w, h };
      layout = { frame, spriteSourceSize: frame, sourceSize: { w, h }, pivot: slot.anchor };
    }
    const anchor = binding.kind === "point" ? binding.pointInTrim : binding.kind;
    if (!anchor) return null;
    const measured = projectSpriteFrameAnchor(image, layout, binding.gameplayScale, anchor);
    if (!measured || !measured.position.every(Number.isFinite)) return null;
    return {
      source: binding.kind, node: binding.frame ?? slot.slotId, parent: binding.atlasPath ?? null,
      position: measured.position, sourcePosition: measured.source, scale: [binding.gameplayScale],
    };
  }));
}

function compare(before: Value | null, after: Value | null, tolerance: Consumer["tolerance"]): BindingDiff["status"] {
  if (!before || !after) return "unknown";
  if (before.source !== "bbox-fallback" && after.source === "bbox-fallback") return "fallback_degraded";
  const delta = Math.hypot(...before.position.map((n, i) => n - after.position[i]!));
  if (delta > tolerance.position + 1e-8) return "drift";
  if (before.orientation && after.orientation) {
    // q and -q encode the same rotation. Reflections can leave q unchanged.
    const dot = before.orientation.reduce((sum, n, i) => sum + n * after.orientation![i]!, 0);
    const angle = 2 * Math.acos(Math.min(1, Math.abs(dot))) * 180 / Math.PI;
    if (angle > tolerance.angleDeg + 1e-6 || before.scale.some((n, i) => n * after.scale[i]! < 0)) return "drift";
    const { relativeScale } = tolerance;
    if (relativeScale !== undefined &&
        before.scale.some((n, i) => Math.abs(after.scale[i]! / n - 1) > relativeScale + 1e-8)) return "drift";
    if (before.node && before.node === after.node && before.parent && after.parent && before.parent !== after.parent) return "drift";
  }
  return "ok";
}

export function blocksAdoption(diff: BindingDiff) {
  return diff.required && (diff.status === "fallback_degraded" || diff.status === "drift");
}

interface Replacement {
  path: string;
  bytes: Buffer;
  digest: string;
  actor?: ActorContractFile | null | undefined;
  rebuildActor?: (previous: ActorContractFile) => ActorContractFile;
  previousBytes?: Buffer;
  previousInspection?: GlbInspectionReport;
  inspection?: GlbInspectionReport;
  readFile?: ReadFile;
}

async function readActor(read: ReadFile, path: string, digest: string) {
  const raw = await json(read, path.replace(/\.glb$/i, ".actor.json"));
  if (!raw) return null;
  const actor = validateActorContractFile(raw);
  if (actor.sourceGlbPath !== path || actor.sourceGlbSha256.toLowerCase() !== digest) {
    throw new Error("Unbound actor contract");
  }
  return actor;
}

/** Per-call observations only. A preview or earlier digest can never authorize a replacement. */
export async function diffSlotBindings(source: VerifiedSourceSnapshot, slot: AssetSlotEntry, next: Replacement): Promise<BindingDiff[]> {
  const path = slot.adoptedPath.replace(/^\.\//, "");
  const previousDigest = slot.adoptedHash.toLowerCase(), candidateDigest = next.digest.toLowerCase();
  if (previousDigest === candidateDigest || !["model3d", "sprite", "spritesheet"].includes(slot.kind)) return [];
  const declarations = await json(source.readFile, BINDINGS_PATH).catch(() => null);
  if (declarations?.schemaVersion !== 1 || !Array.isArray(declarations.bindings)) return [];
  const diffs: BindingDiff[] = [];
  const observations: { binding: Binding; diff: BindingDiff }[] = [];
  for (const raw of declarations.bindings) {
    if (raw?.slot !== slot.slotId) continue;
    const identity = consumer.safeParse(raw);
    if (!identity.success) continue;
    const diff: BindingDiff = {
      ...identity.data, previousDigest, candidateDigest, previousValue: null, candidateValue: null, status: "unknown",
    };
    diffs.push(diff);
    const parsed = observable.safeParse(raw);
    if (parsed.success && (slot.kind === "model3d") === (parsed.data.kind === "socket")) {
      observations.push({ binding: parsed.data, diff });
    }
  }
  if (!observations.length) return diffs;
  const bindings = observations.map(row => row.binding);
  const read = next.readFile ?? source.readFile;
  async function observe(previous: boolean) {
    const bytes = previous ? next.previousBytes ?? await source.readFile(path, MAX_MODEL3D_FILE_BYTES) : next.bytes;
    if (!bytes || sha256Hex(bytes) !== (previous ? previousDigest : candidateDigest)) return [];
    const asset = { bytes, path: previous ? path : next.path, readFile: previous ? source.readFile : read };
    if (slot.kind !== "model3d") return observeSprites(asset, slot, bindings);
    let actor: ActorContractFile | null;
    if (previous) {
      actor = await readActor(source.readFile, path, previousDigest);
    } else if (next.rebuildActor) {
      const original = await readActor(source.readFile, path, previousDigest);
      actor = original && next.rebuildActor(original);
    } else {
      actor = next.actor === undefined ? await readActor(read, next.path, candidateDigest) : next.actor;
    }
    if (actor && (actor.sourceGlbPath !== asset.path ||
        actor.sourceGlbSha256.toLowerCase() !== (previous ? previousDigest : candidateDigest))) return [];
    return observeSockets({ ...asset, actor, inspection: previous ? next.previousInspection : next.inspection }, bindings);
  }
  const before = await observe(true).catch(() => []);
  const after = await observe(false).catch(() => []);
  observations.forEach(({ diff }, index) => {
    diff.previousValue = before[index] ?? null;
    diff.candidateValue = after[index] ?? null;
    diff.status = compare(diff.previousValue, diff.candidateValue, diff.tolerance);
  });
  return diffs;
}
