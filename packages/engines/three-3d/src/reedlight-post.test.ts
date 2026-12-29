import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { buildSkiff } from "../templates/reedlight-post/src/game/boat.js";
import { createCapys } from "../templates/reedlight-post/src/game/capy.js";
import { STEP, capturePose, createRun, interpolatePose, tickRun } from "../templates/reedlight-post/src/game/state.js";

it("Reedlight Post holds both grips through catch, drive, finish, recovery and feathering on the exported crew", async () => {
  const data = await readFile(new URL("../templates/reedlight-post/assets/models/capybara.glb", import.meta.url));
  const scene = new T.Scene(),
    wood = new T.MeshStandardMaterial();
  const skiff = buildSkiff(scene, wood, wood);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  // Node does not decode WebP. Geometry, pivots and the rig use the shipped GLB.
  const textures = vi.spyOn(T.TextureLoader.prototype, "loadAsync").mockResolvedValue(new T.Texture());
  const crew = createCapys(scene, skiff, false, () => loader.parseAsync(Uint8Array.from(data).buffer, ""));
  try {
    await crew.ready;
  } finally {
    textures.mockRestore();
  }
  const run = createRun(42, "main", "playing");
  const a = new T.Vector3(),
    b = new T.Vector3(),
    v = new T.Vector3();
  const line = new T.Line3(),
    toDeck = new T.Matrix4(),
    relative = new T.Matrix4();
  const hull = skiff.deck.children[0] as T.Mesh;
  const targets = ["Coat", "Pelt", "Mask", "Hocks", "Kerchief"].map((name) => skiff.pilot.getObjectByName(name) as T.Mesh);
  let minHull = Infinity,
    minBody = Infinity,
    maxGap = 0,
    wet = 0,
    dry = 0;
  for (const [pull, helm] of [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, -1],
    [-1, 0],
    [0, 1],
    [0, -1],
    [-1, -1],
    [-1, 1],
  ] as const) {
    for (let frame = 0; frame < 192; frame++) {
      run.stroke = (frame * Math.PI) / 24;
      run.pull = pull;
      run.helm = helm;
      run.turn = helm * 1.55;
      run.yaw += 0.017;
      const time = run.tick++ * STEP;
      run.x = frame >= 144 ? 26.71 : 0;
      skiff.animate(run, time, STEP);
      crew.update(run, time);
      skiff.root.updateMatrixWorld(true);
      toDeck.copy(skiff.deck.matrixWorld).invert();
      for (const oar of skiff.oars) {
        const hand = oar.grip.getObjectByName("Mitt")!;
        maxGap = Math.max(maxGap, hand.getWorldPosition(a).distanceTo(oar.handle.getWorldPosition(b)));
        if (oar.world.y < 0.058) wet++;
        else dry++;
        // Compute the centre line from actual cylinder dimensions and transforms.
        const gripEnd = (oar.handle.geometry as T.CylinderGeometry).parameters.height * 0.5;
        line.start.set(0, gripEnd + .004, 0).applyMatrix4(oar.handle.matrix).applyMatrix4(oar.group.matrix);
        line.end
          .set(0, -(oar.shaft.geometry as T.CylinderGeometry).parameters.height * 0.5, 0)
          .applyMatrix4(oar.shaft.matrix)
          .applyMatrix4(oar.group.matrix);
        for (const mesh of [hull, ...targets]) {
          relative.multiplyMatrices(toDeck, mesh.matrixWorld);
          const points = mesh.geometry.getAttribute("position");
          for (let i = 0; i < points.count; i++) {
            v.fromBufferAttribute(points, i).applyMatrix4(relative);
            const clearance = line.closestPointToPoint(v, true, a).distanceTo(v) - 0.049;
            if (mesh === hull) minHull = Math.min(minHull, clearance);
            else minBody = Math.min(minBody, clearance);
          }
        }
      }
    }
  }
  expect(wet).toBeGreaterThan(0);
  expect(dry).toBeGreaterThan(0);
  expect(maxGap).toBeLessThan(1e-9);
  expect(minHull).toBeGreaterThan(0.057);
  expect(minBody).toBeGreaterThan(0.01);
  console.info({ maxGap, minHull, minBody, wet, dry });
}, 20000);

it.each([[1000 / 120], [11, 13.7]])("Reedlight Post interpolates independent spring and stroke poses at %f ms", (...intervals) => {
  const make = () => createRun(42, "main", "playing");
  const run = make(),
    previous = make(),
    view = make();
  let accumulator = 0,
    last = -1,
    frames = 0;
  for (let i = 0; i < 225; i++) {
    accumulator += intervals[i % intervals.length]! / 1000;
    while (accumulator >= STEP) {
      capturePose(previous, run);
      tickRun(run, { gas: 1, steer: 0 }, { paddlePower: 7.4, glow: 1.2, waves: 1.1 });
      accumulator -= STEP;
    }
    interpolatePose(view, previous, run, accumulator / STEP);
    if (i > 2) expect(view.stroke).toBeGreaterThan(last);
    last = view.stroke;
    const past = previous.pile.riders[0]!,
      now = run.pile.riders[0]!;
    if (now.mode === "stacked" && past.mode === "stacked") {
      expect(view.pile.riders[0]!.z).toBeCloseTo(past.z + ((now.z - past.z) * accumulator) / STEP, 12);
      frames++;
    }
  }
  expect(frames).toBeGreaterThan(0);
});
