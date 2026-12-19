import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BlenderAssetJobReceiptSchema,
  type BlenderAssetJobOrder,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  DEFAULT_BLENDER_CAPABILITY_CACHE_TTL_MS,
  MAX_BLENDER_CONCURRENCY,
  classifyBlenderExitFailure,
  createLocalBlenderExecutor,
  resolveDefaultBlenderConcurrency,
  runBlenderAssetJob,
} from "./blender-asset-runner.js";
import { discoverBlenderCli } from "./blender-tools.js";
import {
  createConfiguredNodeIO,
  readOptimizationDocument,
} from "./glb-wasm-optimizer.js";
import { MediaJobJournal } from "./media-job-journal.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("blender-asset-runner REAL Blender parametric recipes, multi-LOD Draco & security", () => {
  it("invalidates a changed binary generation and never upgrades a test helper to a trusted sandbox", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    const dir = await makeTempDir("pm-blender-version-");
    const command = path.join(dir, "blender");
    const install = async (version: string) => writeFile(command,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Blender ${version}"
else
  echo 'PM_GLTF_PROBE_JSON:{"available":true}'
fi
`, { mode: 0o700 });
    await install("5.2.0");
    const executor = createLocalBlenderExecutor({ spawnSpec: { command, args: [] }, sandboxModeOverride: "os-sandbox-verified" });
    try {
      const before = await executor.warmSandboxVerification();
      expect(before).toMatchObject({ version: "5.2.0", sandboxMode: "library-only", verificationStatus: "unsupported" });
      before.sandboxMode = "os-sandbox-verified";
      expect((await executor.probeCapabilities()).sandboxMode).toBe("library-only");
      await install("5.3.10");
      expect(await executor.probeCapabilities({ verifySandbox: false })).toMatchObject({
        version: "5.3.10", sandboxMode: "library-only",
      });
    } finally { executor.close(); }
  });

  it(
    "runs hero-sports-car-lod0 end-to-end with real Blender, preserves all articulated nodes across LOD0/1/2, and hits cache in <50ms",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-car-ws-");
      const executor = createLocalBlenderExecutor({ maxConcurrency: 2 });
      try {
        const pending = await executor.probeCapabilities({ verifySandbox: false });
        expect(pending.verificationStatus).toBe("verifying");
        expect(pending.sandboxMode).toBe("library-only");
        const [cap, shared] = await Promise.all([executor.warmSandboxVerification(), executor.warmSandboxVerification()]);
        expect(shared).toEqual(cap);
        expect(cap.sandboxPolicyHash).toMatch(/^[a-f0-9]{64}$/);
        expect(await executor.probeCapabilities({ verifySandbox: false })).toEqual(cap);
        expect(cap.available).toBe(true);
        expect(cap.gltfExporterAvailable).toBe(true);
        if (process.platform === "darwin") {
          expect(cap.sandboxMode).toBe("os-sandbox-verified");
          expect(cap.sandboxVerification?.denyHomeRead).toBe(true);
          expect(cap.sandboxVerification?.denyNetwork).toBe(true);
          expect(cap.sandboxVerification?.denySubprocess).toBe(true);
          expect(cap.sandboxVerification?.writeScopedToOutput).toBe(true);
        }

        const requiredNodes = [
          "Chassis_Body",
          "Cockpit_Interior",
          "Mirror_Rearview",
          "Steering_Wheel",
          "Wheel_FL",
          "Wheel_FR",
          "Wheel_RL",
          "Wheel_RR",
        ];

        const order: BlenderAssetJobOrder = {
          jobId: "job-car-1",
          slotId: "hero_cyber_gt",
          mode: "parametric-library",
          originMode: "strict-original",
          seed: 4242,
          recipeId: "hero-sports-car-lod0",
          recipeParams: { subsurfLevels: 2, wheelSegments: 40 },
          lodTargets: {
            lod0MaxTris: 120_000,
            lod1MaxTris: 35_000,
            lod2MaxTris: 10_000,
            preserveArticulatedNodes: true,
          },
          preserveNodes: requiredNodes,
          wallClockLimitSec: 180,
          maxOutputBytes: 64 * 1024 * 1024,
          offlineOnly: true,
        };

        const receipt1 = await executor.runAssetJob(order, {
          workspaceDir,
          outputRelDir: "assets/vehicles/cyber_gt",
        });

        expect(() => BlenderAssetJobReceiptSchema.parse(receipt1)).not.toThrow();
        expect(receipt1.status).toBe("completed");
        expect(receipt1.reusedFromCache).toBe(false);
        expect(receipt1.rawBlendRelPath).toBe("assets/vehicles/cyber_gt/hero_cyber_gt.blend");
        expect(receipt1.rawGlbRelPath).toBe("assets/vehicles/cyber_gt/hero_cyber_gt_raw.glb");
        expect(receipt1.lodEntries).toHaveLength(3);
        expect(receipt1.validation.zeroExternalUris).toBe(true);
        expect(receipt1.validation.zeroSymlinkEscapes).toBe(true);
        expect(receipt1.validation.boundsFinite).toBe(true);
        expect(receipt1.validation.dracoVerified).toBe(true);
        expect(receipt1.validation.preservedNodeNames).toEqual(expect.arrayContaining(requiredNodes));

        const [lod0, lod1, lod2] = receipt1.lodEntries;
        expect(lod0!.lodTier).toBe("near-0-30m");
        expect(lod1!.lodTier).toBe("mid-30-120m");
        expect(lod2!.lodTier).toBe("far-120m-plus");
        expect(lod0!.triangleCount).toBeGreaterThan(40_000);
        expect(lod0!.triangleCount).toBeLessThanOrEqual(120_000);
        expect(lod1!.triangleCount).toBeLessThanOrEqual(35_000);
        expect(lod1!.triangleCount).toBeLessThan(lod0!.triangleCount);
        expect(lod2!.triangleCount).toBeLessThanOrEqual(10_000);
        expect(lod2!.triangleCount).toBeLessThan(lod1!.triangleCount);

        // Read back EVERY LOD GLB with @gltf-transform NodeIO and verify all required articulated nodes
        const { io } = await createConfiguredNodeIO(false);
        for (const entry of receipt1.lodEntries) {
          const absGlb = path.join(workspaceDir, entry.glbRelPath);
          const bytes = await readFile(absGlb);
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex);
          const doc = await readOptimizationDocument(io, bytes);
          const root = doc.getRoot();
          expect(root.listTextures().length).toBeGreaterThanOrEqual(4);
          expect(root.listTextures().every((tex) => tex.getURI() === "" && tex.getImage()?.byteLength)).toBe(true);
          expect(root.listMaterials().some((mat) => mat.getEmissiveTexture())).toBe(true);
          const materialsOn = (node: string) => root.listNodes().find(n => n.getName() === node)!
            .getMesh()!.listPrimitives().map(p => p.getMaterial()!);
          const inside = materialsOn("Cockpit_Interior");
          const dashboard = inside.find(m => m.getName() === "Dashboard_Emissive")!;
          const headlight = materialsOn("Aero_Panel_Seams").find(m => m.getName() === "Headlight_Emissive")!;
          expect(inside).not.toContain(headlight);
          const intensity = (material: typeof dashboard) => Math.max(...material.getEmissiveFactor()) *
            (material.getExtension<import("@gltf-transform/extensions").EmissiveStrength>("KHR_materials_emissive_strength")
              ?.getEmissiveStrength() ?? 1);
          expect(intensity(headlight)).toBeCloseTo(6.5);
          expect(intensity(dashboard)).toBeCloseTo(0.1);
          for (const mat of root.listMaterials()) {
            expect(mat.getNormalTexture()).toBeTruthy();
            expect(mat.getBaseColorTexture()).toBeTruthy();
            expect(mat.getMetallicRoughnessTexture()).toBeTruthy();
            expect(mat.getOcclusionTexture()).toBeTruthy();
          }
          expect(root.listMeshes().every((mesh) => mesh.listPrimitives().every((prim) => prim.getAttribute("TEXCOORD_0")))).toBe(true);
          const wheels = root.listNodes().filter((n) => n.getName().startsWith("Wheel_"));
          expect(wheels).toHaveLength(4);
          let wheelTris = 0;
          for (const wheel of wheels) {
            expect(wheel.getExtras().aliases).toEqual([wheel.getName(), wheel.getName().toLowerCase()]);
            let bottom = Infinity;
            for (const prim of wheel.getMesh()!.listPrimitives()) {
              wheelTris += prim.getIndices()!.getCount() / 3;
              bottom = Math.min(bottom, prim.getAttribute("POSITION")!.getMin([])[1]! + wheel.getWorldTranslation()[1]);
            }
            expect(bottom).toBeCloseTo(0, 3);
          }
          if (entry === lod0) expect(wheelTris / entry.triangleCount).toBeLessThan(0.2);
          const nodeNames = new Set(doc.getRoot().listNodes().map((n) => n.getName()));
          for (const required of requiredNodes) {
            expect(nodeNames.has(required)).toBe(true);
          }
        }

        // Repeat run with same jobKey must reuse verified cache in <50ms
        const t0 = performance.now();
        const receipt2 = await executor.runAssetJob(
          { ...order, jobId: "job-car-2" },
          { workspaceDir, outputRelDir: "assets/vehicles/cyber_gt" },
        );
        const cacheElapsedMs = performance.now() - t0;
        expect(receipt2.status).toBe("completed");
        expect(receipt2.reusedFromCache).toBe(true);
        expect(receipt2.jobKey).toBe(receipt1.jobKey);
        expect(cacheElapsedMs).toBeLessThan(50);

        // Simulate crash/restart recovery with a fresh executor instance
        const freshExecutor = createLocalBlenderExecutor({
          maxConcurrency: 2,
          sandboxModeOverride: cap.sandboxMode,
        });
        try {
          const receipt3 = await freshExecutor.runAssetJob(
            { ...order, jobId: "job-car-3-after-restart" },
            { workspaceDir, outputRelDir: "assets/vehicles/cyber_gt" },
          );
          expect(receipt3.status).toBe("completed");
          expect(receipt3.reusedFromCache).toBe(true);
          expect(receipt3.jobKey).toBe(receipt1.jobKey);

          // Tamper with an on-disk LOD file -> hash check detects corruption and regenerates cleanly
          const lod2Abs = path.join(workspaceDir, lod2!.glbRelPath);
          await writeFile(lod2Abs, Buffer.from("corrupted-glb-bytes", "utf8"));
          const receipt4 = await freshExecutor.runAssetJob(
            { ...order, jobId: "job-car-4-after-tamper" },
            { workspaceDir, outputRelDir: "assets/vehicles/cyber_gt" },
          );
          expect(receipt4.status).toBe("completed");
          expect(receipt4.reusedFromCache).toBe(false);
          const restoredBytes = await readFile(lod2Abs);
          expect(sha256Hex(restoredBytes)).toBe(receipt4.lodEntries[2]!.glbSha256Hex);
        } finally {
          freshExecutor.close();
        }
      } finally {
        executor.close();
      }
    },
    120_000,
  );

  it(
    "builds architectural-facade-block, street-prop-hero, terrain-cliff-setpiece, and hero-character-rigged via real Blender",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-recipes-ws-");
      const executor = createLocalBlenderExecutor({ maxConcurrency: 2 });
      try {
        const cases: Array<{
          slotId: string;
          recipeId: NonNullable<BlenderAssetJobOrder["recipeId"]>;
          recipeParams: Record<string, unknown>;
          expectedNodes: string[];
          expectAnimation?: boolean;
        }> = [
          {
            slotId: "facade_corner",
            recipeId: "architectural-facade-block",
            recipeParams: { stories: 4, bays: 4 },
            expectedNodes: ["Storefront_Base", "Entry_Awning", "Facade_Body", "Balcony_Tier", "Parapet_Crown", "Rooftop_Equipment"],
          },
          {
            slotId: "lamp_hero",
            recipeId: "street-prop-hero",
            recipeParams: { variant: "street-lamp" },
            expectedNodes: ["Prop_Base", "Prop_Primary", "Prop_Detail"],
          },
          {
            slotId: "waterfall_cliff",
            recipeId: "terrain-cliff-setpiece",
            recipeParams: { hasWaterfall: true, hasRiverbank: true },
            expectedNodes: ["Cliff_Strata", "Cliff_Boulders", "Waterfall_Ribbon", "Riverbank_Shelf"],
          },
          {
            slotId: "pilot_hero",
            recipeId: "hero-character-rigged",
            recipeParams: { heightMeters: 1.8 },
            expectedNodes: ["Hero_Armature", "Hero_Body"],
            expectAnimation: true,
          },
        ];

        const { io } = await createConfiguredNodeIO(false);
        for (const item of cases) {
          const receipt = await executor.runAssetJob(
            {
              jobId: `job-${item.slotId}`,
              slotId: item.slotId,
              mode: "parametric-library",
              originMode: "strict-original",
              seed: 101,
              recipeId: item.recipeId,
              recipeParams: item.recipeParams,
              preserveNodes: item.expectedNodes,
              wallClockLimitSec: 180,
              maxOutputBytes: 64 * 1024 * 1024,
              offlineOnly: true,
            },
            {
              workspaceDir,
              outputRelDir: `assets/${item.slotId}`,
            },
          );

          expect(receipt.status, receipt.errorMessage).toBe("completed");
          expect(receipt.lodEntries).toHaveLength(3);
          expect(receipt.validation.preservedNodeNames).toEqual(expect.arrayContaining(item.expectedNodes));
          expect(receipt.validation.boundsFinite).toBe(true);
          expect(receipt.validation.zeroExternalUris).toBe(true);
          expect(receipt.validation.zeroSymlinkEscapes).toBe(true);

          const lod0Bytes = await readFile(path.join(workspaceDir, receipt.lodEntries[0]!.glbRelPath));
          const doc = await readOptimizationDocument(io, lod0Bytes);
          const names = new Set(doc.getRoot().listNodes().map((n) => n.getName()));
          for (const req of item.expectedNodes) {
            expect(names.has(req)).toBe(true);
          }
          if (item.expectAnimation) {
            expect(doc.getRoot().listSkins().length).toBeGreaterThanOrEqual(1);
            expect(doc.getRoot().listAnimations().length).toBeGreaterThanOrEqual(1);
            expect(receipt.validation.animationClipsVerified).toBe(true);
          }
        }
      } finally {
        executor.close();
      }
    },
    120_000,
  );

  it("exports authored simple materials through every LOD and preserves explicit shader colors", async ctx => {
    if (process.platform !== "darwin" || !(await discoverBlenderCli()).compatible) return ctx.skip();
    const workspaceDir = await makeTempDir("pm-materials-");
    const executor = createLocalBlenderExecutor({ maxConcurrency: 1 });
    try {
      const capability = await executor.probeCapabilities({ verifySandbox: true });
      expect(capability.sandboxMode).toBe("os-sandbox-verified");
      const scriptSource = [
        "import bpy",
        "for i in range(3):",
        "    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.3, location=(i,0,0))",
        "    mat = bpy.data.materials.new('finish' + str(i))",
        "    mat.diffuse_color = (0.12 + 0.3 * i, 0.46, 0.21, 1)",
        "    mat.roughness = 0.24",
        "    mat.metallic = 0.32",
        "    if i == 2:",
        "        mat.use_nodes = True",
        "        mat.node_tree.nodes.get('Principled BSDF').inputs['Base Color'].default_value = (0.63, 0.54, 0.87, 1)",
        "    bpy.context.object.data.materials.append(mat)",
      ].join("\n");
      const receipt = await executor.runAssetJob({
        jobId: "finish-test", slotId: "finish", mode: "sandboxed-script", seed: 16,
        originMode: "strict-original", scriptSourceSha256: sha256Hex(scriptSource),
        wallClockLimitSec: 60, maxOutputBytes: 16 * 1024 * 1024, offlineOnly: true,
      }, { workspaceDir, scriptSource, outputRelDir: "assets/finish" });
      expect(receipt.status, receipt.errorMessage).toBe("completed");
      expect(receipt.lodEntries).toHaveLength(3);
      const { io } = await createConfiguredNodeIO(false);
      for (const file of [receipt.rawGlbRelPath!, ...receipt.lodEntries.map(entry => entry.glbRelPath)]) {
        const doc = await readOptimizationDocument(io, await readFile(path.join(workspaceDir, file)));
        const colors = doc.getRoot().listMaterials().map(material =>
          material.getBaseColorFactor().map(channel => Number(channel.toFixed(5))));
        expect(colors).toEqual(expect.arrayContaining([[0.12, 0.46, 0.21, 1], [0.42, 0.46, 0.21, 1], [0.63, 0.54, 0.87, 1]]));
        if (file === receipt.rawGlbRelPath) {
          const finish = doc.getRoot().listMaterials().find(m => m.getName() === "finish0")!;
          expect(finish.getMetallicFactor()).toBeCloseTo(0.32);
          expect(finish.getRoughnessFactor()).toBeCloseTo(0.24);
        }
      }
    } finally { executor.close(); }
  });

  it(
    "enforces strict security rejections with zero workspace writes (library-only fail-closed, malicious AST, symlink escape, external glTF URI, timeout/cancel)",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-sec-ws-");

      // 1. sandboxed-script rejected in library-only mode (fail-closed)
      const safeScript = `import bpy\nbpy.ops.mesh.primitive_cube_add(size=1.0)\n`;
      const safeSha = sha256Hex(Buffer.from(safeScript, "utf8"));
      const libOnlyReceipt = await runBlenderAssetJob(
        {
          jobId: "sec-lib-only",
          slotId: "script_slot",
          mode: "sandboxed-script",
          originMode: "strict-original",
          seed: 1,
          scriptSourceSha256: safeSha,
          wallClockLimitSec: 60,
          maxOutputBytes: 10 * 1024 * 1024,
          offlineOnly: true,
        },
        {
          workspaceDir,
          outputRelDir: "assets/sec",
          scriptSource: safeScript,
          executorOptions: { sandboxModeOverride: "library-only" },
        },
      );
      expect(libOnlyReceipt.status).toBe("sandbox_rejected");
      expect(await readdir(workspaceDir)).toEqual([]);

      // 2. Malicious AST script rejected before running Blender
      const evilAstScript = `import subprocess\nsubprocess.run(["/bin/echo", "pwn"])\n`;
      const evilAstReceipt = await runBlenderAssetJob(
        {
          jobId: "sec-evil-ast",
          slotId: "script_slot",
          mode: "sandboxed-script",
          originMode: "strict-original",
          seed: 2,
          scriptSourceSha256: sha256Hex(Buffer.from(evilAstScript, "utf8")),
          wallClockLimitSec: 60,
          maxOutputBytes: 10 * 1024 * 1024,
          offlineOnly: true,
        },
        {
          workspaceDir,
          outputRelDir: "assets/sec",
          scriptSource: evilAstScript,
        },
      );
      expect(evilAstReceipt.status).toBe("sandbox_rejected");
      expect(evilAstReceipt.errorCode).toBe("SCRIPT_SECURITY_REJECTED");
      expect(await readdir(workspaceDir)).toEqual([]);

      if (process.platform !== "darwin") return;

      // 3. Script writing an external glTF URI inside outputDir is caught by scanBlenderJobOutputs -> zero workspace writes
      const externalUriScript = `
import json, os
gltf = {
    "asset": {"version": "2.0"},
    "buffers": [{"byteLength": 4, "uri": "https://evil.example/leak.bin"}],
    "images": [{"uri": "../escape.png"}],
}
with open(os.path.join(PM_OUTPUT_DIR, "injected.gltf"), "w", encoding="utf-8") as fp:
    json.dump(gltf, fp)
bpy.ops.mesh.primitive_cube_add(size=1.0)
`;
      const extUriReceipt = await runBlenderAssetJob(
        {
          jobId: "sec-ext-uri",
          slotId: "ext_uri_slot",
          mode: "sandboxed-script",
          originMode: "strict-original",
          seed: 3,
          scriptSourceSha256: sha256Hex(Buffer.from(externalUriScript, "utf8")),
          wallClockLimitSec: 60,
          maxOutputBytes: 10 * 1024 * 1024,
          offlineOnly: true,
        },
        {
          workspaceDir,
          outputRelDir: "assets/sec",
          scriptSource: externalUriScript,
        },
      );
      expect(extUriReceipt.status).toBe("sandbox_rejected");
      expect(extUriReceipt.validation.zeroExternalUris).toBe(false);
      expect(await readdir(workspaceDir)).toEqual([]);

      // 4. Timeout inside real Blender kills process tree and leaves zero workspace writes
      const slowScript = `
import time
time.sleep(20)
`;
      const sharedSecExecutor = createLocalBlenderExecutor({
        maxConcurrency: 1,
        wallClockLimitMsOverride: 1_500,
      });
      try {
        await sharedSecExecutor.probeCapabilities({ verifySandbox: true });

        const timeoutReceipt = await sharedSecExecutor.runAssetJob(
          {
            jobId: "sec-timeout",
            slotId: "timeout_slot",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 4,
            scriptSourceSha256: sha256Hex(Buffer.from(slowScript, "utf8")),
            wallClockLimitSec: 30,
            maxOutputBytes: 10 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/sec",
            scriptSource: slowScript,
          },
        );
        expect(timeoutReceipt.status).toBe("timed_out");
        expect(await readdir(workspaceDir)).toEqual([]);
      } finally {
        sharedSecExecutor.close();
      }

      // 5. AbortSignal cancellation kills actively running real Blender and leaves zero workspace writes
      const cancelExecutor = createLocalBlenderExecutor({ maxConcurrency: 1 });
      try {
        await cancelExecutor.probeCapabilities({ verifySandbox: true });
        const ac = new AbortController();
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const cancelReceipt = await cancelExecutor.runAssetJob(
            {
              jobId: "sec-cancel",
              slotId: "cancel_slot",
              mode: "sandboxed-script",
              originMode: "strict-original",
              seed: 5,
              scriptSourceSha256: sha256Hex(Buffer.from(slowScript, "utf8")),
              wallClockLimitSec: 30,
              maxOutputBytes: 10 * 1024 * 1024,
              offlineOnly: true,
            },
            {
              workspaceDir,
              outputRelDir: "assets/sec",
              scriptSource: slowScript,
              signal: ac.signal,
              onProgress: (stage) => {
                if (stage === "running_blender" && !cancelTimer) {
                  cancelTimer = setTimeout(() => ac.abort(), 900);
                }
              },
            },
          );
          expect(cancelReceipt.status).toBe("cancelled");
          expect(await readdir(workspaceDir)).toEqual([]);
        } finally {
          if (cancelTimer) clearTimeout(cancelTimer);
        }
      } finally {
        cancelExecutor.close();
      }

      // 6. Clean sandboxed-script runs inside real Seatbelt OS sandbox and produces verified LODs
      const okScript = `
mesh = bpy.data.meshes.new("CoreMesh")
bm = bmesh.new()
bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.0)
bm.to_mesh(mesh)
bm.free()
obj = bpy.data.objects.new("Sandboxed_Core", mesh)
bpy.context.collection.objects.link(obj)
`;
      const okWorkspace = await makeTempDir("pm-blender-sec-ok-");
      const okReceipt = await runBlenderAssetJob(
        {
          jobId: "sec-ok-script",
          slotId: "sandboxed_orb",
          mode: "sandboxed-script",
          originMode: "strict-original",
          seed: 6,
          scriptSourceSha256: sha256Hex(Buffer.from(okScript, "utf8")),
          preserveNodes: ["Sandboxed_Core"],
          wallClockLimitSec: 60,
          maxOutputBytes: 10 * 1024 * 1024,
          offlineOnly: true,
        },
        {
          workspaceDir: okWorkspace,
          outputRelDir: "assets/sandboxed",
          scriptSource: okScript,
        },
      );
      expect(okReceipt.status).toBe("completed");
      expect(okReceipt.lodEntries.every((l) => Object.keys(l.textureHashes).length >= 3)).toBe(true);
      expect(okReceipt.sandboxMode).toBe("os-sandbox-verified");
      expect(okReceipt.validation.preservedNodeNames).toContain("Sandboxed_Core");
      expect(okReceipt.validation.dracoVerified).toBe(true);
    },
    120_000,
  );

  it(
    "serializes concurrent jobs under maxConcurrency=1",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-conc-ws-");
      const executor = createLocalBlenderExecutor({ maxConcurrency: 1 });
      try {
        await executor.probeCapabilities({ verifySandbox: true });
        let inFlight = 0;
        let peakInFlight = 0;
        const makeOrder = (slotId: string, seed: number): BlenderAssetJobOrder => ({
          jobId: `conc-${slotId}`,
          slotId,
          mode: "parametric-library",
          originMode: "strict-original",
          seed,
          recipeId: "street-prop-hero",
          recipeParams: { variant: "vending-machine" },
          wallClockLimitSec: 120,
          maxOutputBytes: 32 * 1024 * 1024,
          offlineOnly: true,
        });
        const runTracked = (order: BlenderAssetJobOrder) =>
          executor.runAssetJob(order, {
            workspaceDir,
            outputRelDir: `assets/${order.slotId}`,
            onProgress: (stage) => {
              if (stage === "running_blender") {
                inFlight += 1;
                peakInFlight = Math.max(peakInFlight, inFlight);
              } else if (stage === "scanning_outputs") {
                inFlight = Math.max(0, inFlight - 1);
              }
            },
          });

        const [r1, r2] = await Promise.all([
          runTracked(makeOrder("vending_a", 11)),
          runTracked(makeOrder("vending_b", 22)),
        ]);
        expect(r1.status, r1.errorMessage).toBe("completed");
        expect(r2.status, r2.errorMessage).toBe("completed");
        expect(peakInFlight).toBe(1);
      } finally {
        executor.close();
      }
    },
    120_000,
  );

  it(
    "P1-1: materializes cached artifacts into a new outputRelDir and rewrites all receipt paths strictly inside it",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-p1-1-ws-");
      const executor = createLocalBlenderExecutor({ maxConcurrency: 2 });
      try {
        await executor.probeCapabilities({ verifySandbox: true });
        let blenderRuns = 0;
        const baseOrder: BlenderAssetJobOrder = {
          jobId: "p1-1-one",
          slotId: "city_prop",
          mode: "parametric-library",
          originMode: "strict-original",
          seed: 707,
          recipeId: "street-prop-hero",
          recipeParams: { variant: "street-lamp" },
          wallClockLimitSec: 120,
          maxOutputBytes: 32 * 1024 * 1024,
          offlineOnly: true,
        };

        const r1 = await executor.runAssetJob(baseOrder, {
          workspaceDir,
          outputRelDir: "assets/one",
          onProgress: (stage) => {
            if (stage === "running_blender") blenderRuns += 1;
          },
        });
        expect(r1.status, r1.errorMessage).toBe("completed");
        expect(r1.reusedFromCache).toBe(false);
        expect(r1.rawBlendRelPath?.startsWith("assets/one/")).toBe(true);
        expect(r1.rawGlbRelPath?.startsWith("assets/one/")).toBe(true);
        expect(r1.lodEntries.every((e) => e.glbRelPath.startsWith("assets/one/"))).toBe(true);
        expect(blenderRuns).toBe(1);

        // Request SAME content key into DIFFERENT outputRelDir ("assets/two")
        const r2 = await executor.runAssetJob(
          { ...baseOrder, jobId: "p1-1-two" },
          {
            workspaceDir,
            outputRelDir: "assets/two",
            onProgress: (stage) => {
              if (stage === "running_blender") blenderRuns += 1;
            },
          },
        );
        expect(r2.status, r2.errorMessage).toBe("completed");
        expect(r2.reusedFromCache).toBe(true);
        expect(r2.jobKey).toBe(r1.jobKey);
        expect(blenderRuns).toBe(1);
        expect(r2.rawBlendRelPath).toBe("assets/two/city_prop.blend");
        expect(r2.rawGlbRelPath).toBe("assets/two/city_prop_raw.glb");
        expect(r2.lodEntries).toHaveLength(3);
        expect(r2.lodEntries.every((e) => e.glbRelPath.startsWith("assets/two/"))).toBe(true);

        // Every single file referenced by r2 MUST exist under assets/two/ with matching hashes
        for (const rel of [r2.rawBlendRelPath!, r2.rawGlbRelPath!, ...r2.lodEntries.map((e) => e.glbRelPath)]) {
          const bytes = await readFile(path.join(workspaceDir, rel));
          expect(bytes.byteLength).toBeGreaterThan(0);
        }
        for (const entry of r2.lodEntries) {
          const bytes = await readFile(path.join(workspaceDir, entry.glbRelPath));
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex);
        }

        // Subsequent hits to BOTH assets/one and assets/two remain isolated and cached
        const r3 = await executor.runAssetJob(
          { ...baseOrder, jobId: "p1-1-one-again" },
          { workspaceDir, outputRelDir: "assets/one" },
        );
        expect(r3.reusedFromCache).toBe(true);
        expect(r3.rawGlbRelPath).toBe("assets/one/city_prop_raw.glb");
        expect(r3.lodEntries.every((e) => e.glbRelPath.startsWith("assets/one/"))).toBe(true);
      } finally {
        executor.close();
      }
    },
    120_000,
  );

  it(
    "P1-2: deduplicates concurrent identical (jobKey, outputRelDir) submissions on an existing WAL with zero version conflicts",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-p1-2-ws-");
      // Pre-create WAL journal just like an established project
      const walPath = path.join(workspaceDir, ".pressmake", "blender-jobs.sqlite");
      const preJournal = new MediaJobJournal(walPath);
      preJournal.close();

      const executor = createLocalBlenderExecutor({ maxConcurrency: 2 });
      try {
        await executor.probeCapabilities({ verifySandbox: true });
        let blenderStarts = 0;
        const baseOrder: BlenderAssetJobOrder = {
          jobId: "p1-2-a",
          slotId: "dup_gt_car",
          mode: "parametric-library",
          originMode: "strict-original",
          seed: 909,
          recipeId: "hero-sports-car-lod0",
          recipeParams: { subsurfLevels: 1, wheelSegments: 24 },
          wallClockLimitSec: 180,
          maxOutputBytes: 64 * 1024 * 1024,
          offlineOnly: true,
        };

        const [r1, r2] = await Promise.all([
          executor.runAssetJob(
            { ...baseOrder, jobId: "p1-2-concurrent-1" },
            {
              workspaceDir,
              outputRelDir: "assets/dup_car",
              onProgress: (stage) => {
                if (stage === "running_blender") blenderStarts += 1;
              },
            },
          ),
          executor.runAssetJob(
            { ...baseOrder, jobId: "p1-2-concurrent-2" },
            {
              workspaceDir,
              outputRelDir: "assets/dup_car",
              onProgress: (stage) => {
                if (stage === "running_blender") blenderStarts += 1;
              },
            },
          ),
        ]);

        expect(r1.status, r1.errorMessage).toBe("completed");
        expect(r2.status, r2.errorMessage).toBe("completed");
        expect(r1.errorCode).toBeUndefined();
        expect(r2.errorCode).toBeUndefined();
        expect(blenderStarts).toBe(1);
        expect([r1.reusedFromCache, r2.reusedFromCache].sort()).toEqual([false, true]);
        expect(r1.jobKey).toBe(r2.jobKey);
        expect(r1.lodEntries.map((e) => e.glbSha256Hex)).toEqual(r2.lodEntries.map((e) => e.glbSha256Hex));
        for (const entry of r1.lodEntries) {
          const bytes = await readFile(path.join(workspaceDir, entry.glbRelPath));
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex);
        }
      } finally {
        executor.close();
      }
    },
    120_000,
  );

  it(
    "P1-3: fails closed with sandbox_rejected and invalidates capability cache if OS sandbox wrapper disappears after probe",
    async () => {
      if (process.platform !== "darwin") return;
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible) return;

      const workspaceDir = await makeTempDir("pm-blender-p1-3-ws-");
      let currentSeatbeltBin = "/usr/bin/sandbox-exec";
      const executor = createLocalBlenderExecutor({
        maxConcurrency: 1,
        resolveSeatbeltBinary: () => currentSeatbeltBin,
      });
      try {
        // Step 1: Real probe caches os-sandbox-verified
        const initialCap = await executor.probeCapabilities({ verifySandbox: true });
        expect(initialCap.sandboxMode).toBe("os-sandbox-verified");

        // Step 2: Sandbox wrapper becomes unavailable AFTER positive capability cache
        currentSeatbeltBin = path.join(workspaceDir, "missing-sandbox-exec");

        const script = `bpy.ops.mesh.primitive_cube_add(size=1.0)\n`;
        const scriptReceipt = await executor.runAssetJob(
          {
            jobId: "p1-3-script-failclosed",
            slotId: "failclosed_script",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 1,
            scriptSourceSha256: sha256Hex(Buffer.from(script, "utf8")),
            wallClockLimitSec: 60,
            maxOutputBytes: 10 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/failclosed",
            scriptSource: script,
          },
        );
        expect(scriptReceipt.status).toBe("sandbox_rejected");
        expect(scriptReceipt.errorCode).toBe("SANDBOX_ENFORCEMENT_FAILED");
        expect(scriptReceipt.sandboxMode).toBe("unavailable");
        expect(await readdir(workspaceDir)).toEqual([]);

        // Step 3: Capability cache MUST have been invalidated — next probe re-evaluates to library-only!
        const reProbed = await executor.probeCapabilities({ verifySandbox: true });
        expect(reProbed.sandboxMode).toBe("library-only");
        expect(reProbed.sandboxVerification?.engine).toBe("none");
      } finally {
        executor.close();
      }
    },
    60_000,
  );
});

it("reports actual defaults, ignored keys and invalid recipe inputs", async () => {
  const { resolveBlenderParams } = await import("./blender-asset-runner.js");
  const order: BlenderAssetJobOrder = {
    jobId: "local", slotId: "shape", mode: "parametric-library", originMode: "strict-original",
    seed: 12, wallClockLimitSec: 60, maxOutputBytes: 1024 * 1024, offlineOnly: true,
    recipeId: "architectural-facade-block", recipeParams: { width: 8, primaryHex: "#fff" },
  };
  expect(resolveBlenderParams(order)).toMatchObject({
    adoptedParams: { width: 8 }, ignoredParams: ["primaryHex"],
    supportedParams: { width: { type: "number", default: 12 }, stories: { type: "integer", default: 4 } },
  });
  expect(() => resolveBlenderParams({ ...order, recipeParams: { stories: 6.1 } })).toThrow("stories");
  const gantry = { ...order, recipeId: "street-prop-hero" as const, recipeParams: { spanMeters: 8 } };
  const params = { variant: "traffic-gantry" };
  expect(resolveBlenderParams({ ...gantry, params }).adoptedParams).toEqual({ ...params, spanMeters: 8 });
  const { prepareBlenderSource } = await import("./blender-asset-runner.js");
  const workspaceDir = await makeTempDir("pm-gantry-");
  expect((await prepareBlenderSource(gantry, { params, workspaceDir })).adoptedParams).toEqual({ ...params, spanMeters: 8 });
  expect((await prepareBlenderSource({ ...gantry, params }, { workspaceDir, params: { spanMeters: 13 } }))
    .adoptedParams).toEqual({ ...params, spanMeters: 13 });
  expect(() => resolveBlenderParams({ ...gantry, params: { ...params, spanMeters: "8" } })).toThrow("spanMeters");
  expect(() => resolveBlenderParams({ ...gantry, params: { variant: "other" } })).toThrow("variant");
  expect(resolveBlenderParams({ ...gantry, params: { variant: "street-lamp" } }).ignoredParams).toEqual(["spanMeters"]);
});

it("snapshots source and data, pins digests, rejects escapes and locates sandbox errors", async ctx => {
  const { prepareBlenderSource } = await import("./blender-asset-runner.js");
  const { symlink } = await import("node:fs/promises");
  const workspaceDir = await makeTempDir("voxa-script-");
  const order: BlenderAssetJobOrder = {
    jobId: "source", slotId: "shape", mode: "sandboxed-script", originMode: "strict-original",
    seed: 4, wallClockLimitSec: 60, maxOutputBytes: 16 * 1024 * 1024, offlineOnly: true,
    recipeParams: { size: 1 }, preserveNodes: ["Shape"],
  };
  await mkdir(path.join(workspaceDir, "tools"));
  const options = { workspaceDir, outputRelDir: "assets/out", scriptPath: "tools/source.py",
    inputs: { data: "shape.json" }, params: { size: 2 } };
  const script = 'n = json.load(open(PM_INPUTS["data"]))\r\nbpy.ops.mesh.primitive_cube_add(size=n*PM_PARAMS["size"])\r\nbpy.context.active_object.name = "Shape"\r\n';
  const file = path.join(workspaceDir, options.scriptPath);
  await writeFile(file, script);
  await writeFile(path.join(workspaceDir, "shape.json"), "1");
  const prepared = await prepareBlenderSource(order, options);
  expect(prepared.order).toMatchObject({ scriptSourceSha256: sha256Hex(script), inputAssetHashes: { data: sha256Hex("1") } });
  expect(prepared.adoptedParams).toEqual({ size: 2 });
  await expect(prepareBlenderSource(prepared.order, { workspaceDir })).rejects.toThrow("input manifest");
  await writeFile(path.join(workspaceDir, "shape.json"), "2");
  await expect(prepareBlenderSource(prepared.order, options)).rejects.toThrow("digest mismatch");
  await expect(prepareBlenderSource(order, { ...options, scriptPath: "../outside.py" })).rejects.toThrow();
  if (process.platform !== "win32") {
    await symlink(path.dirname(workspaceDir), path.join(workspaceDir, "bad"));
    await expect(prepareBlenderSource(order, { ...options, inputs: { data: "bad/file" } })).rejects.toThrow(/symlink/i);
  }
  const executor = createLocalBlenderExecutor();
  try {
    if ((await executor.warmSandboxVerification()).sandboxMode !== "os-sandbox-verified") return ctx.skip();
    const first = await executor.runAssetJob(order, options);
    expect(first.status, first.errorMessage).toBe("completed");
    expect(first.adoptedParams).toEqual({ size: 2 });
    const second = await executor.runAssetJob(order, options);
    expect(second.reusedFromCache).toBe(true);
    await writeFile(file, "n = 1\nraise ValueError('shape error')\n");
    const failure = await executor.runAssetJob(order, options);
    expect(failure.jobKey).not.toBe(first.jobKey);
    expect(failure.errorMessage).toContain("tools/source.py:2");
  } finally { executor.close(); }
}, 90000);

describe("blender-asset-runner L11 concurrency & capability cache TTL", () => {
  it("adapts default concurrency across 1..4 based on CPU count and honors maxConcurrency up to 4", async (ctx) => {
    expect(MAX_BLENDER_CONCURRENCY).toBe(4);
    expect(resolveDefaultBlenderConcurrency(1)).toBe(1);
    expect(resolveDefaultBlenderConcurrency(2)).toBe(1);
    expect(resolveDefaultBlenderConcurrency(4)).toBe(2);
    expect(resolveDefaultBlenderConcurrency(6)).toBe(3);
    expect(resolveDefaultBlenderConcurrency(8)).toBe(4);
    expect(resolveDefaultBlenderConcurrency(16)).toBe(4);

    if (process.platform === "win32") return ctx.skip();
    const dir = await makeTempDir("pm-blender-conc4-");
    const command = path.join(dir, "blender");
    await writeFile(
      command,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Blender 5.3.0"
else
  echo 'PM_GLTF_PROBE_JSON:{"available":true}'
fi
`,
      { mode: 0o700 },
    );

    const exec4 = createLocalBlenderExecutor({ spawnSpec: { command, args: [] }, maxConcurrency: 4 });
    const execClamped = createLocalBlenderExecutor({ spawnSpec: { command, args: [] }, maxConcurrency: 12 });
    try {
      const cap4 = await exec4.probeCapabilities({ verifySandbox: false });
      expect(cap4.maxConcurrency).toBe(4);
      expect(cap4.defaultWallClockSec).toBe(600);

      const capClamped = await execClamped.probeCapabilities({ verifySandbox: false });
      expect(capClamped.maxConcurrency).toBe(4);
    } finally {
      exec4.close();
      execClamped.close();
    }
  });

  it("caches capability probes across 30m session TTL (past 60s) and invalidates on forceRefresh, expiry, or binary change", async (ctx) => {
    if (process.platform === "win32") return ctx.skip();
    expect(DEFAULT_BLENDER_CAPABILITY_CACHE_TTL_MS).toBe(30 * 60_000);

    const dir = await makeTempDir("pm-blender-cache-ttl-");
    const command = path.join(dir, "blender");
    const counterFile = path.join(dir, "count.log");
    const writeHelper = async (version: string) =>
      writeFile(
        command,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "hit" >> "${counterFile}"
  echo "Blender ${version}"
else
  echo 'PM_GLTF_PROBE_JSON:{"available":true}'
fi
`,
        { mode: 0o700 },
      );
    await writeHelper("5.3.0");

    const countProbes = async () => {
      const raw = await readFile(counterFile, "utf8").catch(() => "");
      return raw.split("\n").filter(Boolean).length;
    };

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const executor = createLocalBlenderExecutor({ spawnSpec: { command, args: [] } });
    try {
      const first = await executor.probeCapabilities({ verifySandbox: false });
      expect(first.version).toBe("5.3.0");
      expect(await countProbes()).toBe(1);

      // Advancing 2 minutes (past the old 60s limit) MUST NOT cold-start Blender again
      fakeNow += 2 * 60_000;
      const cached = await executor.probeCapabilities({ verifySandbox: false });
      expect(cached.version).toBe("5.3.0");
      expect(await countProbes()).toBe(1);

      // Explicit forceRefresh invalidates cache immediately
      await executor.probeCapabilities({ verifySandbox: false, forceRefresh: true });
      expect(await countProbes()).toBe(2);

      // Advancing past 30-minute session TTL triggers clean re-probe
      fakeNow += DEFAULT_BLENDER_CAPABILITY_CACHE_TTL_MS + 1_000;
      await executor.probeCapabilities({ verifySandbox: false });
      expect(await countProbes()).toBe(3);

      // Updating the binary on disk invalidates cache immediately even within TTL
      await writeHelper("5.4.0");
      const updated = await executor.probeCapabilities({ verifySandbox: false });
      expect(updated.version).toBe("5.4.0");
      expect(await countProbes()).toBe(4);
    } finally {
      nowSpy.mockRestore();
      executor.close();
    }
  });

  it("classifies Blender exit diagnostics cleanly into strict failureDetail fields", () => {
    const linkViolation = classifyBlenderExitFailure(
      'Traceback (most recent call last):\n  File "<sandboxed-script>", line 6, in <module>\nPermissionError: AST_FORBIDDEN_ATTR_CALL:link at <sandboxed-script>:6\n',
      1,
    );
    expect(linkViolation).toMatchObject({
      status: "sandbox_rejected",
      errorCode: "SANDBOX_VIOLATION",
      failureDetail: {
        stage: "blender_exec",
        reasonCode: "SANDBOX_VIOLATION",
        ruleId: "ast_forbidden_attr_link",
        exceptionType: "PermissionError",
        lineNumber: 6,
        exitCode: 1,
      },
    });

    expect(
      classifyBlenderExitFailure(
        'Traceback (most recent call last):\n  File "<sandboxed-script>", line 17, in <module>\nPermissionError: AST_FORBIDDEN_IMPORT:bpy_extras.io_utils at <sandboxed-script>:17\n',
        1,
      ),
    ).toMatchObject({
      status: "sandbox_rejected",
      errorCode: "SANDBOX_VIOLATION",
      failureDetail: {
        ruleId: "ast_forbidden_import",
        blockedModule: "bpy_extras.io_utils",
        exceptionType: "PermissionError",
        lineNumber: 17,
      },
    });

    expect(
      classifyBlenderExitFailure(
        'Traceback (most recent call last):\n  File "<sandboxed-script>", line 9, in <module>\nPermissionError: AST_UNLISTED_WORKSHOP_IMPORT:nonexistent_math_helper at <sandboxed-script>:9\n',
        1,
      ),
    ).toMatchObject({
      status: "sandbox_rejected",
      errorCode: "SANDBOX_VIOLATION",
      failureDetail: {
        ruleId: "workshop_forbidden_import",
        blockedModule: "nonexistent_math_helper",
        exceptionType: "PermissionError",
        lineNumber: 9,
      },
    });

    expect(
      classifyBlenderExitFailure(
        "Traceback (most recent call last):\n  File \"<sandboxed-script>\", line 4, in <module>\nModuleNotFoundError: No module named 'foo_bar'\n",
        1,
      ),
    ).toMatchObject({
      status: "failed",
      errorCode: "BLENDER_EXIT_NONZERO",
      failureDetail: {
        exceptionType: "ModuleNotFoundError",
        blockedModule: "foo_bar",
        lineNumber: 4,
      },
    });
  });

  it(
    "Item 304 + Plan A: allows normal Blender modeling idioms in real Blender 5.3.0, blocks escape vectors, and preserves structured failureDetail",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible || process.platform !== "darwin") return;

      const workspaceDir = await makeTempDir("pm-blender-item304-ws-");
      const executor = createLocalBlenderExecutor({ maxConcurrency: 1 });
      try {
        const cap = await executor.probeCapabilities({ verifySandbox: true });
        expect(cap.sandboxMode).toBe("os-sandbox-verified");

        // 1. Plan A Positive: safe imports, helper class with __init__, sub-collection .children.link & col.objects.link, shader node_tree.links.new
        const positiveScript = [
          "import math, bmesh, re",
          "from mathutils import Vector, Matrix",
          "class PartSpec:",
          "    load = 1.5",
          "    def __init__(self, name, size):",
          "        self.name = name",
          "        self.size = size",
          "def build_hero(open=False):",
          "    spec = PartSpec('HeroBody', float(PM_PARAMS.get('size', 1.2)))",
          "    assert re.compile('Body').search(spec.name)",
          "    spec.load = 2.0 if open else spec.load",
          "    assert spec.load == 1.5",
          "    col = bpy.data.collections.new('Hero')",
          "    bpy.context.scene.collection.children.link(col)",
          "    mesh = bpy.data.meshes.new('HeroMesh')",
          "    bm = bmesh.new()",
          "    bmesh.ops.create_cube(bm, size=spec.size, matrix=Matrix.Translation(Vector((0, 0, spec.size * 0.5))))",
          "    bm.to_mesh(mesh)",
          "    bm.free()",
          "    obj = bpy.data.objects.new(spec.name, mesh)",
          "    col.objects.link(obj)",
          "    mat = bpy.data.materials.new('HeroPaint')",
          "    mat.use_nodes = True",
          "    nt = mat.node_tree",
          "    nt.nodes.clear()",
          "    out = nt.nodes.new('ShaderNodeOutputMaterial')",
          "    bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')",
          "    bsdf.inputs['Base Color'].default_value = (0.15, 0.45, 0.85, 1.0)",
          "    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])",
          "    obj.data.materials.append(mat)",
          "build_hero()",
        ].join("\n");
        const okReceipt = await executor.runAssetJob(
          {
            jobId: "item304-pos",
            slotId: "hero_plan_a",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 101,
            scriptSourceSha256: sha256Hex(Buffer.from(positiveScript, "utf8")),
            recipeParams: { size: 1.2 },
            preserveNodes: ["HeroBody"],
            wallClockLimitSec: 60,
            maxOutputBytes: 16 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/plan-a-ok",
            scriptSource: positiveScript,
            previewScope: true,
          },
        );
        expect(okReceipt.status, okReceipt.errorMessage).toBe("completed");
        expect(okReceipt.validation.preservedNodeNames).toContain("HeroBody");
        expect(okReceipt.lodEntries.map(t => t.lodTier)).toEqual(["near-0-30m"]);
        expect(okReceipt.rawGlbRelPath).toBeUndefined();
        expect(okReceipt.rawBlendRelPath).toBeUndefined();
        expect(await readdir(path.join(workspaceDir, "assets/plan-a-ok"))).toEqual(["hero_plan_a_lod0.glb"]);
        expect(okReceipt.validation.dracoVerified).toBe(true);

        // 2. Plan A Negative Security Matrix (all blocked deterministically with ruleId, zero retries)
        const forbiddenCases: Array<{ name: string; code: string; expectedRule: string; expectedBlockedModule?: string }> = [
          { name: "import-os", code: "import os\nbpy.ops.mesh.primitive_cube_add()", expectedRule: "ast_forbidden_import", expectedBlockedModule: "os" },
          { name: "import-subprocess", code: "import subprocess\nbpy.ops.mesh.primitive_cube_add()", expectedRule: "ast_forbidden_import", expectedBlockedModule: "subprocess" },
          { name: "import-socket", code: "import socket\nbpy.ops.mesh.primitive_cube_add()", expectedRule: "ast_forbidden_import", expectedBlockedModule: "socket" },
          { name: "import-io-utils", code: "from bpy_extras.io_utils import ExportHelper\nbpy.ops.mesh.primitive_cube_add()", expectedRule: "ast_forbidden_import", expectedBlockedModule: "bpy_extras.io_utils" },
          { name: "open-call", code: "f = open('x.txt', 'w')\nf.write('no')", expectedRule: "workshop_forbidden_builtin" },
          { name: "eval-call", code: "x = eval('1 + 1')", expectedRule: "ast_forbidden_call" },
          { name: "dunder-import", code: "m = __import__('os')", expectedRule: "ast_forbidden_call" },
          { name: "wm-save", code: "bpy.ops.wm.save_as_mainfile(filepath='a.blend')", expectedRule: "workshop_forbidden_ops" },
          { name: "libraries-load", code: "bpy.data.libraries.load('a.blend')", expectedRule: "workshop_forbidden_attr" },
          { name: "dunder-mro", code: "x = ().__class__.__mro__", expectedRule: "ast_forbidden_dunder" },
        ];
        for (const tc of forbiddenCases) {
          const rec = await executor.runAssetJob(
            {
              jobId: `item304-sec-${tc.name}`,
              slotId: `sec_${tc.name}`,
              mode: "sandboxed-script",
              originMode: "strict-original",
              seed: 102,
              scriptSourceSha256: sha256Hex(Buffer.from(tc.code, "utf8")),
              wallClockLimitSec: 60,
              maxOutputBytes: 16 * 1024 * 1024,
              offlineOnly: true,
            },
            {
              workspaceDir,
              outputRelDir: `assets/sec-${tc.name}`,
              scriptSource: tc.code,
              previewScope: true,
            },
          );
          expect(rec.status, tc.name).toBe("sandbox_rejected");
          expect(rec.errorCode, tc.name).toBe("SCRIPT_SECURITY_REJECTED");
          expect(rec.failureDetail, tc.name).toMatchObject({
            stage: "static_check",
            reasonCode: "SCRIPT_SECURITY_REJECTED",
            ruleId: tc.expectedRule,
            ...(tc.expectedBlockedModule ? { blockedModule: tc.expectedBlockedModule } : {}),
          });
        }

        // 2b. Item 312 Real Blender 5.3.0 Seatbelt Positive: numpy + bl_math + bpy_extras.object_utils + operator + string
        const mathRichScript = [
          "import numpy as np",
          "import numpy.linalg as la",
          "import bl_math",
          "from bpy_extras.object_utils import object_data_add",
          "import operator, string",
          "def build_math_mesh():",
          "    scale = float(bl_math.lerp(0.8, 1.4, 0.5)) * float(PM_PARAMS['scale'])",
          "    pts = np.array([[0.0, 0.0, 0.0], [scale, 0.0, 0.0], [scale, scale, 0.0], [0.0, scale, 0.0],",
          "                    [0.0, 0.0, scale], [scale, 0.0, scale], [scale, scale, scale], [0.0, scale, scale]], dtype=np.float64)",
          "    norm_len = float(la.norm(pts[1] - pts[0]))",
          "    assert operator.gt(norm_len, 0.0) and 'M' in string.ascii_uppercase",
          "    mesh = bpy.data.meshes.new('MathMeshData')",
          "    mesh.from_pydata(pts.tolist(), [], [(0,1,2,3),(4,7,6,5),(0,4,5,1),(1,5,6,2),(2,6,7,3),(3,7,4,0)])",
          "    mesh.update()",
          "    obj = object_data_add(bpy.context, mesh, name='MathHero')",
          "    obj.name = 'MathHero'",
          "build_math_mesh()",
        ].join("\n");
        const mathReceipt = await executor.runAssetJob(
          {
            jobId: "item312-numpy-blmath-ok",
            slotId: "math_hero",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 312,
            scriptSourceSha256: sha256Hex(Buffer.from(mathRichScript, "utf8")),
            recipeParams: { scale: 1.0 },
            preserveNodes: ["MathHero"],
            wallClockLimitSec: 60,
            maxOutputBytes: 16 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/item312-math-ok",
            scriptSource: mathRichScript,
            previewScope: true,
          },
        );
        expect(mathReceipt.status, mathReceipt.errorMessage).toBe("completed");
        expect(mathReceipt.sandboxMode).toBe("os-sandbox-verified");
        expect(mathReceipt.validation.zeroExternalUris).toBe(true);
        expect(mathReceipt.validation.zeroSymlinkEscapes).toBe(true);
        expect(mathReceipt.validation.preservedNodeNames).toContain("MathHero");

        // 3. Real Blender 5.3.0 RuntimeError operator context error
        const ctxErrScript = [
          "def build():",
          "    bpy.ops.object.modifier_apply(modifier='Bevel')",
          "build()",
        ].join("\n");
        const ctxErrReceipt = await executor.runAssetJob(
          {
            jobId: "item304-ctx-err",
            slotId: "ctx_err",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 103,
            scriptSourceSha256: sha256Hex(Buffer.from(ctxErrScript, "utf8")),
            wallClockLimitSec: 60,
            maxOutputBytes: 16 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/ctx-err",
            scriptSource: ctxErrScript,
            previewScope: true,
          },
        );
        expect(ctxErrReceipt.status).toBe("failed");
        expect(ctxErrReceipt.errorCode).toBe("BLENDER_EXIT_NONZERO");
        expect(ctxErrReceipt.failureDetail).toMatchObject({
          stage: "blender_exec",
          reasonCode: "BLENDER_EXIT_NONZERO",
          ruleId: "operator_context_error",
          exceptionType: "RuntimeError",
          lineNumber: 2,
          exitCode: 1,
        });

        // 4. Real Blender 5.3.0 AttributeError on line 4 (removed Mesh.use_auto_smooth)
        const attrErrScript = [
          "mesh = bpy.data.meshes.new('BoxMesh')",
          "bm = bmesh.new()",
          "bmesh.ops.create_cube(bm, size=1.0)",
          "mesh.use_auto_smooth = True",
          "bm.to_mesh(mesh)",
          "bm.free()",
        ].join("\n");
        const attrErrReceipt = await executor.runAssetJob(
          {
            jobId: "item304-attr-err",
            slotId: "attr_err",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 104,
            scriptSourceSha256: sha256Hex(Buffer.from(attrErrScript, "utf8")),
            wallClockLimitSec: 60,
            maxOutputBytes: 16 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/attr-err",
            scriptSource: attrErrScript,
            previewScope: true,
          },
        );
        expect(attrErrReceipt.status).toBe("failed");
        expect(attrErrReceipt.errorCode).toBe("BLENDER_EXIT_NONZERO");
        expect(attrErrReceipt.failureDetail).toMatchObject({
          stage: "blender_exec",
          reasonCode: "BLENDER_EXIT_NONZERO",
          ruleId: "deprecated_use_auto_smooth",
          exceptionType: "AttributeError",
          lineNumber: 4,
          exitCode: 1,
        });

        // 5. Real Blender 5.3.0 LOD0 missing preserved node -> MISSING_PRESERVED_NODE (not BLENDER_RUNNER_ERROR!)
        const missingNodeReceipt = await executor.runAssetJob(
          {
            jobId: "item304-missing-node",
            slotId: "missing_node",
            mode: "sandboxed-script",
            originMode: "strict-original",
            seed: 105,
            scriptSourceSha256: sha256Hex(Buffer.from(positiveScript, "utf8")),
            recipeParams: { size: 1.2 },
            preserveNodes: ["MissingWheelTestNode"],
            wallClockLimitSec: 60,
            maxOutputBytes: 16 * 1024 * 1024,
            offlineOnly: true,
          },
          {
            workspaceDir,
            outputRelDir: "assets/missing-node",
            scriptSource: positiveScript,
            previewScope: true,
          },
        );
        expect(missingNodeReceipt.status).toBe("failed");
        expect(missingNodeReceipt.errorCode).toBe("MISSING_PRESERVED_NODE");
        expect(missingNodeReceipt.failureDetail).toMatchObject({
          stage: "lod_optimize",
          reasonCode: "MISSING_PRESERVED_NODE",
          ruleId: "missing_preserved_node",
        });
      } finally {
        executor.close();
      }
    },
    120_000,
  );
});

it("separates near-only preview cache from delivery and reports capacity and missing reads precisely", async t => {
  const workspaceDir = await makeTempDir("pm-preview-contract-");
  const executor = createLocalBlenderExecutor();
  try {
    if ((await executor.warmSandboxVerification()).sandboxMode !== "os-sandbox-verified") return t.skip();
    const scriptSource = [
      "def build (", "):",
      "    # PM_PARAMS['unused'] is documentation only",
      "    width = PM_PARAMS.get('wi' + 'dth')",
      "    bpy.ops.mesh.primitive_cube_add(size=width, location=(0,0,width/2))",
      "    bpy.context.object.name = '车身'",
      "build()",
    ].join("\n");
    const order: BlenderAssetJobOrder = {
      jobId: "preview", slotId: "car.body", mode: "sandboxed-script", originMode: "strict-original",
      seed: 5, scriptSourceSha256: sha256Hex(scriptSource), recipeParams: { width: 1 }, preserveNodes: ["车身"],
      wallClockLimitSec: 60, maxOutputBytes: 16 * 1024 * 1024, offlineOnly: true,
    };
    const ctx = { workspaceDir, scriptSource, outputRelDir: "assets/out", previewScope: true, materialStyle: "flat" as const };
    const preview = await executor.runAssetJob(order, ctx);
    expect(preview.status, preview.errorMessage).toBe("completed");
    expect(preview.lodEntries).toHaveLength(1);
    expect(preview.validation.preservedNodeNames).toEqual(["车身"]);
    expect((await executor.runAssetJob(order, ctx)).reusedFromCache).toBe(true);
    const production = await executor.runAssetJob(order, { ...ctx, previewScope: false });
    expect(production.status, production.errorMessage).toBe("completed");
    expect(production.lodEntries).toHaveLength(3);
    expect(production.jobKey).not.toBe(preview.jobKey);
    expect(production.rawBlendRelPath).toBeTruthy();
    const colored = scriptSource + "\n" + [
      "mesh = bpy.context.object.data", "mesh.uv_layers.remove(mesh.uv_layers.active)",
      "color = mesh.color_attributes.new(name='Tint', type='BYTE_COLOR', domain='CORNER')",
      "for entry in color.data: entry.color = (1, 0, 0, 1)",
    ].join("\n");
    const vertex = await executor.runAssetJob({ ...order, scriptSourceSha256: sha256Hex(colored) },
      { ...ctx, scriptSource: colored, materialStyle: "vertex-color" });
    expect(vertex.status, vertex.errorMessage).toBe("completed");
    const { io } = await createConfiguredNodeIO(false);
    const root = (await readOptimizationDocument(io,
      await readFile(path.join(workspaceDir, vertex.lodEntries[0]!.glbRelPath)))).getRoot();
    expect(root.listMeshes()[0]!.listPrimitives()[0]!.getAttribute("COLOR_0")).toBeTruthy();
    expect(root.listMeshes()[0]!.listPrimitives()[0]!.getAttribute("TEXCOORD_0")).toBeNull();
    expect(root.listTextures()).toHaveLength(0);
    const small = await executor.runAssetJob({ ...order, maxOutputBytes: 128 }, ctx);
    expect(small).toMatchObject({ status: "failed", errorCode: "MAX_OUTPUT_BYTES_EXCEEDED",
      failureDetail: { ruleId: "output_bytes_exceeded", stage: "output_scan" } });
    const unused = await executor.runAssetJob({ ...order, recipeParams: { width: 1, unused: 1 } }, ctx);
    expect(unused).toMatchObject({ status: "failed", errorCode: "MISSING_EDITABLE_PARTS" });
    expect(unused.errorMessage).toContain("params:unused");
    const noFunction = "name = 'def build():'\nbpy.ops.mesh.primitive_cube_add()";
    expect(await executor.runAssetJob({ ...order, scriptSourceSha256: sha256Hex(noFunction) },
      { ...ctx, scriptSource: noFunction })).toMatchObject({ status: "failed", errorCode: "MISSING_EDITABLE_PARTS" });
  } finally { executor.close(); }
}, 120_000);
