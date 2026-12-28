// Offline authoring tool. Run after building the engine and Playtest packages.
// node apps/studio-runner/scripts/bake-basalt-cove-lod.mjs <new-directory>
// The runtime uses only the checked-in results. Review the generated assets
// and the corresponding provenance entries together before replacing them.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { startSealedArtifactServer } from "@pressmake/playtest";
import { chromium } from "playwright-core";

// Use the monorepo's pinned asset toolchain and the same EXR decoder as the game.
const core = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
const engine = createRequire(new URL("../../../packages/engines/three-3d/package.json", import.meta.url));
const { NodeIO } = core("@gltf-transform/core");
const { ALL_EXTENSIONS } = core("@gltf-transform/extensions");
const { MeshoptSimplifier } = core("meshoptimizer");
const sharp = core("sharp");
const { EXRLoader } = engine("three/addons/loaders/EXRLoader.js");
const { FloatType } = engine("three");

if (process.argv.length !== 3) throw Error("Specify one new output directory");
const output = resolve(process.argv[2]);
await mkdir(output);
const source = new URL("../../../packages/engines/three-3d/templates/basalt-cove/assets/", import.meta.url);
const original = await readFile(new URL("PROVENANCE.json", source), "utf8");
const provenance = JSON.parse(original);
const input = async name => gunzipSync(await readFile(new URL(name + ".u8z", source)));
const names = new Map();

async function save(name, data) {
  const bytes = name.endsWith(".u8z") ? gzipSync(data, { level: 9 }) : data;
  const record = provenance.files.find(f => f.path === "assets/" + name);
  if (!record) throw Error("Missing provenance for " + name);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(name, bytes.length, sha256 === record.sha256 ? "unchanged" : "changed", sha256);
  Object.assign(record, { bytes: bytes.length, sha256 });
  await writeFile(join(output, name), bytes, { flag: "wx" });
}

async function simplify(name) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.readBinary(await input(name + ".glb"));
  const vehicle = name === "atlas";
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    for (const part of mesh.listPrimitives()) {
      const position = part.getAttribute("POSITION");
      const count = position.getCount();
      const indices = part.getIndices();
      const original = Uint32Array.from(indices.getArray());
      // Preserve more silhouette detail on the near-field truck and the arch.
      const ratio = vehicle ? 0.055 : node.getName() === "NorthArch" ? 0.028 : 0.006;
      const target = Math.max(vehicle ? 12 : 120, Math.floor(original.length * ratio / 3) * 3);
      const [reduced] = MeshoptSimplifier.simplify(original, position.getArray(), 3, target,
        vehicle ? 0.008 : 0.05, ["Permissive", "Prune"]);
      if (!reduced.length) throw Error("Degenerate reduced mesh " + mesh.getName());
      if (!vehicle) {
        // Scene placements refer to shared scan geometry, including transformed clones.
        if (names.has(count)) throw Error("Ambiguous scan geometry " + count);
        names.set(count, node.getName());
        mesh.setName("scan" + count);
      }
      const [remap, length] = MeshoptSimplifier.compactMesh(reduced);
      for (const key of part.listSemantics()) {
        const accessor = part.getAttribute(key);
        if (!vehicle && key !== "POSITION") {
          part.setAttribute(key, null);
          accessor.dispose();
          continue;
        }
        const before = accessor.getArray(), stride = accessor.getElementSize();
        const after = new before.constructor(length * stride);
        for (let i = 0; i < remap.length; i++) {
          if (remap[i] === 0xffffffff) continue;
          for (let j = 0; j < stride; j++) after[remap[i] * stride + j] = before[i * stride + j];
        }
        accessor.setArray(after);
      }
      indices.setArray(length > 65535 ? reduced : new Uint16Array(reduced));
    }
  }
  await save(name + "-lod.glb.u8z", await io.writeBinary(doc));
}

async function sky() {
  const exr = await readFile(new URL("sky.exr", source));
  const { data, width, height } = new EXRLoader().setDataType(FloatType)
    .parse(exr.buffer.slice(exr.byteOffset, exr.byteOffset + exr.byteLength));
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    for (let j = 0; j < 3; j++) {
      rgb[i * 3 + j] = Math.round(255 * Math.min(1, Math.sqrt(Math.max(0, data[4 * i + j]) * 0.5)));
    }
  }
  await save("sky-lod.jpg", await sharp(rgb, { raw: { width, height, channels: 3 } })
    .resize(2048, 1024).jpeg({ quality: 94 }).toBuffer());
}

// Read the actual assembled scene. Do not approximate the physical driving
// surface, vehicle contact cage, or anchor locations from the simplified GLBs.
async function capture(artifact) {
  const server = await startSealedArtifactServer(artifact, { mode: "playtest", bindHost: "127.0.0.1" });
  let browser;
  try {
    browser = await chromium.launch({
      headless: true, chromiumSandbox: true, channel: "chromium",
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.goto(server.baseUrl + "/index.html?backend=webgl2");
    await page.waitForFunction(() => window.__PRESSMAKE__?.isReady(), null, { timeout: 120000 });
    return await page.evaluate(() => {
      const c = window.cove;
      c.setManual(true);
      if (!c.pool) throw Error("Baking requires the full-detail scene on a hardware WebGL2 device");
      const d = c.drive, heights = new Float32Array(1201 * 1201);
      for (let z = 0; z < 1201; z++) {
        for (let x = 0; x < 1201; x++) heights[z * 1201 + x] = d.terrainY(x * 140 / 1200 - 70, z * 180 / 1200 - 90);
      }
      const vectors = vs => vs.map(v => v.toArray());
      const meshes = c.world.children.filter(o => o.isMesh);
      const scans = meshes.filter(o => !o.isInstancedMesh && !o.matrixAutoUpdate &&
        o.geometry.attributes.color && o.geometry.attributes.position.count > 5000);
      const markers = meshes.find(o => o.isInstancedMesh && o.instanceMatrix.count === 56);
      if (!scans.length || !markers) throw Error("Missing scans or route markers");
      return {
        grid: new Uint8Array(heights.buffer).toBase64(),
        layout: {
          anchors: vectors(c.trail.anchors), hull: vectors(d.hull), samples: vectors(d.profile.samples),
          contacts: vectors(d.profile.contacts),
          scans: scans.map(o => [o.geometry.attributes.position.count, ...o.matrixWorld.elements]),
          marks: Array.from(markers.instanceMatrix.array),
        },
      };
    });
  } finally {
    await browser?.close();
    await server.close();
  }
}

async function drive() {
  const tmp = await mkdtemp(join(tmpdir(), "basalt-bake-"));
  try {
    const adapter = new Three3DEngineAdapter();
    const project = join(tmp, "project");
    await adapter.scaffold(project, "basalt-cove", "Basalt Cove");
    const out = join(tmp, "out");
    await mkdir(out);
    const result = await adapter.validateAndBuild(project, out, { timeoutMs: 60000 });
    if (!result.artifact || !result.validation.ok) throw Error(JSON.stringify(result.validation));
    const { grid, layout } = await capture(result.artifact);
    for (const row of layout.scans) {
      if (!names.has(row[0])) throw Error("Unknown scan geometry " + row[0]);
      row[0] = names.get(row[0]);
    }
    const shelf = await input("shelf.bin");
    const delta = Buffer.from(grid, "base64");
    if (delta.length !== 1201 * 1201 * 4 || shelf.length !== 1201 * 1201 * 6) throw Error("Invalid shelf grid");
    const bits = Buffer.alloc(4);
    for (let i = 0; i < delta.length; i += 4) {
      bits.writeFloatLE(shelf.readInt16LE(i) / 1000);
      delta.writeInt32LE(delta.readInt32LE(i) ^ bits.readInt32LE(), i);
    }
    await save("drive-delta.u8z", delta);
    await save("drive-geometry.u8z", JSON.stringify(layout));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

await MeshoptSimplifier.ready;
for (const name of ["atlas", "headlands", "coastal_cliff_02"]) await simplify(name);
await sky();
await drive();
const updated = JSON.stringify(provenance) !== JSON.stringify(JSON.parse(original));
await writeFile(join(output, "PROVENANCE.json"), updated ? JSON.stringify(provenance, null, 2) + "\n" : original,
  { flag: "wx" });
