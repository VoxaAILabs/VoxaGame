import { createTempWorkspace } from "./healthy-temp.js";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, open, realpath, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BlenderAssetJobOrderSchema,
  BlenderAssetJobReceiptSchema,
  BlenderCapabilityReportSchema,
  BlenderFailureDetailSchema,
  BlenderLibraryRecipeIdSchema,
  BlenderLodTargetsSchema,
  DEFAULT_BLENDER_WALL_CLOCK_SEC,
  EnvironmentSlotManifestEntrySchema,
  MAX_BLENDER_WALL_CLOCK_SEC,
  assertSafeRelativePosixPath,
  canRunBlenderJobMode,
  canonicalJson,
  computeBlenderJobKeyPayload,
  type BlenderAssetExecutor,
  type BlenderAssetJobOrder,
  type BlenderAssetJobReceipt,
  type BlenderAssetJobStatus,
  type BlenderCapabilityReport,
  type BlenderFailureDetail,
  type BlenderJobKeyInput,
  type BlenderLibraryRecipeId,
  type BlenderSandboxMode,
  type EnvironmentArchetype,
  type EnvironmentSlotColliderKind,
  type EnvironmentSlotManifestEntry,
  type Local3dFailureReasonCode,
  type Local3dFailureRuleId,
  type Local3dFailureStage,
  type Local3dPythonExceptionType,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { bakeBlenderPbr, verifyHeroLods, type BlenderMaterialStyle } from "./blender-pbr-bake.js";
import { HERO_BODY_PYTHON } from "./blender-hero-body.js";
import {
  BLENDER_PYTHON_AST_GUARD_SNIPPET,
  MACOS_SANDBOX_EXEC_BIN,
  blenderSandboxPolicyHash,
  BlenderSandboxEnforcementError,
  checkBlenderPythonScriptSafety,
  normalizeStaticViolationRuleId,
  runBlenderInSandbox,
  sanitizeBlockedModuleName,
  scanBlenderJobOutputs,
  verifyBlenderOsSandbox,
} from "./blender-sandbox.js";
import {
  discoverBlenderCli,
  probeBlenderGltfExporter,
  type BlenderSpawnSpec,
} from "./blender-tools.js";
import {
  BLENDER_GLB_OPTIMIZER_VERSION,
  buildMultiLodGlbSet,
} from "./glb-wasm-optimizer.js";
import { MediaJobJournal } from "./media-job-journal.js";
import {
  assertNoSymlinkPath,
  ensureParentDirsNoSymlink,
  readRegularFileBounded,
  renameWithWindowsRetry,
  resolveWorkspacePath,
} from "./sandbox.js";

export const BLENDER_RUNNER_VERSION = "blender-asset-runner-v5";
export const BLENDER_RUNNER_OPTIMIZER_VERSION = `${BLENDER_GLB_OPTIMIZER_VERSION}/${BLENDER_RUNNER_VERSION}`;
export const MAX_BLENDER_CONCURRENCY = 4;
export const DEFAULT_BLENDER_CAPABILITY_CACHE_TTL_MS = 30 * 60_000;

export function resolveDefaultBlenderConcurrency(cpuCount = os.cpus().length): number {
  const safeCpus = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1;
  return Math.min(MAX_BLENDER_CONCURRENCY, Math.max(1, Math.floor(safeCpus / 2)));
}

export const BLENDER_SUPPORTED_RECIPES: readonly BlenderLibraryRecipeId[] = [
  "hero-sports-car-lod0",
  "hero-character-rigged",
  "architectural-facade-block",
  "street-prop-hero",
  "terrain-cliff-setpiece",
];

export const DEFAULT_RECIPE_PRESERVE_NODES: Readonly<Record<BlenderLibraryRecipeId, readonly string[]>> = {
  "hero-sports-car-lod0": [
    "Chassis_Body",
    "Cockpit_Interior",
    "Mirror_Rearview",
    "Steering_Wheel",
    "Rear_Diffuser_Grille",
    "Tail_Lenses",
    "Canopy_Laminated",
    "Aero_Panel_Seams",
    "Caliper_FL",
    "Caliper_FR",
    "Caliper_RL",
    "Caliper_RR",
    "Wheel_FL",
    "Wheel_FR",
    "Wheel_RL",
    "Wheel_RR",
  ],
  "hero-character-rigged": ["Hero_Armature", "Hero_Body"],
  "architectural-facade-block": [
    "Storefront_Base",
    "Entry_Awning",
    "Facade_Body",
    "Balcony_Tier",
    "Parapet_Crown",
    "Rooftop_Equipment",
  ],
  "street-prop-hero": ["Prop_Base", "Prop_Primary", "Prop_Detail"],
  "terrain-cliff-setpiece": ["Cliff_Strata", "Cliff_Boulders"],
};

const RECIPE_ARCHETYPE: Readonly<Record<BlenderLibraryRecipeId, EnvironmentArchetype>> = {
  "hero-sports-car-lod0": "landmark-prop",
  "hero-character-rigged": "landmark-prop",
  "architectural-facade-block": "street-block",
  "street-prop-hero": "landmark-prop",
  "terrain-cliff-setpiece": "terrain-chunk",
};

const RECIPE_COLLIDER: Readonly<Record<BlenderLibraryRecipeId, EnvironmentSlotColliderKind>> = {
  "hero-sports-car-lod0": "box",
  "hero-character-rigged": "box",
  "architectural-facade-block": "box",
  "street-prop-hero": "box",
  "terrain-cliff-setpiece": "trimesh",
};

/**
 * Computes a deterministic 64-char SHA-256 hex `jobKey` from normalized Wave 3A job inputs.
 */
export function computeBlenderJobKey(input: BlenderJobKeyInput): string {
  const payload = computeBlenderJobKeyPayload(input);
  return sha256Hex(Buffer.from(canonicalJson(payload), "utf8"));
}

function sanitizeSlotSlug(slotId: string): string {
  const cleaned = slotId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "blender-asset";
}

function joinRelPosix(dirRel: string, fileName: string): string {
  const cleanDir = dirRel.replace(/^\/+|\/+$/g, "");
  const combined = cleanDir ? `${cleanDir}/${fileName}` : fileName;
  return assertSafeRelativePosixPath(combined);
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(onWake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        const err = new Error("Blender job cancelled while waiting for concurrency slot");
        err.name = "AbortError";
        reject(err);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(onWake);
    });
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

async function atomicWriteWorkspaceFile(
  workspaceDir: string,
  relPath: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const normalized = assertSafeRelativePosixPath(relPath);
  const abs = await resolveWorkspacePath(workspaceDir, normalized, { allowMissingLeaf: true });
  const canonicalRoot = await realpath(workspaceDir);
  const segments = normalized.split("/");
  const parentDir = await ensureParentDirsNoSymlink(canonicalRoot, segments);
  await assertNoSymlinkPath(abs, { leaf: "file", allowMissing: true });

  const tmpPath = path.join(parentDir, `.pm-blender-${randomUUID()}`);
  const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
  const fh = await open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o644);
  try {
    await fh.writeFile(bytes, { signal });
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await fh.close();
  try {
    await renameWithWindowsRetry(tmpPath, abs, signal);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Validate the journal and the receipt against the same bounded read of each
 * file. Require exact path coverage before doing any I/O, including cache copies. */
async function readVerifiedArtifactsFromDisk(
  workspaceDir: string,
  artifactHashes: Readonly<Record<string, string>>,
  receipt: BlenderAssetJobReceipt,
  outputRelDir: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Map<string, Buffer> | null> {
  const paths = listReceiptArtifactRelPaths(receipt);
  if (!paths.length || paths.length !== Object.keys(artifactHashes).length ||
      paths.some((rel) => !Object.hasOwn(artifactHashes, rel) || !isRelPathInsideDir(rel, outputRelDir)) ||
      receipt.lodEntries.some((entry) => artifactHashes[entry.glbRelPath]?.toLowerCase() !== entry.glbSha256Hex.toLowerCase())) {
    return null;
  }
  let remaining = maxBytes;
  const checked = await Promise.all(paths.map(async (rel) => {
    try {
      const abs = await resolveWorkspacePath(workspaceDir, rel);
      const st = await lstat(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > remaining) return null;
      remaining -= st.size;
      const buf = await readRegularFileBounded(abs, st.size, signal);
      if (buf.length !== st.size || sha256Hex(buf) !== artifactHashes[rel]!.toLowerCase()) return null;
      return [rel, buf] as const;
    } catch { return null; }
  }));
  signal?.throwIfAborted();
  const verified = new Map(checked.filter((file) => file !== null));
  return verified.size === paths.length ? verified : null;
}

function isRelPathInsideDir(relPath: string, outputRelDir: string): boolean {
  const cleanRel = assertSafeRelativePosixPath(relPath);
  const cleanDir = assertSafeRelativePosixPath(outputRelDir);
  return cleanRel.startsWith(`${cleanDir}/`);
}

function rewriteRelPathToTargetDir(
  sourceRelPath: string,
  sourceOutputRelDir: string,
  targetOutputRelDir: string,
): string {
  const cleanSource = assertSafeRelativePosixPath(sourceRelPath);
  const cleanSourceDir = assertSafeRelativePosixPath(sourceOutputRelDir);
  const prefix = `${cleanSourceDir}/`;
  const suffix = cleanSource.startsWith(prefix)
    ? cleanSource.slice(prefix.length)
    : path.posix.basename(cleanSource);
  return joinRelPosix(targetOutputRelDir, suffix);
}

function listReceiptArtifactRelPaths(receipt: BlenderAssetJobReceipt): string[] {
  const paths: string[] = [];
  if (receipt.rawBlendRelPath) paths.push(receipt.rawBlendRelPath);
  if (receipt.rawGlbRelPath) paths.push(receipt.rawGlbRelPath);
  for (const entry of receipt.lodEntries) {
    paths.push(entry.glbRelPath);
  }
  return [...new Set(paths)];
}

async function assertReceiptOutputsInsideDir(
  workspaceDir: string,
  receipt: BlenderAssetJobReceipt,
  outputRelDir: string,
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  const cleanDir = assertSafeRelativePosixPath(outputRelDir);
  const lodHashByPath = new Map<string, string>();
  for (const entry of receipt.lodEntries) {
    lodHashByPath.set(assertSafeRelativePosixPath(entry.glbRelPath), entry.glbSha256Hex.toLowerCase());
  }
  const allPaths = listReceiptArtifactRelPaths(receipt);
  if (allPaths.length === 0) {
    throw new Error(`Completed Blender receipt has no output artifacts under "${cleanDir}"`);
  }
  for (const relPath of allPaths) {
    signal?.throwIfAborted();
    if (!isRelPathInsideDir(relPath, cleanDir)) {
      throw new Error(
        `Blender receipt artifact "${relPath}" is outside requested outputRelDir "${cleanDir}"`,
      );
    }
    const abs = await resolveWorkspacePath(workspaceDir, relPath);
    const st = await lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Blender receipt artifact "${relPath}" is missing or not a regular file`);
    }
    const expectedLodHash = lodHashByPath.get(assertSafeRelativePosixPath(relPath));
    if (expectedLodHash) {
      const buf = await readRegularFileBounded(abs, maxFileBytes, signal);
      if (sha256Hex(buf) !== expectedLodHash) {
        throw new Error(`Blender receipt artifact "${relPath}" SHA-256 mismatch on disk`);
      }
    }
  }
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error("Blender job cancelled while waiting for in-flight execution");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      const err = new Error("Blender job cancelled while waiting for another owner");
      err.name = "AbortError";
      reject(err);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Host-audited parametric bpy modeling library and controlled script loader.
 * Runs exclusively inside Blender `--background --factory-startup --disable-autoexec`.
 */
const BLENDER_HOST_LOADER_PYTHON = String.raw`
import json
import math
import os
import random
import sys
import bpy
import bmesh
from mathutils import Euler, Matrix, Vector

${BLENDER_PYTHON_AST_GUARD_SNIPPET}

def set_bsdf_input(bsdf, names, value):
    for name in names:
        if name in bsdf.inputs:
            bsdf.inputs[name].default_value = value
            return

# Some Blender builds create a default shader even for materials authored
# solely through the material properties. glTF reads that shader, silently
# dropping the authored values. Compare to this runtime's factory graph,
# never to a hard-coded color or material name.
def sync_simple_materials():
    def plain_shader(mat):
        nt = mat.node_tree
        if not nt or nt.animation_data or len(nt.nodes) != 2 or len(nt.links) != 1:
            return None
        link = nt.links[0]
        if (link.from_node.type != "BSDF_PRINCIPLED" or link.to_node.type != "OUTPUT_MATERIAL"
                or link.to_socket != link.to_node.inputs.get("Surface") or link.from_node.mute):
            return None
        return link.from_node

    def defaults(node):
        for socket in node.inputs:
            value = getattr(socket, "default_value", None)
            yield tuple(value) if hasattr(value, "__len__") else value

    factory = bpy.data.materials.new("Material reference")
    try:
        shader = plain_shader(factory)
        if not shader:
            return
        inputs = tuple(defaults(shader))
        for mat in bpy.data.materials:
            if mat == factory or mat.animation_data or mat.library or mat.get("pressmakeViewportOnly"):
                continue
            node = plain_shader(mat)
            if not node or tuple(defaults(node)) != inputs:
                continue
            if tuple(mat.diffuse_color[:3]) != tuple(factory.diffuse_color[:3]):
                set_bsdf_input(node, ("Base Color",), (*mat.diffuse_color[:3], 1.0))
            if mat.metallic != factory.metallic:
                set_bsdf_input(node, ("Metallic",), mat.metallic)
            if mat.roughness != factory.roughness:
                set_bsdf_input(node, ("Roughness",), mat.roughness)
    finally:
        bpy.data.materials.remove(factory)

def make_pbr_material(name, base_color, metallic=0.0, roughness=0.45, emission=None, emission_strength=0.0, coat=0.0, alpha=1.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    if bsdf is None:
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    set_bsdf_input(bsdf, ("Base Color",), (base_color[0], base_color[1], base_color[2], 1.0))
    set_bsdf_input(bsdf, ("Metallic",), float(metallic))
    set_bsdf_input(bsdf, ("Roughness",), float(roughness))
    if coat > 0.0:
        set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), float(coat))
    if alpha < 1.0:
        set_bsdf_input(bsdf, ("Alpha",), float(alpha))
        if hasattr(mat, "blend_method"):
            try:
                mat.blend_method = "BLEND"
            except Exception:
                pass
    if emission is not None and emission_strength > 0.0:
        set_bsdf_input(bsdf, ("Emission Color", "Emission"), (emission[0], emission[1], emission[2], 1.0))
        set_bsdf_input(bsdf, ("Emission Strength",), float(emission_strength))
    return mat

def create_mesh_object(name, bm, material=None, location=(0.0, 0.0, 0.0), smooth=True):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    if smooth:
        for poly in mesh.polygons:
            poly.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = Vector(location)
    if material is not None:
        if isinstance(material, (list, tuple)):
            for m in material:
                obj.data.materials.append(m)
        else:
            obj.data.materials.append(material)
    return obj

def bm_add_box(bm, center, size, mat_index=0, rot_euler=(0.0, 0.0, 0.0)):
    sx, sy, sz = size
    mat = Matrix.Translation(Vector(center)) @ Euler(rot_euler, "XYZ").to_matrix().to_4x4() @ Matrix.Diagonal((sx, sy, sz, 1.0))
    ret = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    verts = set(ret["verts"])
    for f in bm.faces:
        if all(v in verts for v in f.verts):
            f.material_index = mat_index
    return ret["verts"]

def bm_add_cylinder(bm, center, radius_bottom, radius_top, depth, segments=24, mat_index=0, rot_euler=(0.0, 0.0, 0.0)):
    mat = Matrix.Translation(Vector(center)) @ Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    ret = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius_bottom,
        radius2=radius_top,
        depth=depth,
        matrix=mat,
    )
    verts = set(ret["verts"])
    for f in bm.faces:
        if all(v in verts for v in f.verts):
            f.material_index = mat_index
    return ret["verts"]

def bm_add_revolved_profile(bm, profile_rz, segments=48, axis="X", center=(0.0, 0.0, 0.0), mat_index=0):
    cx, cy, cz = center
    rings = []
    for i in range(segments):
        ang = (2.0 * math.pi * i) / segments
        ca, sa = math.cos(ang), math.sin(ang)
        ring = []
        for r, axial in profile_rz:
            if axis == "X":
                v = bm.verts.new((cx + axial, cy + r * ca, cz + r * sa))
            elif axis == "Y":
                v = bm.verts.new((cx + r * ca, cy + axial, cz + r * sa))
            else:
                v = bm.verts.new((cx + r * ca, cy + r * sa, cz + axial))
            ring.append(v)
        rings.append(ring)
    n_pts = len(profile_rz)
    for i in range(segments):
        r0 = rings[i]
        r1 = rings[(i + 1) % segments]
        for j in range(n_pts):
            jn = (j + 1) % n_pts
            try:
                f = bm.faces.new((r0[j], r1[j], r1[jn], r0[jn]))
                f.material_index = mat_index
            except ValueError:
                pass

def add_uv_projection(obj):
    mesh = obj.data
    if not mesh.uv_layers:
        mesh.uv_layers.new(name="UVMap")
    uv_layer = mesh.uv_layers.active.data
    verts = mesh.vertices
    for poly in mesh.polygons:
        n = poly.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for li in poly.loop_indices:
            co = verts[mesh.loops[li].vertex_index].co
            if az >= ax and az >= ay:
                uv_layer[li].uv = (co.x * 0.5 + 0.5, co.y * 0.5 + 0.5)
            elif ax >= ay:
                uv_layer[li].uv = (co.y * 0.5 + 0.5, co.z * 0.5 + 0.5)
            else:
                uv_layer[li].uv = (co.x * 0.5 + 0.5, co.z * 0.5 + 0.5)

def build_hero_sports_car_lod0(params, seed):
    rng = random.Random(seed)
    subsurf_levels = int(params.get("subsurfLevels", 2))
    subsurf_levels = max(0, min(3, subsurf_levels))
    wheel_segments = int(params.get("wheelSegments", 40))
    wheel_segments = max(24, min(64, (wheel_segments+3)//4*4))
    paint_rgb = params.get("paintColor", [0.06, 0.34, 0.78])
    if not (isinstance(paint_rgb, list) and len(paint_rgb) == 3):
        paint_rgb = [0.06, 0.34, 0.78]

    mat_paint = make_pbr_material("CarPaint_CyberMetallic", paint_rgb, metallic=0.86, roughness=0.16, coat=1.0)
    mat_glass = make_pbr_material("Cockpit_Glass", (0.04, 0.08, 0.14), metallic=0.08, roughness=0.05, coat=0.9, alpha=0.46)
    mat_carbon = make_pbr_material("Trim_CarbonMatte", (0.05, 0.055, 0.065), metallic=0.22, roughness=0.40)
    mat_rubber = make_pbr_material("Tire_Rubber", (0.04, 0.04, 0.045), metallic=0.0, roughness=0.84)
    mat_alloy = make_pbr_material("Rim_Alloy", (0.76, 0.79, 0.84), metallic=0.94, roughness=0.20)
    mat_dashboard = make_pbr_material("Dashboard_Emissive", (0.06, 0.08, 0.10), metallic=0.0, roughness=0.45, emission=(0.8, 0.95, 1.0), emission_strength=0.1)
    mat_head = make_pbr_material("Headlight_Emissive", (0.85, 0.96, 1.0), metallic=0.0, roughness=0.1, emission=(0.8, 0.95, 1.0), emission_strength=6.5)
    mat_tail = make_pbr_material("Taillight_Emissive", (0.95, 0.08, 0.12), metallic=0.0, roughness=0.12, emission=(1.0, 0.011, 0.006), emission_strength=4.2)
    mat_caliper = make_pbr_material("BrakeCaliper_Accent", (0.88, 0.14, 0.08), metallic=0.5, roughness=0.28)
    mat_leather = make_pbr_material("Cockpit_Leather", (0.09, 0.095, 0.11), metallic=0.02, roughness=0.62)

${HERO_BODY_PYTHON}

    # --- 2. Cockpit_Interior: dashboard, console, twin bucket seats ---
    bm_cockpit = bmesh.new()
    bm_add_box(bm_cockpit, (0.0, 0.0, 0.24), (1.28, 1.38, 0.08), mat_index=0)
    bm_add_box(bm_cockpit, (0.0, 0.58, 0.66), (1.24, 0.36, 0.24), mat_index=0)
    bm_add_box(bm_cockpit, (0.0, 0.48, 0.74), (0.56, 0.08, 0.14), mat_index=2)
    bm_add_box(bm_cockpit, (0.0, -0.04, 0.42), (0.24, 1.18, 0.28), mat_index=1)
    for sx in (-0.36, 0.36):
        bm_add_box(bm_cockpit, (sx, -0.14, 0.36), (0.44, 0.48, 0.11), mat_index=0)
        bm_add_box(bm_cockpit, (sx, -0.36, 0.68), (0.42, 0.12, 0.58), mat_index=0, rot_euler=(-0.18, 0.0, 0.0))
        bm_add_box(bm_cockpit, (sx, -0.40, 0.98), (0.24, 0.10, 0.18), mat_index=0)
        bm_add_box(bm_cockpit, (sx - 0.19, -0.24, 0.56), (0.08, 0.34, 0.34), mat_index=1)
        bm_add_box(bm_cockpit, (sx + 0.19, -0.24, 0.56), (0.08, 0.34, 0.34), mat_index=1)
    cockpit_obj = create_mesh_object("Cockpit_Interior", bm_cockpit, material=[mat_leather, mat_carbon, mat_dashboard])
    if subsurf_levels > 0:
        m_c = cockpit_obj.modifiers.new("CockpitSubsurf", "SUBSURF")
        m_c.levels = min(2, subsurf_levels)
        m_c.render_levels = min(2, subsurf_levels)
    add_uv_projection(cockpit_obj)

    # --- 3. Mirror_Rearview: interior mirror + aero side mirrors ---
    bm_mirror = bmesh.new()
    bm_add_box(bm_mirror, (0.0, 0.36, 1.05), (0.24, 0.05, 0.075), mat_index=0)
    bm_add_box(bm_mirror, (0.0, 0.39, 1.09), (0.03, 0.04, 0.08), mat_index=0)
    bm_add_box(bm_mirror, (0.0, 0.33, 1.05), (0.21, 0.015, 0.06), mat_index=1)
    for side in (-1.0, 1.0):
        bm_add_box(bm_mirror, (side * 1.02, 0.48, 0.84), (0.18, 0.06, 0.045), mat_index=0, rot_euler=(0.0, side * 0.18, 0.0))
        bm_add_box(bm_mirror, (side * 1.12, 0.46, 0.87), (0.19, 0.11, 0.095), mat_index=2)
        bm_add_box(bm_mirror, (side * 1.12, 0.40, 0.87), (0.16, 0.015, 0.075), mat_index=1)
    mirror_obj = create_mesh_object("Mirror_Rearview", bm_mirror, material=[mat_carbon, mat_alloy, mat_paint])
    if subsurf_levels > 0:
        m_m = mirror_obj.modifiers.new("MirrorSubsurf", "SUBSURF")
        m_m.levels = 1
        m_m.render_levels = 1
    add_uv_projection(mirror_obj)

    # --- 4. Steering_Wheel: sport wheel rim, hub, 3 spokes ---
    bm_steer = bmesh.new()
    steer_center = (-0.36, 0.34, 0.74)
    rim_r = 0.165
    tube_r = 0.020
    rim_segs = 32
    tube_segs = 12
    torus_rings = []
    for i in range(rim_segs):
        theta = (2.0 * math.pi * i) / rim_segs
        ct, st = math.cos(theta), math.sin(theta)
        ring = []
        for j in range(tube_segs):
            phi = (2.0 * math.pi * j) / tube_segs
            cp, sp = math.cos(phi), math.sin(phi)
            rx = (rim_r + tube_r * cp) * ct
            rz = (rim_r + tube_r * cp) * st
            ry = tube_r * sp
            ring.append(bm_steer.verts.new((rx, ry, rz)))
        torus_rings.append(ring)
    for i in range(rim_segs):
        r0 = torus_rings[i]
        r1 = torus_rings[(i + 1) % rim_segs]
        for j in range(tube_segs):
            jn = (j + 1) % tube_segs
            f = bm_steer.faces.new((r0[j], r1[j], r1[jn], r0[jn]))
            f.material_index = 0
    bm_add_cylinder(bm_steer, (0.0, 0.0, 0.0), 0.052, 0.048, 0.055, segments=20, mat_index=1, rot_euler=(math.pi * 0.5, 0.0, 0.0))
    for ang in (0.0, math.pi, -math.pi * 0.5):
        sx = math.cos(ang) * 0.085
        sz = math.sin(ang) * 0.085
        bm_add_box(bm_steer, (sx, 0.0, sz), (0.14 if abs(math.cos(ang)) > 0.5 else 0.032, 0.024, 0.032 if abs(math.cos(ang)) > 0.5 else 0.14), mat_index=1)
    steer_obj = create_mesh_object("Steering_Wheel", bm_steer, material=[mat_leather, mat_carbon], location=steer_center)
    steer_obj.rotation_euler = Euler((0.28, 0.0, 0.0), "XYZ")
    add_uv_projection(steer_obj)

    # --- 5. Independent Wheels: Wheel_FL, Wheel_FR, Wheel_RL, Wheel_RR ---
    wheel_specs = [
        ("Wheel_FL", (-0.872, 1.38, 0.35), 0.35, 0.27),
        ("Wheel_FR", (0.872, 1.38, 0.35), 0.35, 0.27),
        ("Wheel_RL", (-0.887, -1.36, 0.365), 0.365, 0.31),
        ("Wheel_RR", (0.887, -1.36, 0.365), 0.365, 0.31),
    ]
    for w_name, loc, radius, width in wheel_specs:
        bm_w = bmesh.new()
        hw = width * 0.5
        rim_r_outer = radius * 0.67
        tire_profile = [
            (rim_r_outer, -hw * 0.88),
            (radius * 0.88, -hw),
            (radius, -hw * 0.84),
            (radius, -hw * 0.30),
            (radius, hw * 0.30),
            (radius, hw * 0.84),
            (radius * 0.88, hw),
            (rim_r_outer, hw * 0.88),
            (rim_r_outer * 0.92, hw * 0.78),
            (rim_r_outer * 0.92, -hw * 0.78),
        ]
        bm_add_revolved_profile(bm_w, tire_profile, segments=wheel_segments, axis="X", mat_index=0)
        # Concave alloy barrel & center hub
        rim_profile = [
            (rim_r_outer * 0.94, -hw * 0.78),
            (rim_r_outer * 0.94, hw * 0.78),
            (rim_r_outer * 0.82, hw * 0.78),
            (rim_r_outer * 0.82, -hw * 0.78),
        ]
        bm_add_revolved_profile(bm_w, rim_profile, segments=wheel_segments, axis="X", mat_index=1)
        bm_add_cylinder(bm_w, (0.0, 0.0, 0.0), rim_r_outer * 0.26, rim_r_outer * 0.24, width * 0.55, segments=24, mat_index=1, rot_euler=(0.0, math.pi * 0.5, 0.0))
        # 5-twin-spoke concave alloy star
        outer_sign = -1.0 if loc[0] < 0 else 1.0
        for s in range(5):
            ang = (2.0 * math.pi * s) / 5.0
            for delta in (-0.11, 0.11):
                a = ang + delta
                cy = math.cos(a) * (rim_r_outer * 0.50)
                cz = math.sin(a) * (rim_r_outer * 0.50)
                bm_add_box(bm_w, (outer_sign * hw * 0.69, cy, cz), (0.036, rim_r_outer * 0.86, 0.022), mat_index=1, rot_euler=(a, 0.0, 0.0))
        # Vented annulus turns with the hub. The caliper remains on the upright.
        rotor = rim_r_outer * 0.755
        bm_add_revolved_profile(bm_w, [(rotor,-0.012),(rotor,0.012),(0.049,0.012),(0.049,-0.012)],
                                wheel_segments,"X",(outer_sign * hw * 0.26,0,0),3)
        brake = bmesh.new()
        bm_add_box(brake, (outer_sign * hw * 0.26, -rotor*0.84, 0.031), (0.061, 0.069, 0.139), 0, (0.21,0,0))
        caliper = create_mesh_object("Caliper_"+w_name[-2:],brake,mat_caliper,location=loc,smooth=False)
        caliper.modifiers.new("Fillet","BEVEL").width=0.009
        w_obj = create_mesh_object(w_name, bm_w, material=[mat_rubber, mat_alloy, mat_caliper, mat_carbon], location=loc)
        add_uv_projection(w_obj)
        # Unwrap the tyre around the axle. Put the texture seam on the contact
        # patch, so simplification retains the extremum across the tread.
        mesh = w_obj.data
        uv = mesh.uv_layers.active.data
        for poly in mesh.polygons:
            if poly.material_index != 0:
                continue
            for li in poly.loop_indices:
                v = mesh.vertices[mesh.loops[li].vertex_index].co
                angle = math.atan2(v.y,-v.z)
                if abs(angle) < 1e-6:
                    angle = 0.0 if poly.center.y > 0 else 2*math.pi
                elif angle < 0:
                    angle += 2*math.pi
                uv[li].uv = (v.x / width + 0.5, angle * 3 / math.pi)

    _ = rng.random()
    return {"export_apply": True}

def build_architectural_facade_block(params, seed):
    rng = random.Random(seed)
    stories = max(2, min(12, int(params.get("stories", 4))))
    bays = max(2, min(8, int(params.get("bays", 4))))
    width = float(params.get("width", 12.0))
    depth = float(params.get("depth", 6.0))
    story_h = float(params.get("storyHeight", 3.2))
    ground_h = float(params.get("groundHeight", 4.0))

    mat_stone = make_pbr_material("Facade_Stone", (0.68, 0.65, 0.60), metallic=0.0, roughness=0.78)
    mat_mullion = make_pbr_material("Facade_Mullion", (0.12, 0.13, 0.15), metallic=0.72, roughness=0.35)
    mat_glass = make_pbr_material("Facade_Glass", (0.14, 0.24, 0.34), metallic=0.1, roughness=0.08, coat=0.8)
    mat_warm = make_pbr_material("Storefront_Glow", (0.95, 0.76, 0.48), metallic=0.0, roughness=0.3, emission=(1.0, 0.78, 0.45), emission_strength=2.2)
    mat_steel = make_pbr_material("Rooftop_Steel", (0.52, 0.55, 0.58), metallic=0.82, roughness=0.36)

    bay_w = width / bays
    # 1. Recessed storefront base
    bm_store = bmesh.new()
    bm_add_box(bm_store, (0.0, 0.45, ground_h * 0.5), (width, depth - 0.9, ground_h), mat_index=0)
    for b in range(bays + 1):
        px = -width * 0.5 + b * bay_w
        bm_add_box(bm_store, (px, -depth * 0.5 + 0.35, ground_h * 0.5), (0.42, 0.72, ground_h), mat_index=0)
    for b in range(bays):
        cx = -width * 0.5 + (b + 0.5) * bay_w
        bm_add_box(bm_store, (cx, -depth * 0.5 + 0.68, ground_h * 0.46), (bay_w - 0.52, 0.08, ground_h * 0.76), mat_index=2)
        bm_add_box(bm_store, (cx, -depth * 0.5 + 0.76, ground_h * 0.46), (bay_w - 0.62, 0.04, ground_h * 0.68), mat_index=3)
        bm_add_box(bm_store, (cx, -depth * 0.5 + 0.62, 0.24), (bay_w - 0.44, 0.20, 0.48), mat_index=1)
    add_uv_projection(create_mesh_object("Storefront_Base", bm_store, material=[mat_stone, mat_mullion, mat_glass, mat_warm]))

    # 2. Entry awning
    bm_awn = bmesh.new()
    bm_add_box(bm_awn, (0.0, -depth * 0.5 - 0.58, ground_h - 0.22), (width * 0.96, 1.35, 0.14), mat_index=0, rot_euler=(0.08, 0.0, 0.0))
    for b in range(bays + 1):
        px = -width * 0.5 + b * bay_w
        bm_add_box(bm_awn, (px * 0.92, -depth * 0.5 - 0.45, ground_h + 0.18), (0.06, 0.95, 0.06), mat_index=1, rot_euler=(0.48, 0.0, 0.0))
    add_uv_projection(create_mesh_object("Entry_Awning", bm_awn, material=[mat_mullion, mat_steel]))

    # 3. Upper facade body with recessed windows
    upper_h = (stories - 1) * story_h
    bm_fac = bmesh.new()
    bm_add_box(bm_fac, (0.0, 0.18, ground_h + upper_h * 0.5), (width, depth - 0.36, upper_h), mat_index=0)
    for st in range(stories - 1):
        z_floor = ground_h + st * story_h
        bm_add_box(bm_fac, (0.0, -depth * 0.5 + 0.10, z_floor + 0.22), (width + 0.16, 0.26, 0.44), mat_index=0)
        for b in range(bays + 1):
            px = -width * 0.5 + b * bay_w
            bm_add_box(bm_fac, (px, -depth * 0.5 + 0.16, z_floor + story_h * 0.5), (0.44, 0.36, story_h), mat_index=0)
        for b in range(bays):
            cx = -width * 0.5 + (b + 0.5) * bay_w
            bm_add_box(bm_fac, (cx, -depth * 0.5 + 0.30, z_floor + story_h * 0.54), (bay_w - 0.56, 0.06, story_h * 0.62), mat_index=2)
            bm_add_box(bm_fac, (cx, -depth * 0.5 + 0.24, z_floor + story_h * 0.54), (0.08, 0.12, story_h * 0.64), mat_index=1)
    add_uv_projection(create_mesh_object("Facade_Body", bm_fac, material=[mat_stone, mat_mullion, mat_glass]))

    # 4. Projecting balconies
    bm_bal = bmesh.new()
    for st in range(stories - 1):
        z_floor = ground_h + st * story_h
        for b in range(bays):
            if (b + st) % 2 == 0:
                cx = -width * 0.5 + (b + 0.5) * bay_w
                bm_add_box(bm_bal, (cx, -depth * 0.5 - 0.48, z_floor + 0.10), (bay_w * 0.78, 0.96, 0.16), mat_index=0)
                bm_add_box(bm_bal, (cx, -depth * 0.5 - 0.92, z_floor + 0.62), (bay_w * 0.78, 0.06, 0.94), mat_index=1)
                bm_add_box(bm_bal, (cx - bay_w * 0.37, -depth * 0.5 - 0.48, z_floor + 0.62), (0.06, 0.92, 0.94), mat_index=1)
                bm_add_box(bm_bal, (cx + bay_w * 0.37, -depth * 0.5 - 0.48, z_floor + 0.62), (0.06, 0.92, 0.94), mat_index=1)
    add_uv_projection(create_mesh_object("Balcony_Tier", bm_bal, material=[mat_stone, mat_mullion]))

    # 5. Parapet crown
    roof_z = ground_h + upper_h
    bm_par = bmesh.new()
    bm_add_box(bm_par, (0.0, -depth * 0.5 + 0.12, roof_z + 0.48), (width + 0.30, 0.44, 0.96), mat_index=0)
    bm_add_box(bm_par, (0.0, -depth * 0.5 - 0.06, roof_z + 0.96), (width + 0.46, 0.58, 0.18), mat_index=1)
    bm_add_box(bm_par, (0.0, depth * 0.5 - 0.16, roof_z + 0.42), (width, 0.32, 0.84), mat_index=0)
    bm_add_box(bm_par, (-width * 0.5 + 0.16, 0.0, roof_z + 0.42), (0.32, depth, 0.84), mat_index=0)
    bm_add_box(bm_par, (width * 0.5 - 0.16, 0.0, roof_z + 0.42), (0.32, depth, 0.84), mat_index=0)
    add_uv_projection(create_mesh_object("Parapet_Crown", bm_par, material=[mat_stone, mat_mullion]))

    # 6. Rooftop HVAC & mechanical equipment
    bm_roof = bmesh.new()
    bm_add_box(bm_roof, (-width * 0.22, 0.3, roof_z + 0.95), (2.4, 2.0, 1.9), mat_index=0)
    bm_add_box(bm_roof, (width * 0.18, 0.4, roof_z + 0.55), (1.8, 1.4, 1.1), mat_index=1)
    bm_add_cylinder(bm_roof, (width * 0.18 - 0.4, 0.4, roof_z + 1.16), 0.34, 0.34, 0.16, segments=20, mat_index=0)
    bm_add_cylinder(bm_roof, (width * 0.18 + 0.4, 0.4, roof_z + 1.16), 0.34, 0.34, 0.16, segments=20, mat_index=0)
    bm_add_box(bm_roof, (0.0, 1.1, roof_z + 0.28), (width * 0.46, 0.36, 0.36), mat_index=1)
    _ = rng.random()
    add_uv_projection(create_mesh_object("Rooftop_Equipment", bm_roof, material=[mat_mullion, mat_steel]))
    return {"export_apply": True}

def build_street_prop_hero(params, seed):
    rng = random.Random(seed)
    variant = str(params.get("variant", "street-lamp")).strip().lower()
    mat_dark = make_pbr_material("Prop_DarkMetal", (0.14, 0.16, 0.19), metallic=0.82, roughness=0.34)
    mat_accent = make_pbr_material("Prop_Accent", (0.86, 0.24, 0.14), metallic=0.35, roughness=0.38)
    mat_glow = make_pbr_material("Prop_Emissive", (1.0, 0.92, 0.72), metallic=0.0, roughness=0.1, emission=(1.0, 0.88, 0.62), emission_strength=6.0)
    mat_glass = make_pbr_material("Prop_Glass", (0.18, 0.28, 0.36), metallic=0.08, roughness=0.06, alpha=0.85)

    bm_base = bmesh.new()
    bm_prim = bmesh.new()
    bm_det = bmesh.new()

    if variant == "vending-machine":
        bm_add_box(bm_base, (0.0, 0.0, 0.08), (1.16, 0.86, 0.16), mat_index=0)
        bm_add_box(bm_prim, (0.0, 0.0, 1.06), (1.10, 0.80, 1.84), mat_index=1)
        bm_add_box(bm_det, (-0.12, -0.41, 1.24), (0.68, 0.04, 1.06), mat_index=2)
        bm_add_box(bm_det, (0.36, -0.41, 1.18), (0.20, 0.05, 0.42), mat_index=0)
        bm_add_box(bm_det, (-0.12, -0.39, 0.44), (0.68, 0.08, 0.26), mat_index=0)
        for row in range(4):
            bm_add_box(bm_det, (-0.12, -0.34, 0.86 + row * 0.24), (0.62, 0.10, 0.03), mat_index=3)
    elif variant == "traffic-gantry":
        span = float(params.get("spanMeters", 8.0))
        height = float(params.get("heightMeters", 6.2))
        for side in (-1.0, 1.0):
            bm_add_box(bm_base, (side * span * 0.5, 0.0, 0.35), (0.72, 0.72, 0.70), mat_index=0)
            bm_add_cylinder(bm_prim, (side * span * 0.5, 0.0, height * 0.5), 0.20, 0.17, height, segments=18, mat_index=0)
        bm_add_box(bm_prim, (0.0, 0.0, height - 0.35), (span + 0.6, 0.42, 0.48), mat_index=0)
        bm_add_box(bm_det, (0.0, -0.26, height - 0.32), (3.4, 0.08, 1.15), mat_index=1)
        for lx in (-2.2, 0.0, 2.2):
            bm_add_box(bm_det, (lx, -0.30, height - 1.05), (0.34, 0.22, 0.82), mat_index=0)
            bm_add_cylinder(bm_det, (lx, -0.42, height - 0.84), 0.09, 0.09, 0.04, segments=16, mat_index=3, rot_euler=(math.pi * 0.5, 0.0, 0.0))
    else:
        # street-lamp hero
        bm_add_cylinder(bm_base, (0.0, 0.0, 0.16), 0.32, 0.24, 0.32, segments=20, mat_index=0)
        bm_add_cylinder(bm_base, (0.0, 0.0, 0.68), 0.22, 0.14, 0.76, segments=20, mat_index=0)
        bm_add_cylinder(bm_prim, (0.0, 0.0, 3.25), 0.12, 0.075, 4.5, segments=20, mat_index=0)
        bm_add_box(bm_prim, (0.0, 0.0, 5.45), (2.25, 0.11, 0.11), mat_index=0)
        for side in (-1.0, 1.0):
            bm_add_box(bm_det, (side * 1.02, 0.0, 5.36), (0.48, 0.28, 0.11), mat_index=1)
            bm_add_box(bm_det, (side * 1.02, 0.0, 5.29), (0.40, 0.22, 0.04), mat_index=3)
        bm_add_box(bm_det, (0.0, -0.14, 2.15), (0.28, 0.16, 0.44), mat_index=1)

    _ = rng.random()
    add_uv_projection(create_mesh_object("Prop_Base", bm_base, material=[mat_dark, mat_accent, mat_glass, mat_glow]))
    add_uv_projection(create_mesh_object("Prop_Primary", bm_prim, material=[mat_dark, mat_accent, mat_glass, mat_glow]))
    add_uv_projection(create_mesh_object("Prop_Detail", bm_det, material=[mat_dark, mat_accent, mat_glass, mat_glow]))
    return {"export_apply": True}

def build_terrain_cliff_setpiece(params, seed):
    rng = random.Random(seed)
    width = float(params.get("width", 16.0))
    depth = float(params.get("depth", 10.0))
    cliff_h = float(params.get("cliffHeight", 8.5))
    strata = max(3, min(10, int(params.get("strataCount", 5))))
    has_waterfall = bool(params.get("hasWaterfall", True))
    has_riverbank = bool(params.get("hasRiverbank", True))

    mat_rock = make_pbr_material("Cliff_Rock", (0.34, 0.31, 0.28), metallic=0.0, roughness=0.88)
    mat_moss = make_pbr_material("Cliff_Moss", (0.22, 0.36, 0.18), metallic=0.0, roughness=0.82)
    mat_water = make_pbr_material("Waterfall_Surface", (0.24, 0.62, 0.82), metallic=0.04, roughness=0.08, coat=0.8, alpha=0.86)
    mat_bank = make_pbr_material("Riverbank_Sand", (0.56, 0.48, 0.36), metallic=0.0, roughness=0.90)

    # Stratified rock cliff shelves
    bm_cliff = bmesh.new()
    gx, gy = 28, 18
    grid_verts = []
    for iy in range(gy + 1):
        row = []
        v_norm = iy / gy  # 0 = front riverbank, 1 = back cliff crest
        for ix in range(gx + 1):
            u_norm = ix / gx
            x = (u_norm - 0.5) * width
            y = (v_norm - 0.5) * depth
            raw_h = cliff_h * (v_norm ** 1.35)
            # Quantize into sedimentary rock terraces + deterministic organic noise
            terrace = math.floor(raw_h / (cliff_h / strata)) * (cliff_h / strata)
            blend = 0.62 * terrace + 0.38 * raw_h
            ripple = math.sin(u_norm * math.pi * 4.0 + seed * 0.17) * 0.42 + math.cos(v_norm * math.pi * 6.0) * 0.24
            jitter = (rng.random() - 0.5) * 0.18
            z = max(0.0, blend + ripple * v_norm + jitter * v_norm)
            row.append(bm_cliff.verts.new((x, y, z)))
        grid_verts.append(row)

    for iy in range(gy):
        for ix in range(gx):
            v00 = grid_verts[iy][ix]
            v10 = grid_verts[iy][ix + 1]
            v11 = grid_verts[iy + 1][ix + 1]
            v01 = grid_verts[iy + 1][ix]
            f = bm_cliff.faces.new((v00, v10, v11, v01))
            avg_z = (v00.co.z + v10.co.z + v11.co.z + v01.co.z) * 0.25
            f.material_index = 1 if avg_z > cliff_h * 0.68 else 0
    # Skirt underside for solid volume
    bottom_ring = []
    for ix in range(gx + 1):
        bottom_ring.append(bm_cliff.verts.new((grid_verts[0][ix].co.x, grid_verts[0][ix].co.y, 0.0)))
    for ix in range(gx):
        bm_cliff.faces.new((bottom_ring[ix], bottom_ring[ix + 1], grid_verts[0][ix + 1], grid_verts[0][ix])).material_index = 0
    add_uv_projection(create_mesh_object("Cliff_Strata", bm_cliff, material=[mat_rock, mat_moss]))

    # Talus boulders
    bm_boulders = bmesh.new()
    for _ in range(10):
        bx = (rng.random() - 0.5) * width * 0.82
        by = -depth * 0.25 + (rng.random() - 0.5) * depth * 0.35
        br = 0.45 + rng.random() * 0.85
        mat_m = Matrix.Translation((bx, by, br * 0.55)) @ Matrix.Diagonal((br * 1.25, br * 0.95, br * 0.72, 1.0))
        bmesh.ops.create_icosphere(bm_boulders, subdivisions=2, radius=1.0, matrix=mat_m)
    add_uv_projection(create_mesh_object("Cliff_Boulders", bm_boulders, material=[mat_rock]))

    if has_waterfall:
        bm_wf = bmesh.new()
        bm_add_box(bm_wf, (0.0, 0.0, cliff_h * 0.42), (width * 0.16, depth * 0.62, cliff_h * 0.82), mat_index=0, rot_euler=(0.48, 0.0, 0.0))
        add_uv_projection(create_mesh_object("Waterfall_Ribbon", bm_wf, material=[mat_water]))

    if has_riverbank:
        bm_rb = bmesh.new()
        bm_add_box(bm_rb, (0.0, -depth * 0.46, 0.14), (width, depth * 0.28, 0.28), mat_index=0)
        bm_add_box(bm_rb, (0.0, -depth * 0.62, 0.06), (width, depth * 0.24, 0.08), mat_index=1)
        add_uv_projection(create_mesh_object("Riverbank_Shelf", bm_rb, material=[mat_bank, mat_water]))

    return {"export_apply": True}

def build_hero_character_rigged(params, seed):
    rng = random.Random(seed)
    height = max(1.2, min(2.4, float(params.get("heightMeters", 1.78))))
    scale = height / 1.78

    mat_suit = make_pbr_material("Hero_Suit", (0.14, 0.24, 0.44), metallic=0.35, roughness=0.42)
    mat_armor = make_pbr_material("Hero_Armor", (0.78, 0.80, 0.85), metallic=0.88, roughness=0.22)
    mat_visor = make_pbr_material("Hero_Visor", (0.08, 0.85, 0.96), metallic=0.1, roughness=0.1, emission=(0.08, 0.85, 0.96), emission_strength=4.0)

    # Create Armature
    arm_data = bpy.data.armatures.new("Hero_Armature_Data")
    arm_obj = bpy.data.objects.new("Hero_Armature", arm_data)
    bpy.context.scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")
    eb = arm_data.edit_bones

    def add_bone(b_name, head, tail, parent=None):
        b = eb.new(b_name)
        b.head = Vector(head) * scale
        b.tail = Vector(tail) * scale
        if parent is not None:
            b.parent = parent
        return b

    hips = add_bone("Hips", (0.0, 0.0, 0.92), (0.0, 0.0, 1.06))
    spine = add_bone("Spine", (0.0, 0.0, 1.06), (0.0, 0.0, 1.28), hips)
    chest = add_bone("Chest", (0.0, 0.0, 1.28), (0.0, 0.0, 1.48), spine)
    neck = add_bone("Neck", (0.0, 0.0, 1.48), (0.0, 0.0, 1.56), chest)
    _head = add_bone("Head", (0.0, 0.0, 1.56), (0.0, 0.0, 1.78), neck)

    for suffix, sx in (("L", 1.0), ("R", -1.0)):
        sh = add_bone(f"Shoulder_{suffix}", (sx * 0.06, 0.0, 1.44), (sx * 0.19, 0.0, 1.43), chest)
        ua = add_bone(f"UpperArm_{suffix}", (sx * 0.19, 0.0, 1.43), (sx * 0.44, 0.0, 1.38), sh)
        la = add_bone(f"LowerArm_{suffix}", (sx * 0.44, 0.0, 1.38), (sx * 0.68, 0.0, 1.34), ua)
        _ha = add_bone(f"Hand_{suffix}", (sx * 0.68, 0.0, 1.34), (sx * 0.78, 0.0, 1.33), la)

        ul = add_bone(f"UpperLeg_{suffix}", (sx * 0.11, 0.0, 0.92), (sx * 0.11, 0.0, 0.50), hips)
        ll = add_bone(f"LowerLeg_{suffix}", (sx * 0.11, 0.0, 0.50), (sx * 0.11, 0.0, 0.09), ul)
        _ft = add_bone(f"Foot_{suffix}", (sx * 0.11, 0.0, 0.09), (sx * 0.11, -0.14, 0.02), ll)

    bpy.ops.object.mode_set(mode="OBJECT")

    # Build skinned Hero_Body mesh with explicit vertex groups mapped to bones
    bm = bmesh.new()
    part_defs = [
        ("Hips", (0.0, 0.0, 0.96), (0.30, 0.20, 0.18), 0),
        ("Spine", (0.0, 0.0, 1.18), (0.28, 0.18, 0.24), 0),
        ("Chest", (0.0, 0.0, 1.38), (0.36, 0.22, 0.22), 1),
        ("Head", (0.0, 0.0, 1.66), (0.20, 0.22, 0.24), 1),
        ("Head", (0.0, -0.10, 1.68), (0.16, 0.04, 0.07), 2),
        ("UpperArm_L", (0.31, 0.0, 1.41), (0.24, 0.10, 0.10), 1),
        ("LowerArm_L", (0.56, 0.0, 1.36), (0.22, 0.085, 0.085), 0),
        ("Hand_L", (0.73, 0.0, 1.33), (0.11, 0.075, 0.055), 1),
        ("UpperArm_R", (-0.31, 0.0, 1.41), (0.24, 0.10, 0.10), 1),
        ("LowerArm_R", (-0.56, 0.0, 1.36), (0.22, 0.085, 0.085), 0),
        ("Hand_R", (-0.73, 0.0, 1.33), (0.11, 0.075, 0.055), 1),
        ("UpperLeg_L", (0.11, 0.0, 0.71), (0.14, 0.14, 0.42), 0),
        ("LowerLeg_L", (0.11, 0.0, 0.29), (0.11, 0.11, 0.40), 1),
        ("Foot_L", (0.11, -0.05, 0.05), (0.10, 0.22, 0.09), 1),
        ("UpperLeg_R", (-0.11, 0.0, 0.71), (0.14, 0.14, 0.42), 0),
        ("LowerLeg_R", (-0.11, 0.0, 0.29), (0.11, 0.11, 0.40), 1),
        ("Foot_R", (-0.11, -0.05, 0.05), (0.10, 0.22, 0.09), 1),
    ]
    vert_bone_assignments = []
    for bone_name, center, size, mat_idx in part_defs:
        sc = (center[0] * scale, center[1] * scale, center[2] * scale)
        ss = (size[0] * scale, size[1] * scale, size[2] * scale)
        created = bm_add_box(bm, sc, ss, mat_index=mat_idx)
        for v in created:
            vert_bone_assignments.append((v, bone_name))

    bm.verts.ensure_lookup_table()
    idx_map = {v: i for i, v in enumerate(bm.verts)}
    bone_to_indices = {}
    for v, bone_name in vert_bone_assignments:
        bone_to_indices.setdefault(bone_name, []).append(idx_map[v])

    body_obj = create_mesh_object("Hero_Body", bm, material=[mat_suit, mat_armor, mat_visor])
    add_uv_projection(body_obj)
    body_obj.parent = arm_obj
    arm_mod = body_obj.modifiers.new("HeroArmature", "ARMATURE")
    arm_mod.object = arm_obj
    for bone_name, v_indices in bone_to_indices.items():
        vg = body_obj.vertex_groups.new(name=bone_name)
        vg.add(v_indices, 1.0, "REPLACE")

    # Author a named Idle animation clip
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="POSE")
    action = bpy.data.actions.new(name="Idle")
    arm_obj.animation_data_create()
    arm_obj.animation_data.action = action
    bpy.context.scene.frame_start = 1
    bpy.context.scene.frame_end = 24
    chest_pb = arm_obj.pose.bones.get("Chest")
    head_pb = arm_obj.pose.bones.get("Head")
    if chest_pb:
        chest_pb.rotation_mode = "XYZ"
        for frame, angle in ((1, 0.0), (12, 0.04), (24, 0.0)):
            chest_pb.rotation_euler = (angle, 0.0, 0.0)
            chest_pb.keyframe_insert(data_path="rotation_euler", frame=frame)
    if head_pb:
        head_pb.rotation_mode = "XYZ"
        for frame, angle in ((1, 0.0), (12, -0.05), (24, 0.0)):
            head_pb.rotation_euler = (0.0, 0.0, angle)
            head_pb.keyframe_insert(data_path="rotation_euler", frame=frame)
    bpy.ops.object.mode_set(mode="OBJECT")
    _ = rng.random()
    return {"export_apply": False}

RECIPES = {
    "hero-sports-car-lod0": build_hero_sports_car_lod0,
    "architectural-facade-block": build_architectural_facade_block,
    "street-prop-hero": build_street_prop_hero,
    "terrain-cliff-setpiece": build_terrain_cliff_setpiece,
    "hero-character-rigged": build_hero_character_rigged,
}

def main():
    job_spec_path = os.environ["PM_BLENDER_JOB_SPEC"]
    with open(job_spec_path, "r", encoding="utf-8") as fp:
        spec = json.load(fp)

    out_dir = os.environ["PM_BLENDER_OUTPUT_DIR"]
    blend_out = os.path.join(out_dir, spec["blendFileName"])
    glb_out = os.path.join(out_dir, spec["rawGlbFileName"])
    mode = spec["mode"]

    bpy.ops.wm.read_factory_settings(use_empty=True)

    export_apply = True
    if mode == "parametric-library":
        recipe_id = spec["recipeId"]
        builder = RECIPES.get(recipe_id)
        if builder is None:
            raise ValueError(f"Unsupported Blender library recipe: {recipe_id}")
        meta = builder(spec.get("recipeParams") or {}, int(spec.get("seed", 0)))
        if isinstance(meta, dict) and "export_apply" in meta:
            export_apply = bool(meta["export_apply"])
    elif mode == "sandboxed-script":
        script_path = spec["scriptFilePath"]
        expected_sha = spec.get("scriptSourceSha256")
        with open(script_path, "r", encoding="utf-8", newline="") as fp:
            source_text = fp.read()
        is_preview_scope = bool(spec.get("previewScope"))
        tree = pm_verify_sandboxed_script_ast(source_text, expected_sha, workshop_scope=is_preview_scope)
        safe_globals = {
            "__name__": "__main__",
            "bpy": bpy,
            "bmesh": bmesh,
            "math": math,
            "random": random,
            "json": json,
            "Vector": Vector,
            "Matrix": Matrix,
            "Euler": Euler,
            "PM_OUTPUT_DIR": out_dir,
            "PM_SEED": int(spec.get("seed", 0)),
            "PM_INPUTS": spec.get("inputs") or {},
            "PM_PARAMS": spec.get("recipeParams") or {},
        }
        if is_preview_scope:
            safe_globals.pop("PM_OUTPUT_DIR")
            safe_globals.pop("PM_INPUTS")
            import builtins as _pm_builtins
            def _pm_safe_import(name, globals=None, locals=None, fromlist=(), level=0):
                _pm_check_runtime_import(name, fromlist, level, workshop_scope=True)
                return _pm_builtins.__import__(name, globals, locals, fromlist, level)
            _pm_safe_builtins = {name: getattr(_pm_builtins, name) for name in (
                "abs", "all", "any", "bin", "bool", "bytearray", "bytes", "callable", "chr", "classmethod",
                "complex", "dict", "divmod", "enumerate", "filter", "float", "format", "frozenset",
                "hash", "hex", "id", "int", "isinstance", "issubclass", "iter", "len", "list", "map",
                "max", "min", "next", "object", "oct", "ord", "pow", "property", "range", "repr",
                "reversed", "round", "set", "slice", "sorted", "staticmethod", "str", "sum", "super",
                "tuple", "zip",
                "Exception", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
                "RuntimeError", "ZeroDivisionError", "StopIteration", "NotImplementedError",
                "AssertionError", "ArithmeticError", "FloatingPointError", "OverflowError", "LookupError",
                "ImportError", "ModuleNotFoundError",
                "hasattr", "UnboundLocalError", "NameError", "RecursionError", "StopAsyncIteration",
            )}
            _pm_safe_builtins["__build_class__"] = _pm_builtins.__build_class__
            _pm_safe_builtins["__import__"] = _pm_safe_import
            safe_globals["__builtins__"] = _pm_safe_builtins
            from collections.abc import Mapping
            params = safe_globals["PM_PARAMS"]
            reads = set()
            # Mapping.items(), values(), get(), and dict(mapping) all route
            # through __getitem__ only when a value is actually consumed.
            class WorkshopParams(Mapping):
                def __getitem__(self, key):
                    value = params[key]
                    reads.add(key)
                    return value
                def __contains__(self, key):
                    return key in params
                def __iter__(self):
                    return iter(params)
                def __len__(self):
                    return len(params)
                def copy(self):
                    return dict(self)
            safe_globals["PM_PARAMS"] = WorkshopParams()
        code_obj = _pm_compile_guarded(tree, safe_globals, is_preview_scope)
        exec(code_obj, safe_globals, safe_globals)
        sync_simple_materials()
        if is_preview_scope:
            if not any(isinstance(n, (_pm_ast.FunctionDef, _pm_ast.AsyncFunctionDef)) for n in _pm_ast.walk(tree)):
                raise RuntimeError("PM_MISSING_EDITABLE_PARTS:function")
            missing = sorted(set(params) - reads)
            if missing:
                raise RuntimeError("PM_MISSING_EDITABLE_PARTS:params:" + ",".join(missing))
        if not os.path.isfile(glb_out):
            export_apply = True
    else:
        raise ValueError(f"Unsupported Blender job mode: {mode}")

    # Only the procedural PBR pass adds textures requiring a generated UV0.
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH" and spec["materialStyle"] == "pbr":
            uv = obj.data.uv_layers.active
            if not uv or not any(loop.uv.length_squared > 0.0 for loop in uv.data):
                add_uv_projection(obj)
    if not spec.get("previewScope") and not os.path.isfile(blend_out):
        bpy.ops.wm.save_as_mainfile(filepath=blend_out)
    if not os.path.isfile(glb_out):
        res = bpy.ops.export_scene.gltf(
            filepath=glb_out,
            export_format="GLB",
            export_apply=export_apply,
            export_materials="EXPORT",
            **({"export_vertex_color": "ACTIVE"} if spec["materialStyle"] == "vertex-color" else {}),
            export_animations=True,
            export_skins=True,
        )
        if "FINISHED" not in res:
            raise RuntimeError(f"Blender glTF export did not finish: {res}")

    print("PM_BLENDER_JOB_OK:" + json.dumps({
        "blendFile": os.path.basename(blend_out),
        "rawGlbFile": os.path.basename(glb_out),
        "objectCount": len(bpy.data.objects),
        "animationCount": len(bpy.data.actions),
    }))

main()
`;

export interface LocalBlenderExecutorOptions {
  configuredBlenderPath?: string;
  maxConcurrency?: number;
  defaultWallClockSec?: number;
  /** Session TTL for cached Blender/sandbox capability probes (defaults to 30 minutes). */
  capabilityCacheTtlMs?: number;
  /** Optional shared SQLite WAL journal for cache & crash recovery. */
  journal?: MediaJobJournal;
  /** Optional explicit SQLite journal path (if `journal` is not provided). */
  journalPath?: string;
  /** Override sandbox verification (primarily for deterministic unit tests). */
  sandboxModeOverride?: BlenderSandboxMode;
  /** Optional wall-clock override in ms (primarily for fast timeout verification tests). */
  wallClockLimitMsOverride?: number;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
  /** Optional custom macOS sandbox-exec binary path. */
  seatbeltBinary?: string;
  /** Optional dynamic resolver for macOS sandbox-exec binary path (useful for fail-closed tests). */
  resolveSeatbeltBinary?: () => string | undefined;
}

type ParamRule = {
  type: "number" | "integer" | "boolean" | "rgb" | "enum";
  default: unknown;
  min?: number;
  max?: number;
  values?: string[];
  whenVariant?: string;
};
const size = (value: number): ParamRule => ({ type: "number", default: value, min: 0.001, max: 10000 });
const recipeRules: Record<BlenderLibraryRecipeId, Record<string, ParamRule>> = {
  "hero-sports-car-lod0": {
    subsurfLevels: { type: "integer", default: 2, min: 0, max: 3 },
    wheelSegments: { type: "integer", default: 40, min: 24, max: 64 },
    paintColor: { type: "rgb", default: [0.06, 0.34, 0.78] },
  },
  "hero-character-rigged": { heightMeters: { type: "number", default: 1.78, min: 1.2, max: 2.4 } },
  "architectural-facade-block": {
    stories: { type: "integer", default: 4, min: 2, max: 12 },
    bays: { type: "integer", default: 4, min: 2, max: 8 },
    width: size(12), depth: size(6), storyHeight: size(3.2), groundHeight: size(4),
  },
  "street-prop-hero": {
    variant: { type: "enum", default: "street-lamp", values: ["street-lamp", "vending-machine", "traffic-gantry"] },
    spanMeters: { ...size(8), whenVariant: "traffic-gantry" },
    heightMeters: { ...size(6.2), whenVariant: "traffic-gantry" },
  },
  "terrain-cliff-setpiece": {
    width: size(16), depth: size(10), cliffHeight: size(8.5),
    strataCount: { type: "integer", default: 5, min: 3, max: 10 },
    hasWaterfall: { type: "boolean", default: true }, hasRiverbank: { type: "boolean", default: true },
  },
};

type BlenderOrderWithOverrides = BlenderAssetJobOrder & { params?: Readonly<Record<string, unknown>> };

function mergedRecipeParams(order: BlenderOrderWithOverrides, overrides?: BlenderSourceOptions["params"]) {
  for (const bag of [order.recipeParams, order.params, overrides]) {
    if (bag !== undefined && (!bag || typeof bag !== "object" || Array.isArray(bag))) {
      throw new Error("Expected a Blender parameter object");
    }
  }
  return { ...order.recipeParams, ...order.params, ...overrides };
}

export function resolveBlenderParams(order: BlenderOrderWithOverrides) {
  const supplied = mergedRecipeParams(order);
  if (Buffer.byteLength(canonicalJson(supplied)) > 64 * 1024) throw new Error("Parameter byte limit exceeded");
  const supportedParams = order.mode === "parametric-library" ? structuredClone(recipeRules[order.recipeId!]) : {};
  const adoptedParams: Record<string, unknown> = {};
  const ignoredParams: string[] = [];
  if (order.mode === "sandboxed-script") return { adoptedParams: structuredClone(supplied), ignoredParams, supportedParams };
  for (const [key, value] of Object.entries(supplied)) {
    const rule = Object.hasOwn(supportedParams, key) ? supportedParams[key] : undefined;
    if (!rule || (rule.whenVariant && supplied.variant !== rule.whenVariant)) {
      ignoredParams.push(key);
      continue;
    }
    const valid = rule.type === "boolean" ? typeof value === "boolean"
      : rule.type === "enum" ? typeof value === "string" && rule.values!.includes(value)
      : rule.type === "rgb" ? Array.isArray(value) && value.length === 3 &&
        value.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)
      : typeof value === "number" && Number.isFinite(value) && value >= rule.min! && value <= rule.max! &&
        (rule.type !== "integer" || Number.isInteger(value));
    if (!valid) throw new Error("Invalid recipeParams." + key + " expected " + JSON.stringify(rule));
    adoptedParams[key] = key === "wheelSegments" ? Math.ceil(Number(value) / 4) * 4 : value;
  }
  return { adoptedParams, ignoredParams: ignoredParams.sort(), supportedParams };
}

export interface BlenderSourceOptions {
  readonly scriptPath?: string;
  readonly scriptSource?: string;
  /** Maps logical PM_INPUTS names to workspace-relative data files. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Partial overrides for a rerun. */
  readonly params?: Readonly<Record<string, unknown>>;
}

export async function prepareBlenderSource(raw: BlenderOrderWithOverrides, options: BlenderSourceOptions & {
  workspaceDir: string; signal?: AbortSignal; inputData?: ReadonlyMap<string, Uint8Array>;
}) {
  const { scriptPath, inputs, signal, workspaceDir } = options;
  const { params, ...order } = structuredClone(raw);
  if (params !== undefined || options.params !== undefined) {
    order.recipeParams = mergedRecipeParams(raw, options.params);
  }
  let scriptSource = options.scriptSource;
  if (scriptPath !== undefined && scriptSource !== undefined) throw new Error("Specify only one script source");
  if (order.mode !== "sandboxed-script" && (scriptPath !== undefined || inputs || scriptSource !== undefined)) {
    throw new Error("Source files require sandboxed-script mode");
  }
  const read = async (rel: string, limit: number) => {
    const safe = assertSafeRelativePosixPath(rel);
    const file = await resolveWorkspacePath(workspaceDir, safe);
    const bytes = await readRegularFileBounded(file, limit, signal);
    if (await resolveWorkspacePath(workspaceDir, safe) !== file) throw new Error("Source path changed");
    return bytes;
  };
  if (scriptPath !== undefined) {
    if (!/\.py$/i.test(scriptPath)) throw new Error("Expected a relative .py source");
    const bytes = await read(scriptPath, 1024 * 1024);
    scriptSource = bytes.toString("utf8");
    if (!Buffer.from(scriptSource).equals(bytes)) throw new Error("Invalid UTF-8 script");
    const hash = sha256Hex(bytes);
    if (order.scriptSourceSha256 !== undefined && order.scriptSourceSha256 !== hash) {
      throw new Error(scriptPath + ": SCRIPT_SHA256_MISMATCH");
    }
    order.scriptSourceSha256 = hash;
  }
  const data = new Map<string, Buffer>();
  if (inputs && options.inputData) throw new Error("Duplicate input manifest");
  if (!inputs && !options.inputData && Object.keys(order.inputAssetHashes ?? {}).length) {
    throw new Error("Missing Blender input manifest");
  }
  if (inputs || options.inputData) {
    if (order.mode !== "sandboxed-script") throw new Error("Input data requires a script");
    const names = (inputs ? Object.keys(inputs) : [...options.inputData!.keys()]).sort();
    if (names.length > 32 || Object.keys(order.inputAssetHashes ?? {}).some(key => !names.includes(key))) {
      throw new Error("Invalid Blender input manifest");
    }
    let remaining = 32 * 1024 * 1024;
    for (const name of names) {
      if (!/^[A-Za-z][\w.-]{0,79}$/.test(name) || Object.hasOwn(Object.prototype, name)) throw new Error("Invalid input name");
      const bytes = inputs ? await read(inputs[name]!, remaining) : Buffer.from(options.inputData!.get(name)!);
      if (bytes.length > remaining) throw new Error("Input byte limit exceeded");
      remaining -= bytes.length;
      const hash = sha256Hex(bytes);
      const expected = order.inputAssetHashes?.[name];
      if (expected !== undefined && hash !== expected) throw new Error("Input digest mismatch for " + name);
      (order.inputAssetHashes ??= {})[name] = hash;
      data.set(name, bytes);
    }
  }
  const parsed = BlenderAssetJobOrderSchema.parse(order);
  return { order: parsed, scriptSource, data, ...resolveBlenderParams(parsed) };
}

export type LocalBlenderReceipt = BlenderAssetJobReceipt & ReturnType<typeof resolveBlenderParams> & {
  readonly scriptSourceSha256?: string;
  readonly inputAssetHashes?: Record<string, string>;
  readonly materializationKey: string;
};

export interface LocalBlenderAssetExecutor extends BlenderAssetExecutor {
  runAssetJob(order: BlenderAssetJobOrder, ctx: RunBlenderAssetJobContext): Promise<LocalBlenderReceipt>;
  warmSandboxVerification(opts?: { signal?: AbortSignal; forceRefresh?: boolean }): Promise<BlenderCapabilityReport>;
  /** Clears cached capability probe so next call re-probes host Blender/sandbox. */
  resetCapabilityCache(): void;
  drainProbes(): Promise<void>;
  close(): void;
}

const PYTHON_EXCEPTION_LINE_RE =
  /^\s*(SyntaxError|IndentationError|TypeError|NameError|AttributeError|KeyError|IndexError|ZeroDivisionError|ValueError|ImportError|ModuleNotFoundError|RuntimeError|PermissionError|MemoryError)\s*(?::|$)/gm;
const PYTHON_EXCEPTION_WORD_RE =
  /\b(SyntaxError|IndentationError|TypeError|NameError|AttributeError|KeyError|IndexError|ZeroDivisionError|ValueError|ImportError|ModuleNotFoundError|RuntimeError|PermissionError|MemoryError)\b/g;

function extractWhitelistedPythonException(text: string): Local3dPythonExceptionType | undefined {
  const lineMatch = [...text.matchAll(PYTHON_EXCEPTION_LINE_RE)].at(-1)?.[1];
  if (lineMatch) return lineMatch as Local3dPythonExceptionType;
  const wordMatch = [...text.matchAll(PYTHON_EXCEPTION_WORD_RE)].at(-1)?.[1];
  return wordMatch as Local3dPythonExceptionType | undefined;
}

export function classifyBlenderExitFailure(
  combinedOut: string,
  exitCode: number | null,
): {
  readonly status: "sandbox_rejected" | "failed";
  readonly errorCode: "SANDBOX_VIOLATION" | "BLENDER_EXIT_NONZERO" | "MISSING_EDITABLE_PARTS";
  readonly lineNumber?: number;
  readonly failureDetail: BlenderFailureDetail;
} {
  const rawLine = [...combinedOut.matchAll(/<sandboxed-script>(?:", line |:)(\d+)/g)].at(-1)?.[1];
  const parsedLine = rawLine ? Number(rawLine) : undefined;
  const lineNumber =
    parsedLine !== undefined && Number.isInteger(parsedLine) && parsedLine >= 1 && parsedLine <= 1_000_000
      ? parsedLine
      : undefined;
  const exceptionType = extractWhitelistedPythonException(combinedOut);
  const isPermissionBlock =
    /PermissionError|Operation not permitted|AST_FORBIDDEN_|AST_UNLISTED_WORKSHOP_IMPORT:|SCRIPT_SHA256_MISMATCH/i.test(combinedOut);

  let ruleId: Local3dFailureRuleId | undefined;
  let blockedModule: string | undefined;
  const forbiddenImportMatch = /AST_FORBIDDEN_IMPORT:([a-zA-Z0-9_.]+)/.exec(combinedOut);
  const unlistedImportMatch = /AST_UNLISTED_WORKSHOP_IMPORT:([a-zA-Z0-9_.]+)/.exec(combinedOut);
  if (/AST_FORBIDDEN_ATTR_CALL:link\b/.test(combinedOut)) {
    ruleId = "ast_forbidden_attr_link";
  } else if (/AST_FORBIDDEN_ATTR_CALL:\w+/.test(combinedOut)) {
    ruleId = "ast_forbidden_attr";
  } else if (forbiddenImportMatch) {
    ruleId = "ast_forbidden_import";
    blockedModule = sanitizeBlockedModuleName(forbiddenImportMatch[1]);
  } else if (/AST_FORBIDDEN_CALL:\w+/.test(combinedOut)) {
    ruleId = "ast_forbidden_call";
  } else if (/AST_FORBIDDEN_DUNDER:\w+/.test(combinedOut)) {
    ruleId = "ast_forbidden_dunder";
  } else if (/AST_FORBIDDEN_ABS_PATH:/.test(combinedOut)) {
    ruleId = "ast_forbidden_abs_path";
  } else if (/AST_FORBIDDEN_WORKSHOP_NAME:(?:PM_OUTPUT_DIR|PM_INPUTS)\b/.test(combinedOut)) {
    ruleId = "workshop_forbidden_host_var";
  } else if (/AST_FORBIDDEN_WORKSHOP_NAME:\w+/.test(combinedOut)) {
    ruleId = "workshop_forbidden_builtin";
  } else if (/AST_FORBIDDEN_WORKSHOP_ATTR:filepath(?:_raw)?\b/.test(combinedOut)) {
    ruleId = "workshop_forbidden_filepath";
  } else if (/AST_FORBIDDEN_WORKSHOP_ATTR:wm\b/.test(combinedOut)) {
    ruleId = "workshop_forbidden_ops";
  } else if (/AST_FORBIDDEN_WORKSHOP_ATTR:\w+/.test(combinedOut)) {
    ruleId = "workshop_forbidden_attr";
  } else if (/AST_FORBIDDEN_WORKSHOP_OPERATION\b/.test(combinedOut)) {
    ruleId = "ast_forbidden_workshop_operation";
  } else if (/SCRIPT_SHA256_MISMATCH\b/.test(combinedOut)) {
    ruleId = "script_sha256_mismatch";
  } else if (unlistedImportMatch) {
    ruleId = "workshop_forbidden_import";
    blockedModule = sanitizeBlockedModuleName(unlistedImportMatch[1]);
  } else if (isPermissionBlock) {
    ruleId = "sandbox_os_permission_denied";
  } else if (/\buse_auto_smooth\b/.test(combinedOut) && /AttributeError|has no attribute/i.test(combinedOut)) {
    ruleId = "deprecated_use_auto_smooth";
  } else if (/\bcalc_normals_split\b/.test(combinedOut) && /AttributeError|has no attribute/i.test(combinedOut)) {
    ruleId = "deprecated_calc_normals_split";
  } else if (/Operator\s+[^\n]+poll\(\)\s*failed|context is incorrect/i.test(combinedOut)) {
    ruleId = "operator_context_error";
  } else if (/Blender glTF export did not finish/i.test(combinedOut)) {
    ruleId = "gltf_export_failed";
  }
  if (!blockedModule && (exceptionType === "ModuleNotFoundError" || exceptionType === "ImportError")) {
    const missingMatch = /No module named ['"]([a-zA-Z0-9_.]+)['"]/.exec(combinedOut);
    if (missingMatch?.[1]) {
      blockedModule = sanitizeBlockedModuleName(missingMatch[1]);
    }
  }

  const status: "sandbox_rejected" | "failed" = isPermissionBlock ? "sandbox_rejected" : "failed";
  const errorCode = isPermissionBlock ? "SANDBOX_VIOLATION"
    : /RuntimeError: PM_MISSING_EDITABLE_PARTS:(?:function|params:)/.test(combinedOut)
      ? "MISSING_EDITABLE_PARTS" : "BLENDER_EXIT_NONZERO";
  const safeExitCode =
    typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= -1024 && exitCode <= 1024
      ? exitCode
      : undefined;

  const failureDetail = BlenderFailureDetailSchema.parse({
    stage: "blender_exec",
    reasonCode: errorCode,
    ...(ruleId ? { ruleId } : {}),
    ...(blockedModule ? { blockedModule } : {}),
    ...(exceptionType ? { exceptionType } : {}),
    ...(lineNumber !== undefined ? { lineNumber } : {}),
    ...(safeExitCode !== undefined ? { exitCode: safeExitCode } : {}),
  });

  return {
    status,
    errorCode,
    ...(lineNumber !== undefined ? { lineNumber } : {}),
    failureDetail,
  };
}

function classifyOutputScanFailure(violations: readonly string[]): {
  readonly errorCode: "OUTPUT_SCAN_REJECTED" | "MAX_OUTPUT_BYTES_EXCEEDED";
  readonly failureDetail: BlenderFailureDetail;
} {
  let errorCode: "OUTPUT_SCAN_REJECTED" | "MAX_OUTPUT_BYTES_EXCEEDED" = "OUTPUT_SCAN_REJECTED";
  let ruleId: Local3dFailureRuleId | undefined;
  if (violations.some((v) => v.startsWith("SYMLINK_ESCAPE:") || v === "OUTPUT_DIR_SYMLINK_OR_INVALID")) {
    ruleId = "output_symlink_escape";
  } else if (violations.some((v) => v.startsWith("PATH_ESCAPE:"))) {
    ruleId = "output_path_escape";
  } else if (violations.some((v) => v.startsWith("EXTERNAL_GLTF_URI:"))) {
    ruleId = "output_external_gltf_uri";
  } else if (violations.some((v) => v.startsWith("NON_REGULAR_FILE:"))) {
    ruleId = "output_non_regular_file";
  } else if (violations.every((v) => v.startsWith("MAX_OUTPUT_BYTES_EXCEEDED:"))) {
    errorCode = "MAX_OUTPUT_BYTES_EXCEEDED";
    ruleId = "output_bytes_exceeded";
  } else if (violations.some((v) => v.startsWith("MAX_OUTPUT_FILES_EXCEEDED:"))) {
    ruleId = "output_files_exceeded";
  } else if (violations.some((v) => v.startsWith("INVALID_GLB:") || v.startsWith("INVALID_GLTF:"))) {
    ruleId = "output_invalid_glb";
  }
  return {
    errorCode,
    failureDetail: BlenderFailureDetailSchema.parse({
      stage: "output_scan",
      reasonCode: errorCode,
      ...(ruleId ? { ruleId } : {}),
    }),
  };
}

function classifyRunnerCatchFailure(
  err: unknown,
  currentStage: Local3dFailureStage,
): {
  readonly errorCode: Local3dFailureReasonCode;
  readonly failureDetail: BlenderFailureDetail;
} {
  const msg = err instanceof Error ? err.message : String(err);
  if (/Missing Blender UVs/i.test(msg)) {
    return {
      errorCode: "MISSING_UV",
      failureDetail: BlenderFailureDetailSchema.parse({
        stage: "pbr_bake",
        reasonCode: "MISSING_UV",
        ruleId: "missing_uv",
      }),
    };
  }
  if (/Multi-LOD\s+LOD\d+\s+lost required preserved nodes/i.test(msg)) {
    return {
      errorCode: "MISSING_PRESERVED_NODE",
      failureDetail: BlenderFailureDetailSchema.parse({
        stage: "lod_optimize",
        reasonCode: "MISSING_PRESERVED_NODE",
        ruleId: "missing_preserved_node",
      }),
    };
  }
  if (/non-finite or missing bounds/i.test(msg)) {
    return {
      errorCode: "BLENDER_RUNNER_ERROR",
      failureDetail: BlenderFailureDetailSchema.parse({
        stage: "lod_optimize",
        reasonCode: "BLENDER_RUNNER_ERROR",
        ruleId: "non_finite_bounds",
      }),
    };
  }
  return {
    errorCode: "BLENDER_RUNNER_ERROR",
    failureDetail: BlenderFailureDetailSchema.parse({
      stage: currentStage,
      reasonCode: "BLENDER_RUNNER_ERROR",
    }),
  };
}

function buildErrorReceipt(params: {
  jobKey: string;
  order: BlenderAssetJobOrder;
  status: Exclude<BlenderAssetJobStatus, "completed">;
  sandboxMode: BlenderSandboxMode;
  blenderVersion?: string;
  platform: string;
  wallTimeMs: number;
  errorCode: string;
  errorMessage: string;
  failureDetail?: BlenderFailureDetail;
  zeroExternalUris?: boolean;
  zeroSymlinkEscapes?: boolean;
  warnings?: string[];
}): BlenderAssetJobReceipt {
  return BlenderAssetJobReceiptSchema.parse({
    receiptVersion: 1,
    jobKey: params.jobKey,
    jobId: params.order.jobId,
    slotId: params.order.slotId,
    status: params.status,
    mode: params.order.mode,
    sandboxMode: params.sandboxMode,
    originMode: params.order.originMode,
    ...(params.blenderVersion ? { blenderVersion: params.blenderVersion } : {}),
    platform: params.platform,
    seed: params.order.seed,
    optimizerVersion: BLENDER_RUNNER_OPTIMIZER_VERSION,
    lodEntries: [],
    totalBytes: 0,
    validation: {
      zeroExternalUris: params.zeroExternalUris ?? true,
      zeroSymlinkEscapes: params.zeroSymlinkEscapes ?? true,
      boundsFinite: false,
      dracoVerified: false,
      preservedNodeNames: [],
      animationClipsVerified: false,
      licenseProvenance: `pressmake-blender:${params.order.originMode}`,
    },
    wallTimeMs: Math.max(0, Math.round(params.wallTimeMs)),
    reusedFromCache: false,
    warnings: params.warnings ?? [],
    errorCode: params.errorCode,
    errorMessage: params.errorMessage.slice(0, 1000),
    ...(params.failureDetail ? { failureDetail: params.failureDetail } : {}),
    completedAtIso: new Date().toISOString(),
  });
}

/**
 * Creates a local `BlenderAssetExecutor` with:
 * - Real Blender discovery + `io_scene_gltf2` probe + macOS Seatbelt OS sandbox verification
 * - Controlled concurrency (1..4 slots, CPU-adaptive default), process-tree kill on timeout/cancel
 * - Host-audited parametric `bpy` recipe library + AST-gated `sandboxed-script` execution
 * - Multi-LOD Draco P16/N12/UV16 optimization + `preserveNodes` & finite bounds verification
 * - Deterministic `jobKey` content-hash caching & crash recovery via `MediaJobJournal`
 */
export function createLocalBlenderExecutor(
  options: LocalBlenderExecutorOptions = {},
): LocalBlenderAssetExecutor {
  const defaultConcurrency = resolveDefaultBlenderConcurrency();
  const maxConcurrency = Math.max(
    1,
    Math.min(MAX_BLENDER_CONCURRENCY, Math.round(options.maxConcurrency ?? defaultConcurrency)),
  );
  const defaultWallClockSec = Math.max(
    30,
    Math.min(MAX_BLENDER_WALL_CLOCK_SEC, Math.round(options.defaultWallClockSec ?? DEFAULT_BLENDER_WALL_CLOCK_SEC)),
  );
  const capabilityCacheTtlMs =
    options.capabilityCacheTtlMs !== undefined && Number.isFinite(options.capabilityCacheTtlMs)
      ? Math.max(0, Math.round(options.capabilityCacheTtlMs))
      : DEFAULT_BLENDER_CAPABILITY_CACHE_TTL_MS;
  const semaphore = new AsyncSemaphore(maxConcurrency);
  const ownedJournals = new Map<string, MediaJobJournal>();
  const targetDirLocks = new Map<string, Promise<void>>();
  const inFlightJobs = new Map<string, Promise<BlenderAssetJobReceipt>>();
  let cachedCapability: BlenderCapabilityReport | null = null;
  let cachedAtMs = 0;
  let cacheKey: string | undefined;
  let binaryPath: string | undefined;
  let epoch = 0;
  let verification: Promise<BlenderCapabilityReport> | undefined;
  let inFlightProbe: Promise<BlenderCapabilityReport> | null = null;

  function resolveSeatbeltBin(): string | undefined {
    return options.resolveSeatbeltBinary?.() ?? options.seatbeltBinary;
  }

  function invalidateCapabilityCache(): void {
    cachedCapability = null;
    cachedAtMs = 0;
    epoch++;
    cacheKey = undefined;
    inFlightProbe = null;
    verification = undefined;
  }

  async function withTargetDirLock<T>(
    canonicalWs: string,
    outputRelDir: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${canonicalWs}::${assertSafeRelativePosixPath(outputRelDir).toLowerCase()}`;
    const prev = targetDirLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    targetDirLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (targetDirLocks.get(key) === chained) {
        targetDirLocks.delete(key);
      }
    }
  }

  async function tryReuseOrMaterializeFromJournal(params: {
    journal: MediaJobJournal;
    canonicalWs: string;
    jobKey: string;
    order: BlenderAssetJobOrder;
    outputRelDir: string;
    startedAt: number;
    signal?: AbortSignal;
    onProgress?: (stage: string, detail: string) => void;
  }): Promise<BlenderAssetJobReceipt | null> {
    const { journal, canonicalWs, jobKey, order, outputRelDir, startedAt, signal, onProgress } = params;

    // 1. Exact target-directory materialization hit (fast path, zero copy)
    const directMat = journal.getBlenderMaterialization(jobKey, outputRelDir);
    if (directMat) {
      const verified = await readVerifiedArtifactsFromDisk(
        canonicalWs, directMat.artifactHashes, directMat.receipt, outputRelDir, order.maxOutputBytes, signal,
      );
      if (verified) {
        const reused = BlenderAssetJobReceiptSchema.parse({
          ...directMat.receipt,
          jobId: order.jobId,
          reusedFromCache: true,
          wallTimeMs: Math.max(0, Date.now() - startedAt),
          completedAtIso: new Date().toISOString(),
        });
        onProgress?.("cache_hit", `Reused verified Blender outputs in ${outputRelDir}`);
        return reused;
      }
      journal.invalidateBlenderMaterialization(jobKey, outputRelDir);
      const primaryRow = journal.getBlenderJob(jobKey);
      if (primaryRow?.status === "completed" && primaryRow.outputRelDir === outputRelDir) {
        journal.invalidateBlenderJobCache(jobKey, "Cached Blender artifacts missing or hash mismatch on disk");
        return null;
      }
    }

    // 2. Content-addressed reuse from primary completed job or another intact materialization
    const candidates: Array<{
      sourceOutputRelDir: string;
      receipt: BlenderAssetJobReceipt;
      artifactHashes: Record<string, string>;
      isPrimary: boolean;
    }> = [];
    const primary = journal.getBlenderJob(jobKey);
    if (primary?.status === "completed" && primary.receipt) {
      candidates.push({
        sourceOutputRelDir: primary.outputRelDir,
        receipt: primary.receipt,
        artifactHashes: primary.artifactHashes,
        isPrimary: true,
      });
    }
    for (const mat of journal.listBlenderMaterializations(jobKey)) {
      if (mat.outputRelDir === outputRelDir) continue;
      if (candidates.some((c) => c.sourceOutputRelDir === mat.outputRelDir)) continue;
      candidates.push({
        sourceOutputRelDir: mat.outputRelDir,
        receipt: mat.receipt,
        artifactHashes: mat.artifactHashes,
        isPrimary: false,
      });
    }

    for (const candidate of candidates) {
      const verifiedBytes = await readVerifiedArtifactsFromDisk(
        canonicalWs,
        candidate.artifactHashes,
        candidate.receipt,
        candidate.sourceOutputRelDir,
        order.maxOutputBytes,
        signal,
      );
      if (!verifiedBytes) {
        if (candidate.isPrimary) {
          journal.invalidateBlenderJobCache(jobKey, "Cached Blender artifacts missing or hash mismatch on disk");
        } else {
          journal.invalidateBlenderMaterialization(jobKey, candidate.sourceOutputRelDir);
        }
        continue;
      }

      const sourcePaths = listReceiptArtifactRelPaths(candidate.receipt);
      const alreadyInTarget =
        candidate.sourceOutputRelDir === outputRelDir &&
        sourcePaths.every((p) => isRelPathInsideDir(p, outputRelDir));

      if (alreadyInTarget) {
        const reused = BlenderAssetJobReceiptSchema.parse({
          ...candidate.receipt,
          jobId: order.jobId,
          reusedFromCache: true,
          wallTimeMs: Math.max(0, Date.now() - startedAt),
          completedAtIso: new Date().toISOString(),
        });
        journal.recordBlenderMaterialization(jobKey, outputRelDir, {
          receipt: reused,
          artifactHashes: candidate.artifactHashes,
        });
        onProgress?.("cache_hit", `Reused verified Blender outputs for ${order.slotId}`);
        return reused;
      }

      // Cross-directory materialization: copy verified bytes atomically into requested outputRelDir
      // and rewrite all relative paths in the returned receipt so callers never read stale dirs.
      const pathRemap = new Map<string, string>();
      const newArtifactHashes: Record<string, string> = {};
      const writes: Array<{ relPath: string; bytes: Buffer }> = [];
      for (const [srcRel, buf] of verifiedBytes.entries()) {
        const dstRel = rewriteRelPathToTargetDir(srcRel, candidate.sourceOutputRelDir, outputRelDir);
        pathRemap.set(srcRel, dstRel);
        newArtifactHashes[dstRel] = sha256Hex(buf);
        writes.push({ relPath: dstRel, bytes: buf });
      }
      const remapPath = (src: string): string => {
        const clean = assertSafeRelativePosixPath(src);
        return (
          pathRemap.get(clean) ??
          rewriteRelPathToTargetDir(clean, candidate.sourceOutputRelDir, outputRelDir)
        );
      };

      const rewrittenReceipt = BlenderAssetJobReceiptSchema.parse({
        ...candidate.receipt,
        jobId: order.jobId,
        ...(candidate.receipt.rawBlendRelPath
          ? { rawBlendRelPath: remapPath(candidate.receipt.rawBlendRelPath) }
          : {}),
        ...(candidate.receipt.rawGlbRelPath
          ? { rawGlbRelPath: remapPath(candidate.receipt.rawGlbRelPath) }
          : {}),
        lodEntries: candidate.receipt.lodEntries.map((entry) => ({
          ...entry,
          glbRelPath: remapPath(entry.glbRelPath),
        })),
        reusedFromCache: true,
        wallTimeMs: Math.max(0, Date.now() - startedAt),
        completedAtIso: new Date().toISOString(),
      });

      await withTargetDirLock(canonicalWs, outputRelDir, async () => {
        for (const item of writes) {
          await atomicWriteWorkspaceFile(canonicalWs, item.relPath, item.bytes, signal);
        }
        await assertReceiptOutputsInsideDir(
          canonicalWs,
          rewrittenReceipt,
          outputRelDir,
          order.maxOutputBytes,
          signal,
        );
        journal.recordBlenderMaterialization(jobKey, outputRelDir, {
          receipt: rewrittenReceipt,
          artifactHashes: newArtifactHashes,
        });
      });

      onProgress?.("cache_materialized", `Materialized cached Blender outputs into ${outputRelDir}`);
      return rewrittenReceipt;
    }

    return null;
  }

  function getOrOpenJournal(workspaceDir: string, createIfMissing = true): MediaJobJournal | null {
    if (options.journal) return options.journal;
    const dbPath = options.journalPath
      ? path.resolve(options.journalPath)
      : path.join(path.resolve(workspaceDir), ".pressmake", "blender-jobs.sqlite");
    const existing = ownedJournals.get(dbPath);
    if (existing && existing.isOpen()) return existing;
    if (!createIfMissing && !options.journalPath && !existsSync(dbPath)) {
      return null;
    }
    const created = new MediaJobJournal(dbPath);
    ownedJournals.set(dbPath, created);
    return created;
  }

  // Recheck the selected path, symlink target and file generation on every use.
  // A changed generation re-runs --version, exporter discovery and all OS probes.
  async function identify(file: string) {
    try {
      const resolved = await realpath(file);
      const st = await lstat(resolved, { bigint: true });
      return [file, resolved, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
    } catch { return "missing:" + file; }
  }

  async function fingerprint(report: BlenderCapabilityReport, selected: string, wrapper: string) {
    const files = await Promise.all([identify(selected), identify(wrapper),
      ...(options.configuredBlenderPath ? [identify(options.configuredBlenderPath)] : [])]);
    return JSON.stringify([files, process.env.PATH, report.version, report.executablePath,
      blenderSandboxPolicyHash(report.executablePath!), options.sandboxModeOverride, options.spawnSpec]);
  }

  async function discover(epochAtStart: number): Promise<BlenderCapabilityReport> {
    const cli = await discoverBlenderCli({
      ...(options.configuredBlenderPath ? { configuredPath: options.configuredBlenderPath } : {}),
      ...(options.spawnSpec ? { spawnSpec: options.spawnSpec } : {}),
    });
    const usable = cli.found && cli.compatible && cli.realPath && cli.version;
    const exporter = usable ? await probeBlenderGltfExporter({
      executablePath: cli.realPath!,
      ...(options.spawnSpec ? { spawnSpec: options.spawnSpec } : {}),
    }) : undefined;
    const canVerify = !options.spawnSpec && (!options.sandboxModeOverride || options.sandboxModeOverride === "os-sandbox-verified");
    const available = Boolean(exporter?.available && options.sandboxModeOverride !== "unavailable");
    const report = BlenderCapabilityReportSchema.parse({
      available: Boolean(usable), executablePath: cli.realPath ?? undefined, version: cli.version ?? undefined,
      gltfExporterAvailable: exporter?.available ?? false,
      sandboxMode: available ? "library-only" : "unavailable",
      verificationStatus: available && canVerify ? "pending" : "unsupported",
      sandboxPolicyHash: cli.realPath ? blenderSandboxPolicyHash(cli.realPath) : undefined,
      supportedRecipes: available ? [...BLENDER_SUPPORTED_RECIPES] : [], maxConcurrency, defaultWallClockSec,
      ...(!available ? { reason: (exporter?.diagnostic ?? cli.diagnostic ?? "Compatible Blender or glTF exporter unavailable").slice(0, 500) } : {}),
    });
    if (!available || !cli.realPath) return report;
    const selected = cli.binaryPath ?? cli.realPath;
    const key = await fingerprint(report, selected, resolveSeatbeltBin() ?? MACOS_SANDBOX_EXEC_BIN);
    if (epochAtStart !== epoch) throw new Error("Blender discovery invalidated");
    binaryPath = selected;
    cacheKey = key;
    cachedAtMs = Date.now();
    cachedCapability = report;
    return report;
  }

  async function probeCapabilities(opts?: {
    verifySandbox?: boolean;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<BlenderCapabilityReport> {
    opts?.signal?.throwIfAborted();
    if (opts?.forceRefresh) {
      invalidateCapabilityCache();
    }
    let epochAtStart = epoch;
    const isSettledCache =
      cachedCapability !== null &&
      cachedCapability.verificationStatus !== "pending" &&
      cachedCapability.verificationStatus !== "verifying";
    const verifiedAtMs = cachedCapability?.sandboxVerification
      ? Date.parse(cachedCapability.sandboxVerification.verifiedAtIso)
      : cachedAtMs;
    if (
      cachedCapability &&
      (cachedCapability.verificationStatus === "failed" ||
        (isSettledCache && Number.isFinite(verifiedAtMs) && Date.now() - verifiedAtMs > capabilityCacheTtlMs))
    ) {
      invalidateCapabilityCache();
      epochAtStart = epoch;
    }
    if (cachedCapability && binaryPath) {
      const key = await fingerprint(cachedCapability, binaryPath, resolveSeatbeltBin() ?? MACOS_SANDBOX_EXEC_BIN);
      if (epochAtStart !== epoch) {
        return probeCapabilities(opts?.forceRefresh ? { ...opts, forceRefresh: false } : opts);
      }
      if (key !== cacheKey) {
        invalidateCapabilityCache();
        epochAtStart = epoch;
      }
    }
    if (!cachedCapability) {
      if (!inFlightProbe) {
        const flight = discover(epoch).finally(() => {
          if (inFlightProbe === flight) inFlightProbe = null;
        });
        inFlightProbe = flight;
      }
      const initial = await awaitWithAbort(inFlightProbe, opts?.signal);
      if (!cachedCapability) return structuredClone(initial);
    }
    const base = cachedCapability;
    if (base.verificationStatus === "pending" && !verification) {
      const generation = epoch;
      const wrapper = resolveSeatbeltBin() ?? MACOS_SANDBOX_EXEC_BIN;
      const selected = binaryPath!;
      cachedCapability = { ...base, verificationStatus: "verifying", reason: "OS sandbox verification in progress" };
      verification = (async () => {
        const result = await verifyBlenderOsSandbox({ executablePath: base.executablePath!, seatbeltBinary: wrapper });
        const key = await fingerprint(base, selected, resolveSeatbeltBin() ?? MACOS_SANDBOX_EXEC_BIN);
        if (generation !== epoch || key !== cacheKey) throw new Error("Blender or sandbox policy changed during verification");
        const verified = result.sandboxMode === "os-sandbox-verified";
        const report = BlenderCapabilityReportSchema.parse({
          ...base, sandboxMode: result.sandboxMode, sandboxVerification: result.verification,
          verificationStatus: verified ? "verified" : result.verification?.engine === "none" ? "unsupported" : "failed",
          ...(!verified ? { reason: result.verification?.details?.slice(0, 500) } : {}),
        });
        cachedAtMs = Date.now();
        cachedCapability = report;
        return report;
      })();
      // A non-blocking capability read also starts warm-up. Shared work outlives individual waiters.
      void verification.catch(() => { if (generation === epoch) invalidateCapabilityCache(); });
    }
    const report = opts?.verifySandbox !== false && verification
      ? await awaitWithAbort(verification, opts?.signal) : cachedCapability;
    return structuredClone(report);
  }

  async function runAssetJob(rawOrder: BlenderAssetJobOrder, ctx: RunBlenderAssetJobContext): Promise<LocalBlenderReceipt> {
    const prepared = await prepareBlenderSource(rawOrder, ctx);
    const { order, scriptSource, data, adoptedParams, ignoredParams, supportedParams } = prepared;
    const outputRelDir = assertSafeRelativePosixPath(ctx.outputRelDir);
    const receipt = await execute({ ...order, recipeParams: adoptedParams }, {
      ...ctx, outputRelDir, ...(scriptSource !== undefined ? { scriptSource } : {}),
    }, data);
    const materializationKey = sha256Hex(canonicalJson({ jobKey: receipt.jobKey, outputRelDir }));
    const warnings = [...receipt.warnings];
    if (ignoredParams.length) warnings.push("Ignored recipeParams " + ignoredParams.join(", ") +
      ". Supported parameters " + JSON.stringify(supportedParams));
    // Keep the strict v1 wire shape. Local callers also receive structured diagnostics.
    const result = { ...receipt, warnings } as LocalBlenderReceipt;
    for (const [name, value] of Object.entries({ adoptedParams, ignoredParams, supportedParams,
      materializationKey, scriptSourceSha256: order.scriptSourceSha256, inputAssetHashes: order.inputAssetHashes })) {
      Object.defineProperty(result, name, { value, enumerable: false });
    }
    return result;
  }

  async function execute(order: BlenderAssetJobOrder, ctx: RunBlenderAssetJobContext, data: Map<string, Buffer>): Promise<BlenderAssetJobReceipt> {
    const startedAt = Date.now();
    const platform = process.platform;
    const outputRelDir = assertSafeRelativePosixPath(ctx.outputRelDir);

    if (ctx.signal?.aborted) {
      return buildErrorReceipt({
        jobKey: `aborted:${order.jobId}`,
        order,
        status: "cancelled",
        sandboxMode: cachedCapability?.sandboxMode ?? "unavailable",
        ...(cachedCapability?.version ? { blenderVersion: cachedCapability.version } : {}),
        platform,
        wallTimeMs: Date.now() - startedAt,
        errorCode: "JOB_CANCELLED",
        errorMessage: "Blender asset job was cancelled before start",
      });
    }

    ctx.onProgress?.("probing_capabilities", "Probing local Blender CLI and OS sandbox");
    const previouslyVerified = cachedCapability?.sandboxMode === "os-sandbox-verified";
    let capability: BlenderCapabilityReport;
    try {
      capability = await probeCapabilities({
        verifySandbox: true,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return buildErrorReceipt({
          jobKey: `aborted:${order.jobId}`,
          order,
          status: "cancelled",
          sandboxMode: cachedCapability?.sandboxMode ?? "unavailable",
          ...(cachedCapability?.version ? { blenderVersion: cachedCapability.version } : {}),
          platform,
          wallTimeMs: Date.now() - startedAt,
          errorCode: "JOB_CANCELLED",
          errorMessage: err.message,
        });
      }
      throw err;
    }

    const blenderVersion = capability.version ?? "unknown";
    const materialStyle = order.mode === "sandboxed-script" && (ctx.materialStyle === "flat" || ctx.materialStyle === "vertex-color")
      ? ctx.materialStyle : "pbr";
    const contentKey = computeBlenderJobKey({
      order,
      platform,
      blenderVersion,
      optimizerVersion: BLENDER_RUNNER_OPTIMIZER_VERSION,
    });

    // Library artifacts can still be materialized to other targets after verification.
    // Script output identity also binds the specific output directory.
    const jobKey = sha256Hex(canonicalJson({
      contentKey, policy: capability.sandboxPolicyHash ?? null, sandbox: capability.sandboxMode,
      materialStyle, output: ctx.previewScope ? "preview-lod0" : "production",
      executable: binaryPath ? await identify(binaryPath) : null, loader: sha256Hex(BLENDER_HOST_LOADER_PYTHON),
      ...(order.mode === "sandboxed-script" ? { outputRelDir, inputs: [...data.keys()] } : {}),
    }));

    // Strict fail-closed capability & sandbox gate BEFORE any workspace or journal writes
    if (!canRunBlenderJobMode(capability, order.mode) || !capability.executablePath) {
      const reason =
        order.mode === "sandboxed-script"
          ? `sandboxed-script mode rejected: host sandboxMode is "${capability.sandboxMode}" (requires "os-sandbox-verified")`
          : capability.reason ?? `Blender unavailable (sandboxMode="${capability.sandboxMode}")`;
      const reasonCode = previouslyVerified ? "SANDBOX_ENFORCEMENT_FAILED" : "SANDBOX_MODE_REJECTED";
      return buildErrorReceipt({
        jobKey,
        order,
        status: "sandbox_rejected",
        sandboxMode: previouslyVerified ? "unavailable" : capability.sandboxMode,
        ...(capability.version ? { blenderVersion: capability.version } : {}),
        platform,
        wallTimeMs: Date.now() - startedAt,
        errorCode: reasonCode,
        errorMessage: reason,
        failureDetail: { stage: "capability", reasonCode },
      });
    }

    const verifiedKey = cacheKey;

    // Static AST / lexical & SHA-256 pre-flight gate for sandboxed-script BEFORE any workspace writes
    if (order.mode === "sandboxed-script") {
      if (typeof ctx.scriptSource !== "string" || ctx.scriptSource.trim().length === 0) {
        return buildErrorReceipt({
          jobKey,
          order,
          status: "sandbox_rejected",
          sandboxMode: capability.sandboxMode,
          ...(capability.version ? { blenderVersion: capability.version } : {}),
          platform,
          wallTimeMs: Date.now() - startedAt,
          errorCode: "MISSING_SCRIPT_SOURCE",
          errorMessage: 'mode="sandboxed-script" requires non-empty ctx.scriptSource',
          failureDetail: { stage: "static_check", reasonCode: "MISSING_SCRIPT_SOURCE", ruleId: "empty_script" },
        });
      }
      const staticCheck = checkBlenderPythonScriptSafety(ctx.scriptSource, order.scriptSourceSha256, {
        workshopScope: ctx.previewScope === true,
      });
      if (!staticCheck.ok) {
        const ruleId =
          staticCheck.firstRuleId ??
          (staticCheck.violations[0] ? normalizeStaticViolationRuleId(staticCheck.violations[0]) : undefined);
        return buildErrorReceipt({
          jobKey,
          order,
          status: "sandbox_rejected",
          sandboxMode: capability.sandboxMode,
          ...(capability.version ? { blenderVersion: capability.version } : {}),
          platform,
          wallTimeMs: Date.now() - startedAt,
          errorCode: "SCRIPT_SECURITY_REJECTED",
          errorMessage: `${ctx.scriptPath ?? ctx.sourceLabel ?? "<sandboxed-script>"}:${staticCheck.firstViolationLine ?? 1} failed pre-flight security check: ${staticCheck.violations.join("; ")}`,
          failureDetail: {
            stage: "static_check",
            reasonCode: "SCRIPT_SECURITY_REJECTED",
            ...(ruleId ? { ruleId } : {}),
            ...(staticCheck.firstBlockedModule ? { blockedModule: staticCheck.firstBlockedModule } : {}),
            ...(staticCheck.firstViolationLine !== undefined ? { lineNumber: staticCheck.firstViolationLine } : {}),
          },
        });
      }
    }

    // Validate workspace root and output directory path (zero writes yet)
    const canonicalWs = await realpath(ctx.workspaceDir);
    await resolveWorkspacePath(canonicalWs, outputRelDir, { allowMissingLeaf: true });

    const flightKey = `${canonicalWs}::${jobKey}`;
    const executeLeader = async (): Promise<BlenderAssetJobReceipt> => {
      // Check durable SQLite journal for completed cache hit / cross-dir materialization BEFORE acquiring slot.
      let journal = getOrOpenJournal(canonicalWs, false);
      if (journal) {
        const cached = await tryReuseOrMaterializeFromJournal({
          journal,
          canonicalWs,
          jobKey,
          order,
          outputRelDir,
          startedAt,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
        });
        if (cached) return cached;
      }

      // Acquire bounded concurrency slot (1..4)
      ctx.onProgress?.("acquiring_slot", "Waiting for Blender concurrency slot");
      let releaseSlot: (() => void) | null = null;
      try {
        releaseSlot = await semaphore.acquire(ctx.signal);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return buildErrorReceipt({
            jobKey,
            order,
            status: "cancelled",
            sandboxMode: capability.sandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "JOB_CANCELLED",
            errorMessage: err.message,
          });
        }
        throw err;
      }

      let claimedVersion: number | undefined;
      let stagingRoot: string | null = null;
      let currentStage: Local3dFailureStage = "blender_exec";
      const effectiveWallClockMs =
        options.wallClockLimitMsOverride !== undefined
          ? Math.max(500, Math.min(order.wallClockLimitSec * 1000, options.wallClockLimitMsOverride))
          : order.wallClockLimitSec * 1000;

      try {
        // Exclusive pre-execution WAL claim (and cross-process in_progress coordination)
        journal = getOrOpenJournal(canonicalWs, false);
        if (journal) {
          const waitDeadline = Date.now() + effectiveWallClockMs;
          while (true) {
            const claim = journal.claimBlenderJob({
              jobKey,
              jobId: order.jobId,
              slotId: order.slotId,
              outputRelDir,
            });
            if (claim.action === "execute") {
              claimedVersion = claim.record.version;
              break;
            }
            if (claim.action === "reuse_completed") {
              const cached = await tryReuseOrMaterializeFromJournal({
                journal,
                canonicalWs,
                jobKey,
                order,
                outputRelDir,
                startedAt,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
              });
              if (cached) return cached;
              // Cached files were corrupted and invalidated; loop to reclaim exclusively
              continue;
            }
            // claim.action === "in_progress": another live OS process owns this jobKey.
            // Never launch a duplicate Blender or overwrite files; wait for owner to finish.
            if (Date.now() >= waitDeadline) {
              return buildErrorReceipt({
                jobKey,
                order,
                status: "timed_out",
                sandboxMode: capability.sandboxMode,
                ...(capability.version ? { blenderVersion: capability.version } : {}),
                platform,
                wallTimeMs: Date.now() - startedAt,
                errorCode: "BLENDER_IN_PROGRESS_TIMEOUT",
                errorMessage: `Timed out waiting for active Blender owner process (pid=${String(claim.record.ownerPid)}) to finish jobKey ${jobKey}`,
                failureDetail: { stage: "blender_exec", reasonCode: "BLENDER_IN_PROGRESS_TIMEOUT" },
              });
            }
            ctx.onProgress?.("waiting_in_progress", "Waiting for another process owning the same Blender jobKey");
            await sleepWithAbort(150, ctx.signal);
          }
        }

        // Prepare completely isolated staging dirs in os.tmpdir() — NEVER expose workspaceDir to Blender!
        const rawStaging = await createTempWorkspace("pm-blender-job-");
        stagingRoot = await realpath(rawStaging);
        const inputDir = path.join(stagingRoot, "input");
        const scratchDir = path.join(stagingRoot, "scratch");
        const outputDir = path.join(stagingRoot, "output");
        await Promise.all([
          mkdir(inputDir, { recursive: true }),
          mkdir(scratchDir, { recursive: true }),
          mkdir(outputDir, { recursive: true }),
        ]);

        const slotSlug = sanitizeSlotSlug(order.slotId);
        const blendFileName = `${slotSlug}.blend`;
        const rawGlbFileName = `${slotSlug}_raw.glb`;
        const hostLoaderPath = path.join(inputDir, "host_loader.py");
        const jobSpecPath = path.join(inputDir, "job_spec.json");
        let scriptFilePath: string | undefined;

        if (order.mode === "sandboxed-script" && ctx.scriptSource) {
          scriptFilePath = path.join(inputDir, "user_script.py");
          await writeFile(scriptFilePath, ctx.scriptSource, "utf8");
        }

        const inputs: Record<string, string> = {};
        for (const [name, bytes] of data) {
          ctx.signal?.throwIfAborted();
          const file = path.join(inputDir, "input-" + name);
          await writeFile(file, bytes, { flag: "wx", mode: 0o400 });
          inputs[name] = file;
        }
        await writeFile(hostLoaderPath, BLENDER_HOST_LOADER_PYTHON, "utf8");
        await writeFile(
          jobSpecPath,
          JSON.stringify({
            mode: order.mode,
            slotId: order.slotId,
            seed: order.seed,
            recipeId: order.recipeId,
            recipeParams: order.recipeParams ?? {},
            previewScope: ctx.previewScope === true,
            materialStyle,
            inputs,
            blendFileName,
            rawGlbFileName,
            ...(scriptFilePath ? { scriptFilePath } : {}),
            ...(order.scriptSourceSha256 ? { scriptSourceSha256: order.scriptSourceSha256 } : {}),
          }),
          "utf8",
        );

        const recordNonCompleted = (
          status: Exclude<BlenderAssetJobStatus, "completed">,
          receipt: BlenderAssetJobReceipt,
        ) => {
          if (journal && claimedVersion !== undefined) {
            try {
              journal.recordBlenderJobOutcome(jobKey, {
                status,
                receipt,
                expectedVersion: claimedVersion,
              });
            } catch {
              // ignore secondary journal conflict on abort/error
            }
          }
        };

        currentStage = "blender_exec";
        ctx.onProgress?.("running_blender", `Running Blender (${order.mode}) in ${capability.sandboxMode}`);
        const seatbeltBin = resolveSeatbeltBin();
        let runResult: Awaited<ReturnType<typeof runBlenderInSandbox>>;
        try {
          if (order.mode === "sandboxed-script" && (!verifiedKey || !binaryPath || verifiedKey !== cacheKey ||
              verifiedKey !== await fingerprint(capability, binaryPath, seatbeltBin ?? MACOS_SANDBOX_EXEC_BIN))) {
            throw new BlenderSandboxEnforcementError("Sandbox identity changed while waiting for Blender");
          }
          runResult = await runBlenderInSandbox({
            executablePath: capability.executablePath!,
            hostLoaderPath,
            paths: { inputDir, scratchDir, outputDir },
            sandboxMode: capability.sandboxMode,
            wallClockLimitMs: effectiveWallClockMs,
            extraEnv: {
              PM_BLENDER_JOB_SPEC: jobSpecPath,
            },
            ...(seatbeltBin ? { seatbeltBinary: seatbeltBin } : {}),
            ...(options.spawnSpec ? { spawnSpec: options.spawnSpec } : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
        } catch (err) {
          if (err instanceof BlenderSandboxEnforcementError) {
            invalidateCapabilityCache();
            const receipt = buildErrorReceipt({
              jobKey,
              order,
              status: "sandbox_rejected",
              sandboxMode: "unavailable",
              ...(capability.version ? { blenderVersion: capability.version } : {}),
              platform,
              wallTimeMs: Date.now() - startedAt,
              errorCode: "SANDBOX_ENFORCEMENT_FAILED",
              errorMessage: err.message,
              failureDetail: { stage: "blender_exec", reasonCode: "SANDBOX_ENFORCEMENT_FAILED" },
            });
            recordNonCompleted("sandbox_rejected", receipt);
            return receipt;
          }
          throw err;
        }

        // Record actual runtime sandbox launch fact — never trust stale cached capability on mismatch
        const actualSandboxMode = runResult.actualSandboxMode;
        if (
          (capability.sandboxMode === "os-sandbox-verified" && actualSandboxMode !== "os-sandbox-verified") ||
          (order.mode === "sandboxed-script" && actualSandboxMode !== "os-sandbox-verified")
        ) {
          invalidateCapabilityCache();
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: "sandbox_rejected",
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "SANDBOX_ENFORCEMENT_FAILED",
            errorMessage: `Runtime launch sandboxMode "${actualSandboxMode}" (engine=${runResult.engine}) did not satisfy required os-sandbox-verified isolation`,
            failureDetail: { stage: "blender_exec", reasonCode: "SANDBOX_ENFORCEMENT_FAILED" },
          });
          recordNonCompleted("sandbox_rejected", receipt);
          return receipt;
        }

        if (runResult.aborted) {
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: "cancelled",
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "JOB_CANCELLED",
            errorMessage: "Blender execution was cancelled and process tree terminated",
          });
          recordNonCompleted("cancelled", receipt);
          return receipt;
        }

        if (runResult.timedOut) {
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: "timed_out",
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "BLENDER_TIMEOUT",
            errorMessage: `Blender execution exceeded wall-clock limit (${Math.round(effectiveWallClockMs / 1000)}s) and was killed`,
            failureDetail: { stage: "blender_exec", reasonCode: "BLENDER_TIMEOUT" },
          });
          recordNonCompleted("timed_out", receipt);
          return receipt;
        }

        if (runResult.code !== 0) {
          const combinedOut = `${runResult.stdout}\n${runResult.stderr}`.trim();
          const classified = classifyBlenderExitFailure(combinedOut, runResult.code);
          const location = classified.lineNumber
            ? (ctx.scriptPath ?? ctx.sourceLabel ?? "<sandboxed-script>") + ":" + String(classified.lineNumber) + " "
            : "";
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: classified.status,
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: classified.errorCode,
            errorMessage: `${location}Blender exited with code ${String(runResult.code)}: ${combinedOut.slice(-600)}`,
            failureDetail: classified.failureDetail,
          });
          recordNonCompleted(classified.status, receipt);
          return receipt;
        }

        // Post-execution security scan of outputDir (symlink escapes, byte budget, external glTF URIs)
        currentStage = "output_scan";
        ctx.onProgress?.("scanning_outputs", "Scanning staged Blender outputs for symlinks and external URIs");
        const scan = await scanBlenderJobOutputs({
          outputDir,
          maxOutputBytes: order.maxOutputBytes,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });

        if (!scan.ok) {
          const scanFailure = classifyOutputScanFailure(scan.violations);
          const capacity = scan.violations.every(v => /^MAX_OUTPUT_(BYTES|FILES)_EXCEEDED:/.test(v));
          const status = capacity ? "failed" : "sandbox_rejected";
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status,
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: capacity && scanFailure.failureDetail.ruleId === "output_files_exceeded"
              ? "MAX_OUTPUT_FILES_EXCEEDED" : scanFailure.errorCode,
            errorMessage: `Blender output ${capacity ? "exceeded capacity" : "failed security scan"}: ${scan.violations.join("; ")}`,
            failureDetail: scanFailure.failureDetail,
            zeroExternalUris: scan.zeroExternalUris,
            zeroSymlinkEscapes: scan.zeroSymlinkEscapes,
          });
          recordNonCompleted(status, receipt);
          return receipt;
        }

        const rawGlbEntry = scan.files.find((f) => f.relPath === rawGlbFileName);
        const rawBlendEntry = scan.files.find((f) => f.relPath === blendFileName);
        if (!rawGlbEntry) {
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: "failed",
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "MISSING_RAW_GLB",
            errorMessage: `Blender job did not produce expected raw GLB: ${rawGlbFileName}`,
            failureDetail: { stage: "output_scan", reasonCode: "MISSING_RAW_GLB", ruleId: "missing_raw_glb" },
          });
          recordNonCompleted("failed", receipt);
          return receipt;
        }

        currentStage = "pbr_bake";
        ctx.onProgress?.("baking_pbr", "Compositing embedded base color, normal, ORM and emission layers");
        const rawGlbBytes = await bakeBlenderPbr(
          await readRegularFileBounded(rawGlbEntry.absPath, order.maxOutputBytes, ctx.signal), order.seed, { materialStyle },
        );
        ctx.signal?.throwIfAborted();
        const rawBlendBytes = !ctx.previewScope && rawBlendEntry
          ? await readRegularFileBounded(rawBlendEntry.absPath, order.maxOutputBytes, ctx.signal)
          : null;

        // Determine nodes to preserve
        const recipeDefaults =
          order.mode === "parametric-library" && order.recipeId
            ? DEFAULT_RECIPE_PRESERVE_NODES[order.recipeId]
            : [];
        const preserveNodes = [
          ...new Set([...recipeDefaults, ...(order.preserveNodes ?? [])].map((n) => n.trim()).filter(Boolean)),
        ];

        currentStage = "lod_optimize";
        ctx.onProgress?.("optimizing_lods", ctx.previewScope
          ? "Building and verifying the LOD0 preview" : "Building LOD0/LOD1/LOD2 Draco GLBs and verifying preserved nodes");
        const lodTargets = BlenderLodTargetsSchema.parse(order.lodTargets ?? {});
        const isHero = order.mode === "parametric-library" && order.recipeId === "hero-sports-car-lod0";
        const multiLod = await buildMultiLodGlbSet(rawGlbBytes, {
          // Small hard-edged trim cannot collapse uniformly. Reserve space for
          // the grille, brake and transparent lens primitives at both reduced tiers.
          lodTargets: isHero
            ? {
                ...lodTargets,
                lod1MaxTris: Math.max(1, Math.floor(lodTargets.lod1MaxTris * 0.98)),
                lod2MaxTris: Math.max(1, Math.floor(lodTargets.lod2MaxTris * 0.85)),
              }
            : lodTargets,
          preserveNodes,
          draco: true,
          requireDraco: isHero,
          previewOnly: ctx.previewScope === true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });

        if (isHero) {
          await verifyHeroLods(multiLod.tiers, [lodTargets.lod0MaxTris, lodTargets.lod1MaxTris, lodTargets.lod2MaxTris]);
        }

        // Compute final promoted workspace paths and verify total output byte budget
        const rawBlendRelPath = rawBlendBytes ? joinRelPosix(outputRelDir, blendFileName) : undefined;
        const rawGlbRelPath = ctx.previewScope ? undefined : joinRelPosix(outputRelDir, rawGlbFileName);

        const stagedPromotions: Array<{ relPath: string; bytes: Uint8Array; sha256: string }> = [];
        if (rawBlendBytes && rawBlendRelPath) {
          stagedPromotions.push({
            relPath: rawBlendRelPath,
            bytes: rawBlendBytes,
            sha256: sha256Hex(rawBlendBytes),
          });
        }
        if (rawGlbRelPath) stagedPromotions.push({
          relPath: rawGlbRelPath,
          bytes: rawGlbBytes,
          sha256: sha256Hex(rawGlbBytes),
        });

        const archetype: EnvironmentArchetype =
          order.mode === "parametric-library" && order.recipeId
            ? RECIPE_ARCHETYPE[order.recipeId]
            : "landmark-prop";
        const colliderKind: EnvironmentSlotColliderKind =
          order.mode === "parametric-library" && order.recipeId
            ? RECIPE_COLLIDER[order.recipeId]
            : "box";

        const lodEntries: EnvironmentSlotManifestEntry[] = [];
        for (const tier of multiLod.tiers) {
          const lodFileName = `${slotSlug}_${tier.lodLevel}.glb`;
          const lodRelPath = joinRelPosix(outputRelDir, lodFileName);
          stagedPromotions.push({
            relPath: lodRelPath,
            bytes: tier.bytes,
            sha256: tier.sha256Hex,
          });

          lodEntries.push(
            EnvironmentSlotManifestEntrySchema.parse({
              slotId: order.slotId,
              archetype,
              lodTier: tier.lodTier,
              glbRelPath: lodRelPath,
              glbSha256Hex: tier.sha256Hex,
              textureHashes: { ...tier.textureHashes },
              boundsMeters: tier.boundsMeters,
              pivot: [0, 0, 0],
              triangleCount: tier.outputTriangles,
              materialCount: tier.materialCount,
              colliderKind,
              provenance: {
                track: "blender-managed",
                originMode: order.originMode,
                compilerVersion: `${BLENDER_RUNNER_VERSION}+blender-${blenderVersion}`,
                seed: order.seed,
              },
            }),
          );
        }

        const totalBytes = stagedPromotions.reduce((acc, item) => acc + item.bytes.byteLength, 0);
        if (totalBytes > order.maxOutputBytes) {
          const receipt = buildErrorReceipt({
            jobKey,
            order,
            status: "failed",
            sandboxMode: actualSandboxMode,
            ...(capability.version ? { blenderVersion: capability.version } : {}),
            platform,
            wallTimeMs: Date.now() - startedAt,
            errorCode: "MAX_OUTPUT_BYTES_EXCEEDED",
            errorMessage: `Total promoted output size (${totalBytes} bytes) exceeds limit (${order.maxOutputBytes} bytes)`,
            failureDetail: {
              stage: "lod_optimize",
              reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED",
              ruleId: "output_bytes_exceeded",
            },
          });
          recordNonCompleted("failed", receipt);
          return receipt;
        }

        const preservedNodeNames = multiLod.tiers[0]?.preservedNodeNames ?? [];
        const anyAnimClips = multiLod.tiers.some((t) => t.animationCount > 0);
        const animationClipsVerified =
          order.recipeId === "hero-character-rigged"
            ? multiLod.tiers.every((t) => t.animationCount > 0)
            : anyAnimClips || true;

        const receipt = BlenderAssetJobReceiptSchema.parse({
          receiptVersion: 1,
          jobKey,
          jobId: order.jobId,
          slotId: order.slotId,
          status: "completed",
          mode: order.mode,
          sandboxMode: actualSandboxMode,
          originMode: order.originMode,
          ...(capability.version ? { blenderVersion: capability.version } : {}),
          platform,
          seed: order.seed,
          optimizerVersion: BLENDER_RUNNER_OPTIMIZER_VERSION,
          ...(rawBlendRelPath ? { rawBlendRelPath } : {}),
          ...(rawGlbRelPath ? { rawGlbRelPath } : {}),
          lodEntries,
          totalBytes,
          validation: {
            zeroExternalUris: scan.zeroExternalUris,
            zeroSymlinkEscapes: scan.zeroSymlinkEscapes,
            boundsFinite: multiLod.allBoundsFinite,
            dracoVerified: multiLod.allDracoVerified,
            preservedNodeNames: [...preservedNodeNames],
            animationClipsVerified,
            licenseProvenance:
              order.mode === "parametric-library"
                ? `pressmake-host-library:${order.recipeId}:${order.originMode}`
                : `pressmake-sandboxed-script:${order.scriptSourceSha256?.slice(0, 16) ?? "unknown"}:${order.originMode}`,
          },
          wallTimeMs: Math.max(0, Date.now() - startedAt),
          reusedFromCache: false,
          warnings: [...multiLod.warnings],
          completedAtIso: new Date().toISOString(),
        });

        // Stage finalized outputs in exclusive temp publish dir, verify WAL ownership, then atomically
        // promote the entire group into outputRelDir under per-directory serialization.
        const publishStageDir = path.join(stagingRoot, "publish");
        await mkdir(publishStageDir, { recursive: true });
        for (const item of stagedPromotions) {
          await writeFile(path.join(publishStageDir, path.posix.basename(item.relPath)), item.bytes);
        }

        currentStage = "publish";
        ctx.onProgress?.("promoting_outputs", `Publishing ${stagedPromotions.length} verified artifacts`);
        const publishedReceipt = await withTargetDirLock(canonicalWs, outputRelDir, async () => {
          ctx.signal?.throwIfAborted();
          const writableJournal = journal ?? getOrOpenJournal(canonicalWs, true)!;
          if (claimedVersion !== undefined) {
            const current = writableJournal.getBlenderJob(jobKey);
            if (!current || current.status !== "running" || current.version !== claimedVersion) {
              if (current?.status === "completed") {
                const reused = await tryReuseOrMaterializeFromJournal({
                  journal: writableJournal,
                  canonicalWs,
                  jobKey,
                  order,
                  outputRelDir,
                  startedAt,
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                  ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
                });
                if (reused) return reused;
              }
              throw new Error(`Blender WAL claim ownership lost for jobKey "${jobKey}" before publish`);
            }
          } else {
            const finalClaim = writableJournal.claimBlenderJob({
              jobKey,
              jobId: order.jobId,
              slotId: order.slotId,
              outputRelDir,
            });
            if (finalClaim.action === "reuse_completed") {
              const reused = await tryReuseOrMaterializeFromJournal({
                journal: writableJournal,
                canonicalWs,
                jobKey,
                order,
                outputRelDir,
                startedAt,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
              });
              if (reused) return reused;
              const retryClaim = writableJournal.claimBlenderJob({
                jobKey,
                jobId: order.jobId,
                slotId: order.slotId,
                outputRelDir,
              });
              if (retryClaim.action !== "execute") {
                throw new Error(`Blender jobKey "${jobKey}" is currently owned by another process`);
              }
              claimedVersion = retryClaim.record.version;
            } else if (finalClaim.action === "execute") {
              claimedVersion = finalClaim.record.version;
            } else {
              throw new Error(`Blender jobKey "${jobKey}" is currently owned by another process`);
            }
          }

          const artifactHashes: Record<string, string> = {};
          for (const item of stagedPromotions) {
            await atomicWriteWorkspaceFile(canonicalWs, item.relPath, item.bytes, ctx.signal);
            artifactHashes[item.relPath] = item.sha256;
          }
          await assertReceiptOutputsInsideDir(
            canonicalWs,
            receipt,
            outputRelDir,
            order.maxOutputBytes,
            ctx.signal,
          );
          writableJournal.recordBlenderJobCompleted(jobKey, {
            receipt,
            artifactHashes,
            expectedVersion: claimedVersion,
          });
          return receipt;
        });

        return publishedReceipt;
      } catch (err) {
        const isAbort = err instanceof Error && err.name === "AbortError";
        const status: Exclude<BlenderAssetJobStatus, "completed"> = isAbort ? "cancelled" : "failed";
        const classified = isAbort ? null : classifyRunnerCatchFailure(err, currentStage);
        const receipt = buildErrorReceipt({
          jobKey,
          order,
          status,
          sandboxMode: capability.sandboxMode,
          ...(capability.version ? { blenderVersion: capability.version } : {}),
          platform,
          wallTimeMs: Date.now() - startedAt,
          errorCode: isAbort ? "JOB_CANCELLED" : classified!.errorCode,
          errorMessage: err instanceof Error ? err.message : String(err),
          ...(classified ? { failureDetail: classified.failureDetail } : {}),
        });
        if (journal && claimedVersion !== undefined) {
          try {
            journal.recordBlenderJobOutcome(jobKey, {
              status,
              receipt,
              expectedVersion: claimedVersion,
            });
          } catch {
            // ignore secondary journal conflict on abort/error
          }
        }
        return receipt;
      } finally {
        if (stagingRoot) {
          await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
        }
        releaseSlot?.();
      }
    };

    // In-process single-flight deduplication per (canonicalWs, jobKey):
    // Prevents concurrent duplicate submissions from double-launching Blender or racing on WAL.
    while (true) {
      const existingFlight = inFlightJobs.get(flightKey);
      if (existingFlight) {
        ctx.onProgress?.("waiting_in_flight", `Waiting for active Blender job (${order.slotId})`);
        let leaderReceipt: BlenderAssetJobReceipt;
        try {
          leaderReceipt = await awaitWithAbort(existingFlight, ctx.signal);
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            return buildErrorReceipt({
              jobKey,
              order,
              status: "cancelled",
              sandboxMode: capability.sandboxMode,
              ...(capability.version ? { blenderVersion: capability.version } : {}),
              platform,
              wallTimeMs: Date.now() - startedAt,
              errorCode: "JOB_CANCELLED",
              errorMessage: err.message,
            });
          }
          throw err;
        }
        if (leaderReceipt.status === "completed") {
          const j = getOrOpenJournal(canonicalWs, false);
          if (j) {
            const reused = await tryReuseOrMaterializeFromJournal({
              journal: j,
              canonicalWs,
              jobKey,
              order,
              outputRelDir,
              startedAt,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
            });
            if (reused) return reused;
          }
        }
        // Leader did not produce reusable artifacts (e.g. cancelled/failed); loop and take leadership
        continue;
      }

      const leaderPromise = executeLeader();
      inFlightJobs.set(flightKey, leaderPromise);
      try {
        return await leaderPromise;
      } finally {
        if (inFlightJobs.get(flightKey) === leaderPromise) {
          inFlightJobs.delete(flightKey);
        }
      }
    }
  }

  const scopes = new Map<string, { runs: number; ephemeral: boolean }>();
  return {
    async drainProbes() {
      await Promise.allSettled([inFlightProbe, verification]);
    },
    probeCapabilities,
    warmSandboxVerification: (opts) => probeCapabilities({ ...opts, verifySandbox: true }),
    async runAssetJob(order, ctx) {
      if (options.journal || options.journalPath) return runAssetJob(order, ctx);
      const dir = await realpath(ctx.workspaceDir);
      const scope = scopes.get(dir) ?? { runs: 0, ephemeral: false };
      scope.runs++;
      scope.ephemeral ||= Boolean(ctx.previewScope);
      scopes.set(dir, scope);
      try {
        return await runAssetJob(order, { ...ctx, workspaceDir: dir });
      } finally {
        if (--scope.runs === 0) {
          scopes.delete(dir);
          if (scope.ephemeral) {
            const db = path.join(dir, ".pressmake", "blender-jobs.sqlite");
            ownedJournals.get(db)?.close();
            ownedJournals.delete(db);
          }
        }
      }
    },
    resetCapabilityCache() {
      invalidateCapabilityCache();
    },
    close() {
      invalidateCapabilityCache();
      for (const journal of ownedJournals.values()) {
        journal.close();
      }
      ownedJournals.clear();
    },
  };
}

export interface RunBlenderAssetJobContext extends BlenderSourceOptions {
  previewScope?: boolean;
  /** Declared script style. Library presets retain their full PBR contract. */
  materialStyle?: BlenderMaterialStyle;
  /** Host-prepared bytes, rehashed before use. */
  inputData?: ReadonlyMap<string, Uint8Array>;
  sourceLabel?: string;
  workspaceDir: string;
  outputRelDir: string;
  signal?: AbortSignal;
  onProgress?: (stage: string, detail: string) => void;
  executorOptions?: LocalBlenderExecutorOptions;
}

/**
 * Convenience entry point to execute a single Blender asset job end-to-end with automatic cleanup.
 */
export async function runBlenderAssetJob(
  order: BlenderAssetJobOrder,
  ctx: RunBlenderAssetJobContext,
): Promise<LocalBlenderReceipt> {
  const executor = createLocalBlenderExecutor(ctx.executorOptions);
  try {
    return await executor.runAssetJob(order, ctx);
  } finally {
    executor.close();
  }
}

export { BlenderLibraryRecipeIdSchema };
