import { Document, NodeIO } from "@gltf-transform/core";
import { KHRDracoMeshCompression, KHRMaterialsVariants, type MappingList } from "@gltf-transform/extensions";
import { sha256Hex } from "@pressmake/protocol/node";
import { describe, expect, it } from "vitest";
import { inspectGlbBufferAsync, readGlbDocument, visitGltfPositionBounds } from "./glb.js";
import { createAccessorReader } from "./gltf-accessors.js";
import {
  createConfiguredNodeIO,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  scopeDracoEncoder,
} from "./glb-wasm-optimizer.js";
import { assessGlbRuntimeIntake } from "./glb-runtime-intake.js";
import { buildSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";
import {
  buildFourWheelGlb,
  buildFusedOpenWheelVehicleGlb,
  buildFusedWeldedVehicleGlb,
  buildRealisticF1ArticulatedGlb,
  buildSingleMeshDiscreteWheelVehicleGlb,
  buildWheellessChassisGlb,
} from "./vehicle-glb.fixture.js";
import {
  attachStationaryAxleBridgesToDocument,
  findGlbWheelNodes,
  fitOuterTireCircleYZ,
  inspectVehicleWheelAxleConnectivity,
  measureWheelSpinEccentricity,
  separateFusedOpenWheelsCylindrical,
  separateVehicleWheelsZeroBlender,
} from "./vehicle-wheel-separation.js";

describe("Zero-Blender discrete connected-component four-wheel vehicle separation", () => {
  it("separates 4 discrete wheels from a single-mesh Draco vehicle while preserving attributes, textures, triangles, and centered pivots", async () => {
    const input = await buildSingleMeshDiscreteWheelVehicleGlb({
      draco: true,
      includeTextures: true,
      includeTangent: true,
      includeVertexColor: true,
    });
    const beforeInspect = await inspectGlbBufferAsync(input, {
      strictGeometry: { maxTriangles: 200_000, maxVertices: 600_000 },
    });
    const beforeTextures = inspectGlbTextureAudit(input);
    expect(beforeInspect.meshCount).toBe(1);
    expect(inspectGlbDracoCoverage(input).fullCoverage).toBe(true);
    expect(beforeTextures.length).toBeGreaterThanOrEqual(1);

    const result = await separateVehicleWheelsZeroBlender(input, { draco: true });
    expect(result.status).toBe("separated");
    expect(result.separated).toBe(true);
    expect(result.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(result.wheelFit.articulated).toBe(true);
    expect(result.wheelFit.source).toBe("separated-wheel-nodes");
    expect(result.wheelFit.confidence).toBeGreaterThanOrEqual(0.7);
    expect(result.wheelFit.wheels).toHaveLength(4);
    expect(result.outputTriangles).toBe(beforeInspect.triangleCount);
    expect(result.maxSurfaceDeviation).toBeLessThan(0.005);

    const outBytes = result.bytes;
    expect(result.wheelFit.glbSha256).toBe(sha256Hex(outBytes));

    // Verify full Draco coverage and identical embedded texture SHA-256
    const afterDraco = inspectGlbDracoCoverage(outBytes);
    expect(afterDraco.fullCoverage).toBe(true);
    const afterTextures = inspectGlbTextureAudit(outBytes);
    expect(afterTextures.map((t) => t.sha256)).toEqual(beforeTextures.map((t) => t.sha256));

    // Verify decoded scene graph: 4 named wheel nodes with centered local pivots & preserved attributes
    const { io } = await createConfiguredNodeIO(false);
    const outDoc = await io.readBinary(outBytes);
    const nodesByName = new Map(outDoc.getRoot().listNodes().map((n) => [n.getName(), n]));
    for (const slot of ["FL", "FR", "RL", "RR"] as const) {
      const wheelName = `Wheel_${slot}`;
      const wheelNode = nodesByName.get(wheelName);
      expect(wheelNode, `Missing separated wheel node ${wheelName}`).toBeDefined();
      const mesh = wheelNode!.getMesh();
      expect(mesh).not.toBeNull();
      const prim = mesh!.listPrimitives()[0]!;
      expect(prim.getAttribute("POSITION")).not.toBeNull();
      expect(prim.getAttribute("NORMAL")).not.toBeNull();
      expect(prim.getAttribute("TEXCOORD_0")).not.toBeNull();
      expect(prim.getAttribute("TANGENT")).not.toBeNull();
      expect(prim.getAttribute("COLOR_0")).not.toBeNull();
      expect(prim.getMaterial()).not.toBeNull();

      // Local vertex positions should be centered around (0, 0, 0) for true axle spin/steer pivots
      const pos = prim.getAttribute("POSITION")!;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const v = [0, 0, 0];
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, v);
        minX = Math.min(minX, v[0]!); maxX = Math.max(maxX, v[0]!);
        minY = Math.min(minY, v[1]!); maxY = Math.max(maxY, v[1]!);
        minZ = Math.min(minZ, v[2]!); maxZ = Math.max(maxZ, v[2]!);
      }
      expect(Math.abs((minX + maxX) * 0.5)).toBeLessThan(0.02);
      expect(Math.abs((minY + maxY) * 0.5)).toBeLessThan(0.02);
      expect(Math.abs((minZ + maxZ) * 0.5)).toBeLessThan(0.02);

      // Node translation matches actor-local wheelFit center
      const fit = result.wheelFit.wheels.find((w) => w.slot === slot)!;
      const t = wheelNode!.getTranslation();
      expect(t[0]).toBeCloseTo(fit.center[0], 2);
      expect(t[1]).toBeCloseTo(fit.center[1], 2);
      expect(t[2]).toBeCloseTo(fit.center[2], 2);
    }
  }, 30_000);

  it("honestly stops without cutting a welded single-component vehicle and emits actor-local wheelFit", async () => {
    const welded = await buildFusedWeldedVehicleGlb();
    const res = await separateVehicleWheelsZeroBlender(welded);
    expect(res.status).toBe("fused-unseparable");
    expect(res.separated).toBe(false);
    expect(res.bytes.equals(welded)).toBe(true);
    expect(res.wheelNodes).toEqual([]);
    expect(res.wheelFit.articulated).toBe(false);
    expect(res.wheelFit.source).toBe("lower-quadrant-estimate");
    expect(res.wheelFit.glbSha256).toBe(sha256Hex(welded));
    expect(res.wheelFit.wheels).toHaveLength(4);
    for (const w of res.wheelFit.wheels) {
      expect(w.radius).toBeGreaterThan(0.1);
      expect(w.width).toBeGreaterThan(0.1);
      expect(w.axis).toEqual([1, 0, 0]);
    }
  });

  it("preserves directed triangles and sampled PBR attributes when baking a mirrored donor into local wheel pivots", async () => {
    const { io } = await createConfiguredNodeIO(false);
    const doc = await io.readBinary(await buildSingleMeshDiscreteWheelVehicleGlb({
      includeTangent: true, includeVertexColor: true, includeTextures: true,
    }));
    const source = doc.getRoot().listNodes().find(node => node.getMesh())!;
    source.setScale([-1, 1, 1]);
    const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]!;
    scene.addChild(doc.createNode("Wheel_FL"));
    const separated = await separateVehicleWheelsZeroBlender(await io.writeBinary(doc), { draco: true, requireDraco: true });
    expect(separated.status).toBe("separated");
    const after = await io.readBinary(separated.bytes);
    const outputNodes = after.getRoot().listNodes();
    const namesake = outputNodes.find(node => node.getName() === "Wheel_FL")!;
    expect(namesake.getMesh()).toBeNull();
    const attrs = ["POSITION", "TEXCOORD_0", "NORMAL", "TANGENT", "COLOR_0"] as const;
    const sourcePrimitive = source.getMesh()!.listPrimitives()[0]!;
    const expectedAttributes = Array.from({ length: sourcePrimitive.getAttribute("POSITION")!.getCount() }, (_, i) =>
      attrs.flatMap(semantic => {
        const elements: number[] = sourcePrimitive.getAttribute(semantic)!.getElement(i, []);
        if (semantic === "POSITION" || semantic === "NORMAL" || semantic === "TANGENT") elements[0]! *= -1;
        if (semantic === "TANGENT") elements[3]! *= -1;
        return elements;
      }),
    );
    const canonicalTriangle = (a: number, b: number, c: number) => [
      `${a},${b},${c}`, `${b},${c},${a}`, `${c},${a},${b}`,
    ].sort()[0]!;
    const sourceIndices = sourcePrimitive.getIndices()!;
    const expectedTriangles = new Set<string>();
    for (let i = 0; i < sourceIndices.getCount(); i += 3) {
      expectedTriangles.add(canonicalTriangle(sourceIndices.getScalar(i), sourceIndices.getScalar(i + 2), sourceIndices.getScalar(i + 1)));
    }
    for (const index of separated.wheelNodeIndices) {
      const wheel = outputNodes[index]!;
      const [x, y, z] = wheel.getTranslation();
      for (const prim of wheel.getMesh()!.listPrimitives()) {
        const vertexMap = Array.from({ length: prim.getAttribute("POSITION")!.getCount() }, (_, i) => {
          const decoded = attrs.flatMap(semantic => {
            const elements: number[] = prim.getAttribute(semantic)!.getElement(i, []);
            if (semantic === "POSITION") {
              elements[0]! += x;
              elements[1]! += y;
              elements[2]! += z;
            }
            return elements;
          });
          return expectedAttributes.findIndex(candidate => candidate.every((value, j) => Math.abs(value - decoded[j]!) < 0.002));
        });
        expect(vertexMap).not.toContain(-1);
        const index = prim.getIndices()!;
        for (let i = 0; i < index.getCount(); i += 3) {
          const ids = [0, 1, 2].map(delta => vertexMap[index.getScalar(i + delta)]!);
          expect(expectedTriangles.has(canonicalTriangle(ids[0]!, ids[1]!, ids[2]!))).toBe(true);
        }
      }
    }
  });

  it("honestly rejects irregular non-circular parts or wheel-less chassis without modifying geometry", async () => {
    const chassis = await buildWheellessChassisGlb();
    const res = await separateVehicleWheelsZeroBlender(chassis);
    expect(["fused-unseparable", "rejected-geometry"]).toContain(res.status);
    expect(res.separated).toBe(false);
    expect(res.bytes.equals(chassis)).toBe(true);
    expect(res.wheelFit.articulated).toBe(false);
    expect(res.wheelFit.wheels).toHaveLength(4);
  });

  it("reports already-articulated for an existing four-wheel vehicle and skips skinned meshes", async () => {
    const fourWheel = buildFourWheelGlb();
    const art = await separateVehicleWheelsZeroBlender(fourWheel);
    expect(art.status).toBe("already-articulated");
    expect(art.separated).toBe(false);
    expect(art.bytes.equals(fourWheel)).toBe(true);
    expect(art.wheelNodes).toHaveLength(4);
    expect(art.wheelFit.articulated).toBe(true);
    expect(art.wheelFit.source).toBe("glb-wheel-nodes");
    expect(art.wheelFit.wheels).toHaveLength(4);

    const skinned = buildSkinnedHumanoidGlb();
    const skRes = await separateVehicleWheelsZeroBlender(skinned);
    expect(skRes.status).toBe("skipped-deforming");
    expect(skRes.separated).toBe(false);
    expect(skRes.bytes.equals(skinned)).toBe(true);
    expect(skRes.wheelFit.articulated).toBe(false);

    const io = new NodeIO().registerExtensions([KHRDracoMeshCompression]);
    expect(io).toBeDefined();
  });

  it("finds non-collapsed wheel bounds on Draco-compressed vehicles with 180-degree Y rotation on parent or wheel nodes", async () => {
    const dracoGlb = await buildRealisticF1ArticulatedGlb({
      draco: true,
      includeTextures: false,
    });
    expect(inspectGlbDracoCoverage(dracoGlb).fullCoverage).toBe(true);

    const { io, dracoEncoder } = await createConfiguredNodeIO(true);
    const encScope = scopeDracoEncoder(dracoEncoder as object);
    io.registerDependencies({ "draco3d.encoder": encScope.binding });
    try {
      // Quaternion with realistic Math.sin(Math.PI/2) / Math.cos(Math.PI/2) float residual (~6.12e-17)
      // that triggers rotated-matrix handling in visitGltfPositionBounds.
      const rotY180: [number, number, number, number] = [0, Math.sin(Math.PI / 2), 0, Math.cos(Math.PI / 2)];

      // Case A: Parent wrapper node rotated 180 deg around Y (facing normalization)
      const parentDoc = await io.readBinary(dracoGlb);
      const parentScene = parentDoc.getRoot().getDefaultScene() ?? parentDoc.getRoot().listScenes()[0]!;
      const rotRoot = parentDoc.createNode("VehicleTurn180").setRotation(rotY180);
      for (const child of [...parentScene.listChildren()]) {
        parentScene.removeChild(child);
        rotRoot.addChild(child);
      }
      parentScene.addChild(rotRoot);
      const parentRotBytes = Buffer.from(await io.writeBinary(parentDoc));
      expect(inspectGlbDracoCoverage(parentRotBytes).fullCoverage).toBe(true);
      const parentInspect = await inspectGlbBufferAsync(parentRotBytes);
      expect(parentInspect.geometryVerified).toBe(true);
      const parentParsed = readGlbDocument(parentRotBytes);
      const parentWheels = findGlbWheelNodes(parentParsed.doc, parentParsed.binary, parentInspect, true);
      expect(parentWheels).toHaveLength(4);
      expect(new Set(parentWheels.map((w) => w.name))).toEqual(new Set(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]));
      for (const w of parentWheels) {
        expect(w.box.max[0] - w.box.min[0]).toBeGreaterThan(0.15);
        expect(w.box.max[1] - w.box.min[1]).toBeGreaterThan(0.25);
        expect(w.box.max[2] - w.box.min[2]).toBeGreaterThan(0.25);
      }

      // Case B: Individual wheel nodes rotated 180 deg around Y (e.g. mirrored hubcaps)
      const wheelDoc = await io.readBinary(dracoGlb);
      for (const name of ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]) {
        const node = wheelDoc.getRoot().listNodes().find((n) => n.getName() === name)!;
        node.setRotation(rotY180);
      }
      const wheelRotBytes = Buffer.from(await io.writeBinary(wheelDoc));
      expect(inspectGlbDracoCoverage(wheelRotBytes).fullCoverage).toBe(true);
      const wheelInspect = await inspectGlbBufferAsync(wheelRotBytes);
      expect(wheelInspect.geometryVerified).toBe(true);
      const wheelParsed = readGlbDocument(wheelRotBytes);
      const rotatedWheels = findGlbWheelNodes(wheelParsed.doc, wheelParsed.binary, wheelInspect, true);
      expect(rotatedWheels.map((w) => w.name)).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
      for (const w of rotatedWheels) {
        expect(w.box.max[0] - w.box.min[0]).toBeGreaterThan(0.15);
        expect(w.box.max[1] - w.box.min[1]).toBeGreaterThan(0.25);
        expect(w.box.max[2] - w.box.min[2]).toBeGreaterThan(0.25);
      }
    } finally {
      encScope.release();
    }

    // Case C: createAccessorReader returns undefined for bufferView-less non-sparse (Draco) accessors,
    // and visitGltfPositionBounds falls back to transforming the 8 accessor min/max corners cleanly.
    const dracoOnlyAcc = { type: "VEC3", componentType: 5126, count: 8, min: [-0.15, -0.3, -0.3], max: [0.15, 0.3, 0.3] };
    const reader = createAccessorReader([dracoOnlyAcc], [], [], undefined);
    expect(reader(0, "VEC3")).toBeUndefined();
    const fallbackMin = [Infinity, Infinity, Infinity];
    const fallbackMax = [-Infinity, -Infinity, -Infinity];
    const rotMatrixWithResidual = [-1, 0, -1.2246467991473532e-16, 0, 0, 1, 0, 0, 1.2246467991473532e-16, 0, -1, 0, -0.8, 0.3, -1.2, 1];
    visitGltfPositionBounds(dracoOnlyAcc, rotMatrixWithResidual, () => reader(0, "VEC3"), (x, y, z) => {
      fallbackMin[0] = Math.min(fallbackMin[0]!, x);
      fallbackMin[1] = Math.min(fallbackMin[1]!, y);
      fallbackMin[2] = Math.min(fallbackMin[2]!, z);
      fallbackMax[0] = Math.max(fallbackMax[0]!, x);
      fallbackMax[1] = Math.max(fallbackMax[1]!, y);
      fallbackMax[2] = Math.max(fallbackMax[2]!, z);
    });
    expect(fallbackMax[0]! - fallbackMin[0]!).toBeCloseTo(0.3, 4);
    expect(fallbackMax[1]! - fallbackMin[1]!).toBeCloseTo(0.6, 4);
    expect(fallbackMax[2]! - fallbackMin[2]!).toBeCloseTo(0.6, 4);
  }, 30_000);

  it("detects floating wheel gaps and synthesizes stationary axle + caliper bridges extending into every wheel hub center", async () => {
    const input = await buildSingleMeshDiscreteWheelVehicleGlb({
      draco: true,
      includeTextures: true,
    });
    const { io } = await createConfiguredNodeIO(false);
    // Narrow the chassis mesh in X so separated wheels have an exposed air gap between body and inner tire face.
    const rawDoc = await io.readBinary(input);
    const sepBase = await separateVehicleWheelsZeroBlender(input, { draco: false });
    expect(sepBase.status).toBe("separated");

    const narrowDoc = await io.readBinary(sepBase.bytes);
    const wheelNameSet = new Set(sepBase.wheelNodes);
    for (const node of narrowDoc.getRoot().listNodes()) {
      if (wheelNameSet.has(node.getName()) || !node.getMesh()) continue;
      for (const prim of node.getMesh()!.listPrimitives()) {
        const pos = prim.getAttribute("POSITION");
        if (!pos) continue;
        const arr = pos.getArray() as Float32Array;
        for (let i = 0; i < arr.length; i += 3) {
          arr[i] = arr[i]! * 0.45;
        }
        pos.setArray(arr);
      }
    }

    const wheelSpecs = sepBase.wheelFit.wheels.map((w) => ({
      slot: w.slot as "FL" | "FR" | "RL" | "RR",
      center: w.center,
      radius: w.radius,
      width: w.width,
    }));

    const beforeConn = inspectVehicleWheelAxleConnectivity(narrowDoc, wheelSpecs);
    expect(beforeConn.hasFloatingWheels).toBe(true);
    expect(beforeConn.floatingSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));
    for (const entry of beforeConn.wheels) {
      expect(entry.floating).toBe(true);
      expect(entry.gapMeters).toBeGreaterThan(0.05);
    }

    const bridge = attachStationaryAxleBridgesToDocument(narrowDoc, { wheels: wheelSpecs });
    expect(bridge.attached).toBe(true);
    expect(bridge.addedTriangles).toBeGreaterThan(100);
    expect(bridge.bridgedSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));

    // After attaching stationary axle bridges, every wheel hub center is solidly connected with 0 air gap.
    const afterConn = inspectVehicleWheelAxleConnectivity(narrowDoc, wheelSpecs);
    expect(afterConn.hasFloatingWheels).toBe(false);
    expect(afterConn.floatingSlots).toEqual([]);
    for (const entry of afterConn.wheels) {
      expect(entry.floating).toBe(false);
      expect(entry.gapMeters).toBe(0);
      // Verify the stationary through-axle reaches all the way to the wheel hub center
      expect(Math.abs(entry.nearestChassisX!)).toBeGreaterThanOrEqual(Math.abs(entry.hubCenterX) - 0.01);
    }

    // Verify Draco round-trip and that findGlbWheelNodes still detects exactly the 4 wheel nodes (bridges stay stationary).
    const bridgedGlb = Buffer.from(await io.writeBinary(narrowDoc));
    const inspectBridged = await inspectGlbBufferAsync(bridgedGlb);
    const parsedBridged = readGlbDocument(bridgedGlb);
    const detectedWheels = findGlbWheelNodes(parsedBridged.doc, parsedBridged.binary, inspectBridged, true);
    expect(detectedWheels).toHaveLength(4);
    expect(new Set(detectedWheels.map((w) => w.name))).toEqual(new Set(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]));

    // Also test end-to-end separateVehicleWheelsZeroBlender({ bridgeDisconnectedAxles: true }) on a narrow-chassis single-mesh vehicle.
    const singleMeshNarrow = rawDoc;
    const singleNode = singleMeshNarrow.getRoot().listNodes().find((n) => n.getMesh())!;
    const singlePos = singleNode.getMesh()!.listPrimitives()[0]!.getAttribute("POSITION")!;
    const singleArr = singlePos.getArray() as Float32Array;
    for (let i = 0; i < singleArr.length; i += 3) {
      // Narrow only body vertices near center (leave outer wheels untouched)
      if (Math.abs(singleArr[i]!) < 0.72) singleArr[i] = singleArr[i]! * 0.5;
    }
    singlePos.setArray(singleArr);
    singleMeshNarrow.disposeExtension("KHR_draco_mesh_compression");
    const singleNarrowBytes = Buffer.from(await io.writeBinary(singleMeshNarrow));
    const autoBridged = await separateVehicleWheelsZeroBlender(singleNarrowBytes, {
      draco: true,
      requireDraco: true,
      bridgeDisconnectedAxles: true,
    });
    expect(autoBridged.status).toBe("separated");
    expect(autoBridged.separated).toBe(true);
    expect(autoBridged.addedBridgeTriangles ?? 0).toBeGreaterThan(100);
    expect(autoBridged.bridgedWheelSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));
    expect(autoBridged.outputTriangles).toBe(autoBridged.inputTriangles + (autoBridged.addedBridgeTriangles ?? 0));
    expect(inspectGlbDracoCoverage(autoBridged.bytes).fullCoverage).toBe(true);
    const finalDoc = await io.readBinary(autoBridged.bytes);
    const finalConn = inspectVehicleWheelAxleConnectivity(
      finalDoc,
      autoBridged.wheelFit.wheels.map((w) => ({
        slot: w.slot as "FL" | "FR" | "RL" | "RR",
        center: w.center,
        radius: w.radius,
        width: w.width,
      })),
    );
    expect(finalConn.hasFloatingWheels).toBe(false);
  }, 30_000);

  it("fits outer-tire circles within <1mm and isolates fused open-wheel karts without slicing protruding sidepods", async () => {
    // 1. Unit-test fitOuterTireCircleYZ & measureWheelSpinEccentricity with asymmetric inner lug points.
    const tirePts: number[] = [];
    const trueCy = 0.32;
    const trueCz = -0.81;
    const trueR = 0.31;
    for (let i = 0; i < 64; i++) {
      const th = (i / 64) * Math.PI * 2;
      tirePts.push(-0.75, trueCy + Math.sin(th) * trueR, trueCz + Math.cos(th) * trueR);
      tirePts.push(-0.58, trueCy + Math.sin(th) * (trueR * 0.99), trueCz + Math.cos(th) * (trueR * 0.99));
    }
    // Add dense off-center inner spoke / brake boss points that would bias a naive centroid.
    for (let i = 0; i < 40; i++) {
      tirePts.push(-0.65, trueCy + 0.08 + (i % 5) * 0.01, trueCz + 0.12);
    }
    const fit = fitOuterTireCircleYZ(tirePts);
    expect(fit.valid).toBe(true);
    expect(Math.abs(fit.cy - trueCy)).toBeLessThan(0.001);
    expect(Math.abs(fit.cz - trueCz)).toBeLessThan(0.001);
    expect(Math.abs(fit.radius - trueR)).toBeLessThan(0.001);

    const onAxis = measureWheelSpinEccentricity(tirePts, [-0.665, fit.cy, fit.cz]);
    expect(onAxis.aspectDelta).toBeLessThan(0.01);
    expect(onAxis.centerOffsetY).toBeLessThan(0.001);
    expect(onAxis.centerOffsetZ).toBeLessThan(0.001);
    expect(onAxis.minYDrift).toBeLessThan(0.003);

    const offAxis = measureWheelSpinEccentricity(tirePts, [-0.665, trueCy, trueCz + 0.08]);
    expect(offAxis.centerOffsetZ).toBeGreaterThan(0.075);
    expect(offAxis.minYDrift).toBeGreaterThan(0.14);

    // 2. Build a fused single-mesh open-wheel kart whose sidepods extend laterally into the
    //    rectangular bounding box of the wheels (|x| up to 0.64m between the wheels!), plus
    //    axle shafts physically fusing all 4 wheels to the chassis.
    const doc = new Document();
    const buf = doc.createBuffer();
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];

    const addBox = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, sub = 4) => {
      const addQuad = (p0: number[], p1: number[], p2: number[], p3: number[], n: number[]) => {
        for (let a = 0; a < sub; a++) {
          for (let b = 0; b < sub; b++) {
            const u0 = a / sub, u1 = (a + 1) / sub, v0 = b / sub, v1 = (b + 1) / sub;
            const lerp = (u: number, v: number) => [
              (1 - u) * (1 - v) * p0[0]! + u * (1 - v) * p1[0]! + u * v * p2[0]! + (1 - u) * v * p3[0]!,
              (1 - u) * (1 - v) * p0[1]! + u * (1 - v) * p1[1]! + u * v * p2[1]! + (1 - u) * v * p3[1]!,
              (1 - u) * (1 - v) * p0[2]! + u * (1 - v) * p1[2]! + u * v * p2[2]! + (1 - u) * v * p3[2]!,
            ];
            const base = positions.length / 3;
            for (const q of [lerp(u0, v0), lerp(u1, v0), lerp(u1, v1), lerp(u0, v1)]) {
              positions.push(q[0]!, q[1]!, q[2]!);
              normals.push(n[0]!, n[1]!, n[2]!);
            }
            indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
          }
        }
      };
      addQuad([maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [1, 0, 0]);
      addQuad([minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], [-1, 0, 0]);
      addQuad([minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ], [0, 1, 0]);
      addQuad([minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], [0, -1, 0]);
      addQuad([minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], [0, 0, 1]);
      addQuad([maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], [0, 0, -1]);
    };

    const addCylinderX = (x0: number, x1: number, cy: number, cz: number, r: number, segs = 32, rings = 6) => {
      const base = positions.length / 3;
      for (let rx = 0; rx <= rings; rx++) {
        const x = x0 + (x1 - x0) * (rx / rings);
        for (let s = 0; s < segs; s++) {
          const th = (s / segs) * Math.PI * 2;
          const ny = Math.sin(th);
          const nz = Math.cos(th);
          positions.push(x, cy + ny * r, cz + nz * r);
          normals.push(0, ny, nz);
        }
      }
      for (let rx = 0; rx < rings; rx++) {
        for (let s = 0; s < segs; s++) {
          const sn = (s + 1) % segs;
          const a = base + rx * segs + s;
          const b = base + rx * segs + sn;
          const c = base + (rx + 1) * segs + s;
          const d = base + (rx + 1) * segs + sn;
          indices.push(a, c, b, b, c, d);
        }
      }
    };

    // Core chassis + wide sidepods reaching |x|=0.64 (overlapping the front wheels' inner X=0.56!)
    addBox(-0.42, 0.14, -1.45, 0.42, 0.88, 1.45, 6);
    addBox(-0.64, 0.16, -0.44, -0.40, 0.56, 0.50, 6); // Left sidepod
    addBox(0.40, 0.16, -0.44, 0.64, 0.56, 0.50, 6);   // Right sidepod
    // Through-axles physically bridging chassis to all 4 wheels
    addCylinderX(-0.72, 0.72, 0.31, -0.82, 0.05, 16, 4);
    addCylinderX(-0.78, 0.78, 0.33, 0.88, 0.05, 16, 4);
    // Four open wheels
    addCylinderX(-0.88, -0.56, 0.31, -0.82, 0.31, 36, 8); // FL
    addCylinderX(0.56, 0.88, 0.31, -0.82, 0.31, 36, 8);   // FR
    addCylinderX(-0.96, -0.62, 0.33, 0.88, 0.33, 36, 8);  // RL
    addCylinderX(0.62, 0.96, 0.33, 0.88, 0.33, 36, 8);    // RR

    const prim = doc
      .createPrimitive()
      .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(positions)).setBuffer(buf))
      .setAttribute("NORMAL", doc.createAccessor().setType("VEC3").setArray(new Float32Array(normals)).setBuffer(buf))
      .setIndices(doc.createAccessor().setType("SCALAR").setArray(new Uint32Array(indices)).setBuffer(buf));
    doc.createScene().addChild(doc.createNode("Kart").setMesh(doc.createMesh("Kart").addPrimitive(prim)));
    const { io } = await createConfiguredNodeIO(false);
    const rawFusedGlb = Buffer.from(await io.writeBinary(doc));

    const sep = await separateFusedOpenWheelsCylindrical(rawFusedGlb, {
      wheelNodePrefix: "wheel_",
      draco: true,
      requireDraco: true,
    });
    expect(sep.reason).toBeUndefined();
    expect(sep.status).toBe("separated");
    expect(sep.separated).toBe(true);
    expect(sep.wheelNodes).toEqual(["wheel_FL", "wheel_FR", "wheel_RL", "wheel_RR"]);
    expect(sep.dracoCoverage.fullCoverage).toBe(true);
    expect(sep.outputTriangles).toBe(sep.inputTriangles);
    expect(sep.wheelMetrics).toBeDefined();

    for (const slot of ["FL", "FR", "RL", "RR"] as const) {
      const m = sep.wheelMetrics![slot]!;
      expect(m).toBeDefined();
      expect(m.aspectDelta).toBeLessThanOrEqual(0.05);
      expect(m.centerOffsetY).toBeLessThan(0.005);
      expect(m.centerOffsetZ).toBeLessThan(0.005);
      expect(m.minYDrift).toBeLessThan(0.01);
      expect(m.maxYDrift).toBeLessThan(0.01);
    }
  }, 30_000);

  it("automatically falls back to cylindrical radial separation in separateVehicleWheelsZeroBlender for welded single-component open-wheel vehicles without manual coordinates", async () => {
    const fusedKart = await buildFusedOpenWheelVehicleGlb({
      draco: true,
      includeTextures: true,
      includeTangent: true,
      includeVertexColor: true,
    });
    const beforeInspect = await inspectGlbBufferAsync(fusedKart, {
      strictGeometry: { maxTriangles: 200_000, maxVertices: 600_000 },
    });
    const beforeTextures = inspectGlbTextureAudit(fusedKart);
    expect(beforeInspect.meshCount).toBe(1);
    expect(inspectGlbDracoCoverage(fusedKart).fullCoverage).toBe(true);
    expect(beforeTextures.length).toBeGreaterThanOrEqual(1);
    expect(
      assessGlbRuntimeIntake(fusedKart, { profile: "articulated-vehicle", inspection: beforeInspect }).issues,
    ).toContain("missing-independent-wheels");

    // Direct call to default separateVehicleWheelsZeroBlender (zero manual wheel coordinates).
    const res = await separateVehicleWheelsZeroBlender(fusedKart, { draco: true, requireDraco: true });
    expect(res.status).toBe("separated");
    expect(res.separated).toBe(true);
    expect(res.separationMethod).toBe("cylindrical-open-wheels");
    expect(res.reason).toBeUndefined();
    expect(res.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(res.wheelNodeIndices).toHaveLength(4);
    expect(new Set(res.wheelNodeIndices).size).toBe(4);
    expect(res.wheelFit.articulated).toBe(true);
    expect(res.wheelFit.source).toBe("separated-wheel-nodes");
    expect(res.wheelFit.glbSha256).toBe(sha256Hex(res.bytes));
    expect(res.wheelFit.wheelSlots).toEqual({
      FL: "Wheel_FL",
      FR: "Wheel_FR",
      RL: "Wheel_RL",
      RR: "Wheel_RR",
    });
    expect(res.outputTriangles).toBe(res.inputTriangles);
    expect(res.texturesPreserved).toBe(true);
    expect(res.maxSurfaceDeviation).toBeLessThan(0.005);
    expect(res.dracoCoverage.fullCoverage).toBe(true);
    expect(inspectGlbDracoCoverage(res.bytes).fullCoverage).toBe(true);
    expect(inspectGlbTextureAudit(res.bytes).map((t) => t.sha256)).toEqual(beforeTextures.map((t) => t.sha256));

    // Runtime intake MUST pass articulated-vehicle profile with 0 issues.
    const outInspect = await inspectGlbBufferAsync(res.bytes, {
      strictGeometry: { maxTriangles: 200_000, maxVertices: 600_000 },
    });
    const intake = assessGlbRuntimeIntake(res.bytes, {
      profile: "articulated-vehicle",
      inspection: outInspect,
    });
    expect(intake.status).toBe("eligible-for-scene-review");
    expect(intake.issues).toEqual([]);
    expect(intake.actual.wheelNodes).toBe(4);

    // Independently verify decoded wheel geometry invariants directly from output GLB vertices.
    const { io } = await createConfiguredNodeIO(false);
    const outDoc = await io.readBinary(res.bytes);
    const outNodes = outDoc.getRoot().listNodes();
    const wheelIdxSet = new Set(res.wheelNodeIndices);
    let chassisTriangles = 0;
    for (let i = 0; i < outNodes.length; i++) {
      const node = outNodes[i]!;
      const mesh = node.getMesh();
      if (!mesh || wheelIdxSet.has(i)) continue;
      for (const prim of mesh.listPrimitives()) {
        const idx = prim.getIndices();
        const pos = prim.getAttribute("POSITION");
        chassisTriangles += Math.floor((idx ? idx.getCount() : pos ? pos.getCount() : 0) / 3);
      }
    }
    expect(chassisTriangles).toBeGreaterThan(100);

    for (let k = 0; k < 4; k++) {
      const slot = (["FL", "FR", "RL", "RR"] as const)[k]!;
      const wheelNode = outNodes[res.wheelNodeIndices[k]!]!;
      expect(wheelNode.getName()).toBe(`Wheel_${slot}`);
      const pts: number[] = [];
      const v = [0, 0, 0];
      for (const prim of wheelNode.getMesh()!.listPrimitives()) {
        expect(prim.getAttribute("NORMAL")).not.toBeNull();
        expect(prim.getAttribute("TEXCOORD_0")).not.toBeNull();
        expect(prim.getAttribute("TANGENT")).not.toBeNull();
        expect(prim.getAttribute("COLOR_0")).not.toBeNull();
        const pos = prim.getAttribute("POSITION")!;
        for (let i = 0; i < pos.getCount(); i++) {
          pos.getElement(i, v);
          pts.push(v[0]!, v[1]!, v[2]!);
        }
      }
      const circleFit = fitOuterTireCircleYZ(pts, { initialCenter: [0, 0] });
      expect(circleFit.valid).toBe(true);
      expect(circleFit.maxRadialError / circleFit.radius).toBeLessThan(0.05);

      const spin = measureWheelSpinEccentricity(pts, [0, 0, 0]);
      expect(spin.aspectDelta).toBeLessThan(0.05);
      expect(spin.centerOffsetY).toBeLessThan(0.005);
      expect(spin.centerOffsetZ).toBeLessThan(0.005);
      expect(spin.minYDrift).toBeLessThan(0.01);
      expect(spin.maxYDrift).toBeLessThan(0.01);
    }

    // Scale & offset invariance (no hardcoded coordinates for any vehicle).
    const shiftedScaled = await buildFusedOpenWheelVehicleGlb({
      draco: true,
      includeTextures: true,
      scale: 1.35,
      offset: [0.6, -0.25, 0.4],
    });
    const shiftedRes = await separateVehicleWheelsZeroBlender(shiftedScaled, { draco: true, requireDraco: true });
    expect(shiftedRes.status).toBe("separated");
    expect(shiftedRes.separated).toBe(true);
    expect(shiftedRes.separationMethod).toBe("cylindrical-open-wheels");
    expect(shiftedRes.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    const shiftedInspect = await inspectGlbBufferAsync(shiftedRes.bytes);
    expect(
      assessGlbRuntimeIntake(shiftedRes.bytes, { profile: "articulated-vehicle", inspection: shiftedInspect }).status,
    ).toBe("eligible-for-scene-review");
  }, 30_000);

  it("fails closed without modifying bytes on solid blocks, closed bodies, asymmetric shapes, missing wheels, empty chassis, and humanoid props", async () => {
    const { io } = await createConfiguredNodeIO(false);

    const buildMeshGlb = async (
      name: string,
      build: (addBox: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, sub?: number) => void,
              addCylX: (x0: number, x1: number, cy: number, cz: number, r: number, segs?: number, rings?: number) => void,
              addCylY: (cx: number, y0: number, y1: number, cz: number, r: number, segs?: number, rings?: number) => void,
              weldAll: () => void) => void,
    ): Promise<Buffer> => {
      const doc = new Document();
      const buf = doc.createBuffer();
      const positions: number[] = [];
      const normals: number[] = [];
      const indices: number[] = [];
      const partStarts: number[] = [];
      const mark = () => partStarts.push(positions.length / 3);

      const addBox = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, sub = 8) => {
        mark();
        const addQuad = (p0: number[], p1: number[], p2: number[], p3: number[], n: number[]) => {
          for (let a = 0; a < sub; a++) {
            for (let b = 0; b < sub; b++) {
              const u0 = a / sub, u1 = (a + 1) / sub, v0 = b / sub, v1 = (b + 1) / sub;
              const lerp = (u: number, v: number) => [
                (1 - u) * (1 - v) * p0[0]! + u * (1 - v) * p1[0]! + u * v * p2[0]! + (1 - u) * v * p3[0]!,
                (1 - u) * (1 - v) * p0[1]! + u * (1 - v) * p1[1]! + u * v * p2[1]! + (1 - u) * v * p3[1]!,
                (1 - u) * (1 - v) * p0[2]! + u * (1 - v) * p1[2]! + u * v * p2[2]! + (1 - u) * v * p3[2]!,
              ];
              const base = positions.length / 3;
              for (const q of [lerp(u0, v0), lerp(u1, v0), lerp(u1, v1), lerp(u0, v1)]) {
                positions.push(q[0]!, q[1]!, q[2]!);
                normals.push(n[0]!, n[1]!, n[2]!);
              }
              indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
            }
          }
        };
        addQuad([maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [1, 0, 0]);
        addQuad([minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], [-1, 0, 0]);
        addQuad([minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ], [0, 1, 0]);
        addQuad([minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], [0, -1, 0]);
        addQuad([minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], [0, 0, 1]);
        addQuad([maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], [0, 0, -1]);
      };

      const addCylX = (x0: number, x1: number, cy: number, cz: number, r: number, segs = 32, rings = 6) => {
        mark();
        const base = positions.length / 3;
        for (let rx = 0; rx <= rings; rx++) {
          const x = x0 + (x1 - x0) * (rx / rings);
          for (let s = 0; s < segs; s++) {
            const th = (s / segs) * Math.PI * 2;
            const ny = Math.sin(th);
            const nz = Math.cos(th);
            positions.push(x, cy + ny * r, cz + nz * r);
            normals.push(0, ny, nz);
          }
        }
        for (let rx = 0; rx < rings; rx++) {
          for (let s = 0; s < segs; s++) {
            const sn = (s + 1) % segs;
            const a = base + rx * segs + s;
            const b = base + rx * segs + sn;
            const c = base + (rx + 1) * segs + s;
            const d = base + (rx + 1) * segs + sn;
            indices.push(a, c, b, b, c, d);
          }
        }
      };

      const addCylY = (cx: number, y0: number, y1: number, cz: number, r: number, segs = 20, rings = 4) => {
        mark();
        const base = positions.length / 3;
        for (let ry = 0; ry <= rings; ry++) {
          const y = y0 + (y1 - y0) * (ry / rings);
          for (let s = 0; s < segs; s++) {
            const th = (s / segs) * Math.PI * 2;
            const nx = Math.cos(th);
            const nz = Math.sin(th);
            positions.push(cx + nx * r, y, cz + nz * r);
            normals.push(nx, 0, nz);
          }
        }
        for (let ry = 0; ry < rings; ry++) {
          for (let s = 0; s < segs; s++) {
            const sn = (s + 1) % segs;
            const a = base + ry * segs + s;
            const b = base + ry * segs + sn;
            const c = base + (ry + 1) * segs + s;
            const d = base + (ry + 1) * segs + sn;
            indices.push(a, b, c, b, d, c);
          }
        }
      };

      const weldAll = () => {
        for (let i = 1; i < partStarts.length; i++) {
          indices.push(0, partStarts[i]!, 1);
        }
      };

      build(addBox, addCylX, addCylY, weldAll);
      const prim = doc
        .createPrimitive()
        .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(positions)).setBuffer(buf))
        .setAttribute("NORMAL", doc.createAccessor().setType("VEC3").setArray(new Float32Array(normals)).setBuffer(buf))
        .setIndices(doc.createAccessor().setType("SCALAR").setArray(new Uint32Array(indices)).setBuffer(buf));
      doc.createScene().addChild(doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(prim)));
      return Buffer.from(await io.writeBinary(doc));
    };

    // 1. Densely subdivided solid cube (adversarial cookie-cutter test where sy ~= sz in each quadrant)
    const solidCube = await buildMeshGlb("SolidCube", (addBox) => {
      addBox(-1.0, 0.0, -1.0, 1.0, 1.0, 1.0, 12);
    });
    // 2. Solid elongated vehicle-sized rectangular brick
    const solidBrick = await buildMeshGlb("SolidBrick", (addBox) => {
      addBox(-0.95, 0.0, -2.0, 0.95, 1.0, 2.0, 10);
    });
    // 3. Closed-body car with flush wheelhouses (no open wheels)
    const closedBody = await buildFusedWeldedVehicleGlb();
    // 4. Asymmetric open-wheel contraption (FR shifted far forward in Z within front quadrant)
    const asymmetric = await buildMeshGlb("Asymmetric", (addBox, addCylX, _addCylY, weldAll) => {
      addBox(-0.42, 0.14, -1.45, 0.42, 0.98, 1.45, 6);
      addCylX(-0.72, 0.72, 0.31, -0.82, 0.05, 16, 4);
      addCylX(-0.78, 0.78, 0.33, 0.88, 0.05, 16, 4);
      addCylX(-0.88, -0.56, 0.31, -0.82, 0.31, 32, 6); // FL
      addCylX(0.56, 0.88, 0.31, -0.55, 0.31, 32, 6);   // FR wildly asymmetric in Z
      addCylX(-0.96, -0.62, 0.33, 0.88, 0.33, 32, 6);  // RL
      addCylX(0.62, 0.96, 0.33, 0.88, 0.33, 32, 6);    // RR
      weldAll();
    });
    // 5. Missing wheel on one side (3-wheel broken vehicle, missing FR)
    const missingOneWheel = await buildMeshGlb("MissingFR", (addBox, addCylX, _addCylY, weldAll) => {
      addBox(-0.42, 0.14, -1.45, 0.42, 0.98, 1.45, 6);
      addCylX(-0.72, 0.40, 0.31, -0.82, 0.05, 16, 4);
      addCylX(-0.78, 0.78, 0.33, 0.88, 0.05, 16, 4);
      addCylX(-0.88, -0.56, 0.31, -0.82, 0.31, 32, 6); // FL
      addCylX(-0.96, -0.62, 0.33, 0.88, 0.33, 32, 6);  // RL
      addCylX(0.62, 0.96, 0.33, 0.88, 0.33, 32, 6);    // RR
      weldAll();
    });
    // 6. Four wheels only with no chassis body (empty chassis guard)
    const wheelsOnlyNoChassis = await buildMeshGlb("WheelsOnly", (_addBox, addCylX, _addCylY, weldAll) => {
      addCylX(-0.88, -0.56, 0.31, -0.82, 0.31, 32, 6);
      addCylX(0.56, 0.88, 0.31, -0.82, 0.31, 32, 6);
      addCylX(-0.96, -0.62, 0.33, 0.88, 0.33, 32, 6);
      addCylX(0.62, 0.96, 0.33, 0.88, 0.33, 32, 6);
      weldAll();
    });
    // 7. Static humanoid prop (torso + 2 vertical legs + 2 arms)
    const staticHumanoid = await buildMeshGlb("StaticHumanoid", (addBox, addCylX, addCylY, weldAll) => {
      addBox(-0.22, 0.85, -0.14, 0.22, 1.48, 0.14, 4); // Torso
      addCylY(-0.12, 0.0, 0.85, 0.0, 0.09, 20, 4);     // Left leg
      addCylY(0.12, 0.0, 0.85, 0.0, 0.09, 20, 4);      // Right leg
      addCylX(-0.78, -0.22, 1.32, 0.0, 0.07, 16, 4);   // Left arm
      addCylX(0.22, 0.78, 1.32, 0.0, 0.07, 16, 4);     // Right arm
      weldAll();
    });

    const negativeCases: ReadonlyArray<[string, Buffer, RegExp]> = [
      ["solid-subdivided-cube", solidCube, /non-circular|outer-wheel-annulus-obstructed|wheel-dimensions/],
      ["solid-brick", solidBrick, /non-circular|outer-wheel-annulus-obstructed/],
      ["closed-body-welded-car", closedBody, /non-circular|outer-wheel-annulus-obstructed|outer-wheel-occluded/],
      ["asymmetric-wheels", asymmetric, /front-axle-z-asymmetry|rear-axle-z-asymmetry|lateral-track-asymmetry|wheelbase/],
      ["missing-one-wheel", missingOneWheel, /missing-outer-wheel|non-circular|lateral-track-asymmetry/],
      ["wheels-only-empty-chassis", wheelsOnlyNoChassis, /empty-or-degenerate-chassis|non-circular/],
      ["static-humanoid-prop", staticHumanoid, /missing-outer-wheel|non-circular|wheel-dimensions|wheelbase/],
    ];

    for (const [label, bytes, expectedReasonPattern] of negativeCases) {
      const res = await separateVehicleWheelsZeroBlender(bytes, { draco: true });
      expect(res.separated, `Expected ${label} to fail-closed`).toBe(false);
      expect(["fused-unseparable", "rejected-geometry"], `Unexpected status for ${label}`).toContain(res.status);
      expect(res.wheelNodes, `Expected empty wheelNodes for ${label}`).toEqual([]);
      expect(res.wheelNodeIndices, `Expected empty wheelNodeIndices for ${label}`).toEqual([]);
      expect(res.wheelFit.articulated, `Expected non-articulated wheelFit for ${label}`).toBe(false);
      expect(res.bytes.equals(bytes), `Expected untouched original bytes for ${label}`).toBe(true);
      expect(res.fallbackReason ?? res.reason ?? "", `Expected specific gate reason for ${label}`).toMatch(expectedReasonPattern);
    }
  }, 30_000);

  it("rejects sparse 12-triangle enclosing shells and outer-tread welded stationary fenders with exact diagnostic codes (P1-1)", async () => {
    const { io, dracoEncoder } = await createConfiguredNodeIO(true);

    const encodeDraco = async (doc: Document): Promise<Buffer> => {
      const scope = scopeDracoEncoder(dracoEncoder as object);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        const { draco } = await import("@gltf-transform/functions");
        await doc.transform(draco({ quantizePosition: 16, quantizeNormal: 12, quantizeTexcoord: 16, quantizeGeneric: 16 }));
        return Buffer.from(await io.writeBinary(doc));
      } finally {
        scope.release();
      }
    };

    // Repro 1: 12-triangle sparse enclosing box (X +/-0.98, Y -0.01..1.06, Z +/-1.50) welded to kart chassis.
    const baseKart = await buildFusedOpenWheelVehicleGlb({ draco: false, includeTextures: true });
    const shellDoc = await io.readBinary(baseKart);
    const shellPrim = shellDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const appendGeometry = (
      prim: typeof shellPrim,
      extraVerts: readonly [number, number, number][],
      extraTris: readonly [number, number, number][],
    ) => {
      const posAcc = prim.getAttribute("POSITION")!;
      const normAcc = prim.getAttribute("NORMAL")!;
      const uvAcc = prim.getAttribute("TEXCOORD_0")!;
      const tanAcc = prim.getAttribute("TANGENT");
      const colAcc = prim.getAttribute("COLOR_0");
      const idxAcc = prim.getIndices()!;
      const oldCount = posAcc.getCount();
      const nextCount = oldCount + extraVerts.length;

      const nextPos = new Float32Array(nextCount * 3);
      nextPos.set(posAcc.getArray() as Float32Array);
      const nextNorm = new Float32Array(nextCount * 3);
      nextNorm.set(normAcc.getArray() as Float32Array);
      const nextUv = new Float32Array(nextCount * 2);
      nextUv.set(uvAcc.getArray() as Float32Array);
      for (let i = 0; i < extraVerts.length; i++) {
        const [x, y, z] = extraVerts[i]!;
        nextPos[(oldCount + i) * 3] = x;
        nextPos[(oldCount + i) * 3 + 1] = y;
        nextPos[(oldCount + i) * 3 + 2] = z;
        nextNorm[(oldCount + i) * 3 + 1] = 1;
        nextUv[(oldCount + i) * 2] = 0.5;
        nextUv[(oldCount + i) * 2 + 1] = 0.5;
      }
      posAcc.setArray(nextPos);
      normAcc.setArray(nextNorm);
      uvAcc.setArray(nextUv);
      if (tanAcc) {
        const nextTan = new Float32Array(nextCount * 4);
        nextTan.set(tanAcc.getArray() as Float32Array);
        for (let i = 0; i < extraVerts.length; i++) {
          nextTan[(oldCount + i) * 4] = 1;
          nextTan[(oldCount + i) * 4 + 3] = 1;
        }
        tanAcc.setArray(nextTan);
      }
      if (colAcc) {
        const nextCol = new Float32Array(nextCount * 4);
        nextCol.set(colAcc.getArray() as Float32Array);
        for (let i = 0; i < extraVerts.length; i++) {
          nextCol[(oldCount + i) * 4 + 3] = 1;
        }
        colAcc.setArray(nextCol);
      }
      const oldIdx = Array.from(idxAcc.getArray() as Uint16Array | Uint32Array);
      for (const [a, b, c] of extraTris) oldIdx.push(a, b, c);
      idxAcc.setArray(new Uint32Array(oldIdx));
      return oldCount;
    };

    const shellBase = shellPrim.getAttribute("POSITION")!.getCount();
    const shellCorners: [number, number, number][] = [
      [-0.98, -0.01, -1.50], [0.98, -0.01, -1.50], [0.98, 1.06, -1.50], [-0.98, 1.06, -1.50],
      [-0.98, -0.01, 1.50],  [0.98, -0.01, 1.50],  [0.98, 1.06, 1.50],  [-0.98, 1.06, 1.50],
    ];
    const sb = (k: number) => shellBase + k;
    const shellTris: [number, number, number][] = [
      [sb(0), sb(2), sb(1)], [sb(0), sb(3), sb(2)],
      [sb(4), sb(5), sb(6)], [sb(4), sb(6), sb(7)],
      [sb(0), sb(4), sb(7)], [sb(0), sb(7), sb(3)],
      [sb(1), sb(2), sb(6)], [sb(1), sb(6), sb(5)],
      [sb(3), sb(7), sb(6)], [sb(3), sb(6), sb(2)],
      [sb(0), sb(1), sb(5)], [sb(0), sb(5), sb(4)],
      [0, sb(0), 1], // Weld shell to chassis
    ];
    appendGeometry(shellPrim, shellCorners, shellTris);
    const enclosedShellGlb = await encodeDraco(shellDoc);

    const shellRes = await separateVehicleWheelsZeroBlender(enclosedShellGlb, { draco: true, requireDraco: true });
    expect(shellRes.separated).toBe(false);
    expect(shellRes.status).toBe("fused-unseparable");
    expect(shellRes.bytes.equals(enclosedShellGlb)).toBe(true);
    expect(shellRes.fallbackReason).toMatch(/^outer-wheel-(?:occluded-by-shell|annulus-obstructed)-/);
    expect(shellRes.reason).toContain(shellRes.fallbackReason!);

    // Repro 2: 2-triangle stationary fender welded to two outer-tread vertices of RR (r = 0.33m).
    const fenderDoc = await io.readBinary(baseKart);
    const fenderPrim = fenderDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const posAcc = fenderPrim.getAttribute("POSITION")!;
    const rrCenterY = 0.33;
    const rrCenterZ = 0.88;
    const rrTreadVerts: number[] = [];
    const tmp = [0, 0, 0];
    for (let i = 0; i < posAcc.getCount(); i++) {
      posAcc.getElement(i, tmp);
      if (tmp[0]! > 0.62 && tmp[0]! < 0.96) {
        const r = Math.hypot(tmp[1]! - rrCenterY, tmp[2]! - rrCenterZ);
        if (r > 0.32 && r < 0.35 && tmp[1]! > rrCenterY + 0.28) {
          rrTreadVerts.push(i);
          if (rrTreadVerts.length >= 2) break;
        }
      }
    }
    expect(rrTreadVerts).toHaveLength(2);
    const fBase = posAcc.getCount();
    appendGeometry(
      fenderPrim,
      [
        [0.74, rrCenterY + 0.48, rrCenterZ - 0.14],
        [0.84, rrCenterY + 0.48, rrCenterZ + 0.14],
      ],
      [
        [rrTreadVerts[0]!, fBase, fBase + 1],
        [rrTreadVerts[0]!, fBase + 1, rrTreadVerts[1]!],
      ],
    );
    const fenderGlb = await encodeDraco(fenderDoc);

    const fenderRes = await separateVehicleWheelsZeroBlender(fenderGlb, { draco: true, requireDraco: true });
    expect(fenderRes.separated).toBe(false);
    expect(fenderRes.status).toBe("fused-unseparable");
    expect(fenderRes.bytes.equals(fenderGlb)).toBe(true);
    expect(fenderRes.fallbackReason).toBe("non-axle-wheel-weld-seam-RR");
    expect(fenderRes.reason).toMatch(/^(?:welded-single-component|no-discrete-wheel-components):non-axle-wheel-weld-seam-RR$/);
  }, 30_000);

  it("preserves KHR_materials_variants mappings across all split primitives under Draco and fails closed on unknown primitive extensions (P1-2)", async () => {
    const { io } = await createConfiguredNodeIO(false);

    const attachBlueVariant = async (rawGlb: Buffer): Promise<Buffer> => {
      const doc = await io.readBinary(rawGlb);
      const variantsExt = doc.createExtension(KHRMaterialsVariants);
      const blueVariant = variantsExt.createVariant("Blue");
      const blueMat = doc
        .createMaterial("BluePaint")
        .setBaseColorFactor([0.1, 0.32, 0.92, 1])
        .setMetallicFactor(0.5)
        .setRoughnessFactor(0.28);
      for (const mesh of doc.getRoot().listMeshes()) {
        for (const prim of mesh.listPrimitives()) {
          const mapping = variantsExt.createMapping().addVariant(blueVariant).setMaterial(blueMat);
          const list = variantsExt.createMappingList().addMapping(mapping);
          prim.setExtension("KHR_materials_variants", list);
        }
      }
      return Buffer.from(await io.writeBinary(doc));
    };

    // 1. Cylindrical fallback path with 3 PBR textures + KHR_materials_variants + forced Draco.
    const fusedWithVariants = await attachBlueVariant(
      await buildFusedOpenWheelVehicleGlb({ draco: false, includeTextures: true }),
    );
    const beforeTexShas = inspectGlbTextureAudit(fusedWithVariants).map((t) => t.sha256);
    expect(beforeTexShas.length).toBeGreaterThanOrEqual(3);

    const fusedSep = await separateVehicleWheelsZeroBlender(fusedWithVariants, { draco: true, requireDraco: true });
    expect(fusedSep.separated).toBe(true);
    expect(fusedSep.separationMethod).toBe("cylindrical-open-wheels");
    expect(fusedSep.dracoCoverage.fullCoverage).toBe(true);
    expect(fusedSep.texturesPreserved).toBe(true);
    expect(inspectGlbTextureAudit(fusedSep.bytes).map((t) => t.sha256)).toEqual(beforeTexShas);

    const outDoc = await io.readBinary(fusedSep.bytes);
    const outPrims = outDoc.getRoot().listMeshes().flatMap((m) => m.listPrimitives());
    expect(outPrims.length).toBe(5); // 1 chassis + 4 wheels
    for (const prim of outPrims) {
      const ml = prim.getExtension<MappingList>("KHR_materials_variants");
      expect(ml, "Every split primitive must retain KHR_materials_variants MappingList").not.toBeNull();
      const mappings = ml!.listMappings();
      expect(mappings).toHaveLength(1);
      expect(mappings[0]!.getMaterial()?.getName()).toBe("BluePaint");
      expect(mappings[0]!.listVariants().map((v) => v.getName())).toEqual(["Blue"]);
    }

    // 2. Discrete connected-component path also preserves KHR_materials_variants.
    const discreteWithVariants = await attachBlueVariant(
      await buildSingleMeshDiscreteWheelVehicleGlb({ draco: false, includeTextures: true }),
    );
    const discreteSep = await separateVehicleWheelsZeroBlender(discreteWithVariants, { draco: true, requireDraco: true });
    expect(discreteSep.separated).toBe(true);
    expect(discreteSep.separationMethod).toBe("connected-components");
    const discDoc = await io.readBinary(discreteSep.bytes);
    for (const prim of discDoc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())) {
      const ml = prim.getExtension<MappingList>("KHR_materials_variants");
      expect(ml).not.toBeNull();
      expect(ml!.listMappings()[0]!.getMaterial()?.getName()).toBe("BluePaint");
    }

    // 3. Unknown primitive-level extension MUST fail closed and return untouched original bytes.
    const rawFused = await buildFusedOpenWheelVehicleGlb({ draco: false, includeTextures: false });
    const jsonLen = rawFused.readUInt32LE(12);
    const rawJson = JSON.parse(rawFused.subarray(20, 20 + jsonLen).toString("utf8")) as {
      extensionsUsed?: string[];
      meshes: Array<{ primitives: Array<{ extensions?: Record<string, unknown> }> }>;
    };
    rawJson.extensionsUsed = [...(rawJson.extensionsUsed ?? []), "VENDOR_custom_prim_ext"];
    rawJson.meshes[0]!.primitives[0]!.extensions = {
      ...(rawJson.meshes[0]!.primitives[0]!.extensions ?? {}),
      VENDOR_custom_prim_ext: { customTag: 1 },
    };
    const nextJsonBuf = Buffer.from(JSON.stringify(rawJson));
    const jsonPad = Buffer.alloc((4 - (nextJsonBuf.length % 4)) % 4, 0x20);
    const nextJsonChunk = Buffer.concat([nextJsonBuf, jsonPad]);
    const binSection = rawFused.subarray(20 + jsonLen);
    const header = Buffer.alloc(20);
    header.write("glTF", 0, "ascii");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + nextJsonChunk.length + binSection.length, 8);
    header.writeUInt32LE(nextJsonChunk.length, 12);
    header.writeUInt32LE(0x4e4f534a, 16);
    const unknownExtGlb = Buffer.concat([header, nextJsonChunk, binSection]);

    const extRes = await separateVehicleWheelsZeroBlender(unknownExtGlb, { draco: true });
    expect(extRes.separated).toBe(false);
    expect(extRes.status).toBe("rejected-geometry");
    expect(extRes.reason).toBe("unsupported-primitive-extension:VENDOR_custom_prim_ext");
    expect(extRes.bytes.equals(unknownExtGlb)).toBe(true);
  }, 30_000);

  it("prunes disconnected bumper debris near rear tires, handles gently oval AI tires (<5%) within strict <10mm drift, and still rejects >5% oval shapes (P1-3)", async () => {
    const { io } = await createConfiguredNodeIO(false);

    const buildNoisyKart = async (rearOvalRatio: number, includeInnerBumperDebris: boolean): Promise<Buffer> => {
      const baseGlb = await buildFusedOpenWheelVehicleGlb({ draco: false, includeTextures: true });
      const doc = await io.readBinary(baseGlb);
      const prim = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
      const posAcc = prim.getAttribute("POSITION")!;
      const posArr = posAcc.getArray() as Float32Array;
      // Gently deform RL/RR vertices in Z around cz=0.88 to simulate real AI-generated tire ovality.
      for (let i = 0; i < posAcc.getCount(); i++) {
        const x = posArr[i * 3]!;
        const y = posArr[i * 3 + 1]!;
        const z = posArr[i * 3 + 2]!;
        if (Math.abs(x) >= 0.60 && z >= 0.50 && Math.hypot(y - 0.33, z - 0.88) <= 0.35) {
          posArr[i * 3 + 2] = 0.88 + (z - 0.88) * (1 - rearOvalRatio);
        }
      }
      posAcc.setArray(posArr);

      // Inject disconnected peripheral bumper/exhaust slivers inside the RL/RR radial capture margin
      // (mimicking real Voxa kart rear diffuser fragments at r = 1.03*R near inner sidewall).
      if (includeInnerBumperDebris) {
        const normAcc = prim.getAttribute("NORMAL")!;
        const uvAcc = prim.getAttribute("TEXCOORD_0")!;
        const tanAcc = prim.getAttribute("TANGENT");
        const colAcc = prim.getAttribute("COLOR_0");
        const idxAcc = prim.getIndices()!;
        const oldCount = posAcc.getCount();
        const extraVerts: [number, number, number][] = [
          [-0.635, 0.27, 0.88 + 0.336], [-0.648, 0.28, 0.88 + 0.334], [-0.635, 0.25, 0.88 + 0.330],
          [0.635, 0.27, 0.88 + 0.336],  [0.648, 0.28, 0.88 + 0.334],  [0.635, 0.25, 0.88 + 0.330],
        ];
        const nextCount = oldCount + extraVerts.length;
        const nextPos = new Float32Array(nextCount * 3);
        nextPos.set(posAcc.getArray() as Float32Array);
        const nextNorm = new Float32Array(nextCount * 3);
        nextNorm.set(normAcc.getArray() as Float32Array);
        const nextUv = new Float32Array(nextCount * 2);
        nextUv.set(uvAcc.getArray() as Float32Array);
        for (let i = 0; i < extraVerts.length; i++) {
          const [x, y, z] = extraVerts[i]!;
          nextPos[(oldCount + i) * 3] = x;
          nextPos[(oldCount + i) * 3 + 1] = y;
          nextPos[(oldCount + i) * 3 + 2] = z;
          nextNorm[(oldCount + i) * 3 + 2] = 1;
          nextUv[(oldCount + i) * 2] = 0.5;
          nextUv[(oldCount + i) * 2 + 1] = 0.5;
        }
        posAcc.setArray(nextPos);
        normAcc.setArray(nextNorm);
        uvAcc.setArray(nextUv);
        if (tanAcc) {
          const nextTan = new Float32Array(nextCount * 4);
          nextTan.set(tanAcc.getArray() as Float32Array);
          for (let i = 0; i < extraVerts.length; i++) {
            nextTan[(oldCount + i) * 4] = 1;
            nextTan[(oldCount + i) * 4 + 3] = 1;
          }
          tanAcc.setArray(nextTan);
        }
        if (colAcc) {
          const nextCol = new Float32Array(nextCount * 4);
          nextCol.set(colAcc.getArray() as Float32Array);
          for (let i = 0; i < extraVerts.length; i++) {
            nextCol[(oldCount + i) * 4 + 3] = 1;
          }
          colAcc.setArray(nextCol);
        }
        const oldIdx = Array.from(idxAcc.getArray() as Uint16Array | Uint32Array);
        oldIdx.push(oldCount, oldCount + 1, oldCount + 2, oldCount + 3, oldCount + 4, oldCount + 5);
        idxAcc.setArray(new Uint32Array(oldIdx));
      }

      return Buffer.from(await io.writeBinary(doc));
    };

    // 1. Real-world AI kart regime: 3.8% rear ovality (<5%) + peripheral bumper debris -> cleanly pruned & passes <10mm!
    const noisyValid = await buildNoisyKart(0.038, true);
    const validRes = await separateVehicleWheelsZeroBlender(noisyValid, { draco: true, requireDraco: true });
    expect(validRes.separated, validRes.reason).toBe(true);
    expect(validRes.separationMethod).toBe("cylindrical-open-wheels");
    expect(validRes.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(validRes.dracoCoverage.fullCoverage).toBe(true);
    const validInspect = await inspectGlbBufferAsync(validRes.bytes);
    expect(assessGlbRuntimeIntake(validRes.bytes, { profile: "articulated-vehicle", inspection: validInspect }).status)
      .toBe("eligible-for-scene-review");

    // Verify decoded wheel vertices strictly pass <5% circularity, <5mm center offset, <10mm spin drift,
    // and that the peripheral debris sliver at r=0.336 was NOT left inside Wheel_RL/Wheel_RR!
    const outDoc = await io.readBinary(validRes.bytes);
    for (const slot of ["FL", "FR", "RL", "RR"] as const) {
      const node = outDoc.getRoot().listNodes().find((n) => n.getName() === `Wheel_${slot}`)!;
      const pts: number[] = [];
      const v = [0, 0, 0];
      for (const prim of node.getMesh()!.listPrimitives()) {
        const pos = prim.getAttribute("POSITION")!;
        for (let i = 0; i < pos.getCount(); i++) {
          pos.getElement(i, v);
          pts.push(v[0]!, v[1]!, v[2]!);
        }
      }
      const spin = measureWheelSpinEccentricity(pts, [0, 0, 0]);
      expect(spin.aspectDelta).toBeLessThan(0.05);
      expect(spin.centerOffsetY).toBeLessThan(0.005);
      expect(spin.centerOffsetZ).toBeLessThan(0.005);
      expect(spin.minYDrift).toBeLessThan(0.01);
      expect(spin.maxYDrift).toBeLessThan(0.01);
    }

    // 2. Genuinely non-circular (>5% oval: 6%) MUST still fail closed — circularization never cheats the 5% gate!
    const overlyOval = await buildNoisyKart(0.06, false);
    const ovalRes = await separateVehicleWheelsZeroBlender(overlyOval, { draco: true });
    expect(ovalRes.separated).toBe(false);
    expect(ovalRes.bytes.equals(overlyOval)).toBe(true);
    expect(ovalRes.fallbackReason).toMatch(/wheel-eccentricity-failed|outer-circle-fit-failed/);
  }, 30_000);
});
