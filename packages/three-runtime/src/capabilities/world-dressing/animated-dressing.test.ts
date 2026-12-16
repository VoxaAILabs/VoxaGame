import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { ContactBus, type ContactEvent } from "../../contact-bus.js";
import {
  createInstancedDressing,
  createMechanicalCueDriver,
  mergeRigidDressing,
  type MechanicalCue,
  type RigidDressingSource,
} from "./index.js";

function fixture() {
  const parent = new THREE.Group();
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshStandardMaterial();
  function part(id: string, x = 0, mesh: THREE.Mesh = new THREE.Mesh(geometry, material)): RigidDressingSource {
    mesh.position.x = x;
    parent.add(mesh);
    return { id, mesh, decorative: true, editUnit: "unit", fixed: true };
  }
  return { parent, geometry, material, part };
}

describe("instanced dressing", () => {
  it("buckets local cells by geometry, material identity, parent, edit unit and draw state", () => {
    const { part, geometry, material, parent } = fixture();
    parent.position.x = 42;
    const a = part("a", 1);
    const b = part("b", 3.9);
    const below = part("below", -0.1);
    below.mesh.position.setY(-4).setZ(4);
    const otherMaterial = new THREE.MaterialLoader().parse(material.toJSON());
    expect(otherMaterial.uuid).toBe(material.uuid);
    const painted = part("painted", 2, new THREE.Mesh(geometry, otherMaterial));
    const otherGeometry = part("other", 1, new THREE.Mesh(geometry.clone(), material));
    const shadow = part("shadow");
    shadow.mesh.castShadow = true;
    const elsewhere = part("elsewhere");
    new THREE.Group().add(elsewhere.mesh);
    const sources = [a, b, below, painted, otherGeometry, shadow, elsewhere, { ...part("adjacent"), editUnit: "next" }];
    const handle = createInstancedDressing(sources, 4);
    expect(handle.rejected).toEqual([]);
    expect(handle.chunks.map(c => c.sources.map(s => s.id))).toEqual([
      ["a", "b"], ["below"], ["painted"], ["other"], ["shadow"], ["elsewhere"], ["adjacent"],
    ]);
    const chunk = handle.chunks[0]!;
    expect(chunk.cell).toEqual([0, 0, 0]);
    expect(handle.chunks[1]!.cell).toEqual([-1, -1, 1]);
    expect(handle.chunks[4]!.mesh.castShadow).toBe(true);
    expect(chunk.mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(chunk.mesh.parent).toBe(parent);
    expect(chunk.mesh.material).toBe(material);
    expect(chunk.mesh.geometry).toBe(geometry);
    expect(chunk.mesh.count).toBe(2);
    expect(chunk.mesh.instanceMatrix.usage).toBe(THREE.DynamicDrawUsage);
    expect(chunk.sources[1]).toBe(b);
    expect(sources.every(s => !s.mesh.visible)).toBe(true);
    handle.dispose();
    expect(sources.every(s => s.mesh.visible)).toBe(true);
  });

  it("writes only changed instance matrices, synchronizes both bounds and restores the latest pose", () => {
    const { part, geometry, material, parent } = fixture();
    const a = part("a", 0.1), b = part("b", 2), c = part("c", 9);
    const originals = [...parent.children];
    const handle = createInstancedDressing([a, b, c], 8);
    const mesh = handle.chunks[0]!.mesh;
    const other = handle.chunks[1]!.mesh;
    const write = vi.spyOn(mesh, "setMatrixAt");
    const untouched = vi.spyOn(other, "computeBoundingSphere");
    const box = vi.spyOn(mesh, "computeBoundingBox");
    const free = vi.spyOn(mesh, "dispose");
    const freeGeometry = vi.spyOn(geometry, "dispose");
    const freeMaterial = vi.spyOn(material, "dispose");
    expect(handle.update(["unknown", "a", "b"])).toBe(0);
    b.mesh.position.set(32, -7, 3);
    b.mesh.scale.set(1, 3, 1);
    expect(handle.update(["b", "b"])).toBe(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(1, b.mesh.matrix);
    expect(mesh.instanceMatrix.version).toBe(1);
    expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 16, count: 16 }]);
    expect(box).toHaveBeenCalledTimes(1);
    expect(untouched).not.toHaveBeenCalled();
    const pose = new THREE.Matrix4();
    mesh.getMatrixAt(1, pose);
    expect(pose.equals(b.mesh.matrix)).toBe(true);
    const corner = new THREE.Vector3(32.5, -8.5, 3.5);
    expect(mesh.boundingBox!.containsPoint(corner)).toBe(true);
    expect(mesh.boundingSphere!.containsPoint(corner)).toBe(true);
    a.mesh.position.x = 1;
    b.mesh.position.x = 3;
    expect(handle.update(["a", "b"])).toBe(2);
    expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 32 }]);
    expect(mesh.boundingBox!.max.x).toBe(3.5);
    expect(mesh.boundingSphere!.containsPoint(corner)).toBe(false);
    expect(mesh.instanceMatrix.version).toBe(2);
    expect(box).toHaveBeenCalledTimes(2);
    handle.rebuild([a, c]);
    expect(b.mesh.visible).toBe(true);
    expect(b.mesh.position.x).toBe(3);
    expect(handle.update(["b"])).toBe(0);
    expect(mesh.parent).toBeNull();
    expect(free).toHaveBeenCalledTimes(1);
    const remaining = handle.chunks.map(c => vi.spyOn(c.mesh, "dispose"));
    handle.dispose();
    handle.dispose();
    expect(remaining.every(spy => spy.mock.calls.length === 1)).toBe(true);
    expect(freeGeometry).not.toHaveBeenCalled();
    expect(freeMaterial).not.toHaveBeenCalled();
    expect(parent.children).toEqual(originals);
    expect(handle.update(["a"])).toBe(0);
  });

  it("rejects ambiguous ids, repeated meshes, unsupported transforms and invalid cell sizes", () => {
    const { part } = fixture();
    const repeated = part("repeated");
    const reflected = part("reflection");
    reflected.mesh.scale.x = -1;
    const shear = part("shear");
    shear.mesh.matrixAutoUpdate = false;
    shear.mesh.matrix.makeShear(0.1, 0, 0, 0, 0, 0);
    const sources = [part("same"), part("same"), repeated, { ...repeated, id: "alias" }, reflected, shear];
    expect(() => createInstancedDressing(sources, 0)).toThrow(RangeError);
    const handle = createInstancedDressing(sources, 8);
    expect(handle.chunks).toHaveLength(0);
    expect(handle.rejected.map(r => r.reason)).toEqual([
      "identity", "identity", "identity", "identity", "transform", "transform",
    ]);
    expect(sources.every(s => s.mesh.visible)).toBe(true);
  });

  it("restores standard rendering for newly selectable and singular instances", () => {
    const { part } = fixture();
    const a = part("a"), b = part("b");
    const handle = createInstancedDressing([a, b], 5);
    a.mesh.userData.pressmakeSelectable = { objectId: "a" };
    b.mesh.scale.y = 0;
    handle.update(["a", "b"]);
    expect(handle.rejected.map(r => r.source)).toEqual([a, b]);
    expect(a.mesh.visible && b.mesh.visible).toBe(true);
    expect(handle.chunks).toHaveLength(0);
  });

  it("rechecks deformation on dirty instances and keeps originals available for rebuild", () => {
    const { part, geometry } = fixture();
    const a = part("a");
    const handle = createInstancedDressing([a], 8);
    geometry.morphAttributes.position = [geometry.getAttribute("position")];
    handle.update(["a"]);
    expect(handle.rejected).toEqual([{ source: a, reason: "geometry" }]);
    expect(a.mesh.visible).toBe(true);
    delete geometry.morphAttributes.position;
    a.mesh.position.x = 18;
    handle.rebuild();
    expect(handle.chunks[0]!.cell).toEqual([2, 0, 0]);
    expect(handle.chunks[0]!.sources[0]).toBe(a);
    handle.dispose();
  });
});

describe("dressing eligibility", () => {
  it.each([
    "unverified", "interaction", "editable", "collision", "slot", "nested slot", "selection", "pm", "unknown",
    "skinned", "skin attributes", "morph", "dynamic vertices", "animation", "children", "material array", "displacement", "partial draw",
  ])("keeps %s on the original path in both modes", kind => {
    const { part, parent, geometry, material } = fixture();
    const good = part("good");
    let source = part("test", 1, kind === "skinned" ? new THREE.SkinnedMesh(geometry, material) : undefined);
    switch (kind) {
      case "unverified": source = { mesh: source.mesh, id: "test", editUnit: "unit", fixed: true }; break;
      case "interaction": source = { ...source, interactive: true }; break;
      case "editable": source = { ...source, editable: true }; break;
      case "collision": source = { ...source, collision: true }; break;
      case "slot": source = { ...source, slotId: "prop" }; break;
      case "nested slot": new THREE.Group().add(parent).userData.assetSlotId = "prop"; break;
      case "selection": source.mesh.userData.pressmakeSelectable = true; break;
      case "pm": parent.userData.pm = { objectId: "root" }; break;
      case "unknown": source.mesh.userData.unchecked = true; break;
      case "skin attributes": geometry.setAttribute("skinIndex", geometry.getAttribute("position")); break;
      case "morph": geometry.morphAttributes.position = [geometry.getAttribute("position")]; break;
      case "dynamic vertices": (geometry.getAttribute("position") as THREE.BufferAttribute).setUsage(THREE.DynamicDrawUsage); break;
      case "animation": source.mesh.animations.push(new THREE.AnimationClip()); break;
      case "children": source.mesh.add(new THREE.Group()); break;
      case "material array": source.mesh.material = [material]; break;
      case "displacement": material.displacementMap = new THREE.Texture(); break;
      case "partial draw": geometry.setDrawRange(3, 3); break;
    }
    const handle = createInstancedDressing([good, source], 8);
    expect(handle.rejected.some(r => r.source === source)).toBe(true);
    expect(source.mesh.visible).toBe(true);
    expect(source.mesh.parent).toBe(parent);
    handle.dispose();
    const unit = mergeRigidDressing([good, source]);
    expect(unit.rejected).toHaveLength(2);
    expect(unit.mesh).toBeNull();
    expect(good.mesh.visible && source.mesh.visible).toBe(true);
    expect(parent.children).toEqual([good.mesh, source.mesh]);
  });
});

describe("rigid dressing", () => {
  it("can remove a part during rebuild without losing the undo target from a mutable input array", () => {
    const { part } = fixture();
    const a = part("a"), b = part("b"), c = part("c");
    const sources = [a, b, c];
    const unit = mergeRigidDressing(sources);
    sources.pop();
    const replacement = unit.rebuild(sources);
    expect(c.mesh.visible).toBe(true);
    expect(replacement.mesh).toBeInstanceOf(THREE.Mesh);
    expect(replacement.sources).toEqual([a, b]);
    replacement.dispose();
    expect(a.mesh.visible && b.mesh.visible).toBe(true);
  });

  it("bakes local positions, inverse-transpose normals and mirror winding while following the parent", () => {
    const { part, parent, material } = fixture();
    parent.position.set(30, 2, 10);
    parent.rotation.y = 0.6;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 1], 3));
    geometry.computeVertexNormals();
    const a = part("a", 2, new THREE.Mesh(geometry, material));
    const b = part("b", 3);
    a.mesh.rotation.z = 0.4;
    a.mesh.scale.set(-1, 2, 3);
    const result = mergeRigidDressing([a, b]);
    const mesh = result.mesh!;
    expect(result.rejected).toEqual([]);
    expect(mesh.parent).toBe(parent);
    expect(mesh.material).toBe(material);
    expect(mesh.geometry.index!.array.slice(0, 3)).toEqual(new Uint16Array([0, 2, 1]));
    const p = new THREE.Vector3().fromBufferAttribute(mesh.geometry.getAttribute("position"), 2);
    const n = new THREE.Vector3().fromBufferAttribute(mesh.geometry.getAttribute("normal"), 2);
    const expected = new THREE.Vector3(0, 1, 1).applyMatrix4(a.mesh.matrix);
    const normal = new THREE.Vector3(0, -1, 1).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(a.mesh.matrix));
    expect(p.distanceTo(expected)).toBeLessThan(1e-6);
    expect(n.distanceTo(normal)).toBeLessThan(1e-6);
    parent.rotation.y += 0.8;
    parent.position.x += 6;
    parent.updateMatrixWorld();
    expect(p.applyMatrix4(mesh.matrixWorld).distanceTo(expected.applyMatrix4(parent.matrixWorld))).toBeLessThan(1e-6);
    expect(a.mesh.visible || b.mesh.visible).toBe(false);
    const free = vi.spyOn(mesh.geometry, "dispose");
    const freeInput = vi.spyOn(geometry, "dispose");
    a.mesh.position.x = 4;
    const next = result.rebuild();
    expect(free).toHaveBeenCalledTimes(1);
    expect(next.mesh!.geometry.getAttribute("position").getX(0)).toBe(4);
    expect(mesh.parent).toBeNull();
    result.dispose();
    expect(a.mesh.visible).toBe(false);
    next.dispose();
    next.dispose();
    expect(freeInput).not.toHaveBeenCalled();
    expect(parent.children).toEqual([a.mesh, b.mesh]);
    expect(a.mesh.visible && b.mesh.visible).toBe(true);
  });

  it.each(["parent", "unit", "material", "moving", "extra UV", "duplicate", "draw state"])(
    "rejects the whole unit for a conflicting %s", kind => {
      const { part, material } = fixture();
      const a = part("a");
      let b = part("b");
      switch (kind) {
        case "parent": new THREE.Group().add(b.mesh); break;
        case "unit": b = { ...b, editUnit: "other" }; break;
        case "material": b.mesh.material = material.clone(); break;
        case "moving": b = { ...b, fixed: false }; break;
        case "extra UV": b.mesh.geometry.setAttribute("uv1", b.mesh.geometry.getAttribute("uv")); break;
        case "duplicate": b = { ...b, id: "a" }; break;
        case "draw state": b.mesh.layers.set(1); break;
      }
      const unit = mergeRigidDressing([a, b]);
      expect(unit.mesh).toBeNull();
      expect(unit.rejected).toHaveLength(2);
      expect(a.mesh.visible && b.mesh.visible).toBe(true);
    },
  );
});

describe("mechanical cues", () => {
  it("primes silently and deduplicates repeated indices, skipped steps, reversals and stale ticks", () => {
    const playCue = vi.fn(() => true);
    const onPulse = vi.fn<(cue: MechanicalCue) => void>();
    const onHighlight = vi.fn<(cue: MechanicalCue) => void>();
    const driver = createMechanicalCueDriver({ playCue, onPulse, onHighlight });
    expect(driver.step(0, 0)).toBe(false);
    expect(driver.step(1, 3, 0.4)).toBe(true);
    expect(driver.step(1, 4)).toBe(false);
    expect(driver.step(5, 3)).toBe(false);
    expect(driver.step(4, 2)).toBe(false);
    expect(driver.step(6, 1.5)).toBe(false);
    expect(driver.step(6, -1)).toBe(true);
    expect(playCue.mock.calls).toEqual([["gear_lock_click", { intensity: 0.4 }], ["gear_lock_click", { intensity: 1 }]]);
    expect(onPulse.mock.calls[0]![0]).toBe(onHighlight.mock.calls[0]![0]);
    expect(onPulse.mock.calls[0]![0]).toEqual({ tick: 1, index: 3, intensity: 0.4 });
    driver.reset();
    expect(driver.step(0, 0)).toBe(false);
    expect(driver.step(1, -1)).toBe(true);
    expect(onHighlight).toHaveBeenCalledTimes(3);
  });

  it("respects independent live preferences across reset and shares the authoritative ContactBus event", () => {
    const bus = new ContactBus();
    const playCue = vi.fn(() => true);
    const onPulse = vi.fn();
    const onHighlight = vi.fn();
    const driver = createMechanicalCueDriver({
      playCue, cue: "collision_thud", onPulse, onHighlight, muted: true, reducedMotion: true,
    });
    const unsubscribe = bus.subscribe(driver.onContact);
    const hit: ContactEvent = {
      kind: "land", tick: 10, simTick: 1, intensity: 0.6, surface: "stone", speed: 2,
      position: [0, 0, 0], normal: [0, 1, 0], velocity: [0, -2, 0],
    };
    bus.emit(hit);
    bus.emit({ ...hit, tick: 11 });
    expect(playCue).not.toHaveBeenCalled();
    expect(onPulse).not.toHaveBeenCalled();
    expect(onHighlight).toHaveBeenCalledTimes(1);
    expect(onHighlight.mock.calls[0]![0].contact).toBe(hit);
    driver.setMuted(false);
    bus.emit({ ...hit, simTick: 2 });
    expect(playCue).toHaveBeenCalledExactlyOnceWith("collision_thud", { intensity: 0.6 });
    expect(onPulse).not.toHaveBeenCalled();
    driver.setMuted(true);
    driver.setReducedMotion(false);
    driver.reset();
    bus.emit(hit);
    expect(playCue).toHaveBeenCalledTimes(1);
    expect(onPulse).toHaveBeenCalledTimes(1);
    expect(onHighlight).toHaveBeenCalledTimes(3);
    unsubscribe();
    bus.emit({ ...hit, simTick: 3 });
    expect(onHighlight).toHaveBeenCalledTimes(3);
  });
});
