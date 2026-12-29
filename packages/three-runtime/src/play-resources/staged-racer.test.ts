import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";
import type { HeroPresentationHandle } from "../hero-presentation.js";
import { createPlayAssetCache } from "./asset-cache.js";
import { createStagedKartRacerSlot } from "./staged-racer.js";

function car(root = new THREE.Group(), cleanup = () => {}) {
  const setMotion = vi.fn();
  const dispose = vi.fn(cleanup);
  const handle = { root, setMotion, dispose } as unknown as HeroPresentationHandle;
  let resolve!: (value: HeroPresentationHandle) => void;
  let reject!: () => void;
  const load = new Promise<HeroPresentationHandle>((yes, no) => { resolve = yes; reject = no; });
  return { handle, root, dispose, setMotion, load, resolve, reject };
}

function fixture() {
  const scene = new THREE.Scene();
  const slot = createStagedKartRacerSlot(scene, { objectId: "rival" });
  const placeholder = slot.body.children[0]!;
  const vfx = new THREE.Group();
  slot.body.add(vfx);
  const roots = () => slot.body.children.filter(child => child !== vfx);
  const counts: number[] = [];
  for (const type of ["childadded", "childremoved"] as const) {
    slot.body.addEventListener(type, () => counts.push(roots().length));
  }
  return { scene, slot, placeholder, vfx, roots, counts };
}

const motion = { speed: 18, dt: 1 / 60, steer: 0.5 };

describe("staged racer ownership", () => {
  it.each(["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"])("commits only C for %s, including interleaved failures", async order => {
    for (const rejected of ["", "B", "C"]) {
      const { slot, scene, vfx, placeholder, roots, counts } = fixture();
      const { root, body } = slot;
      const jobs = new Map([..."ABC"].map(name => {
        const item = car();
        return [name, { ...item, done: slot.upgradeWith(item.load) }] as const;
      }));
      slot.setMotion(motion);
      let winner = placeholder;
      for (const name of order) {
        const job = jobs.get(name)!;
        if (name === rejected) job.reject();
        else job.resolve(job.handle);
        const wins = name === "C" && name !== rejected;
        expect(await job.done).toBe(wins ? job.handle : null);
        if (wins) winner = job.root;
        expect(roots()).toEqual([winner]);
        expect(job.setMotion).toHaveBeenCalledTimes(wins ? 1 : 0);
        expect(job.dispose).toHaveBeenCalledTimes(wins || name === rejected ? 0 : 1);
      }
      expect(body.parent).toBe(root);
      expect(root.parent).toBe(scene);
      expect(vfx.parent).toBe(body);
      slot.dispose();
      slot.dispose();
      expect(roots()).toHaveLength(0);
      expect(Math.max(...counts)).toBeLessThanOrEqual(1);
      expect(scene.children).toHaveLength(0);
      for (const [name, job] of jobs) expect(job.dispose).toHaveBeenCalledTimes(name === rejected ? 0 : 1);
    }
  });

  it("replays latest motion off scene, retains VFX and isolates throwing observers", async () => {
    const { slot, roots, counts } = fixture();
    const a = car(), b = car();
    await slot.upgradeWith(Promise.resolve(a.handle));
    slot.setMotion({ ...motion, speed: 1 });
    const observed = vi.fn(() => { throw Error("observer"); });
    const done = slot.upgradeWith(b.load, { onUpgraded: observed });
    slot.setMotion(motion);
    const frames: THREE.Object3D[][] = [];
    b.setMotion.mockImplementation(() => frames.push(roots()));
    a.dispose.mockImplementation(() => { frames.push(roots()); });
    b.resolve(b.handle);
    expect(await done).toBe(b.handle);
    expect(frames).toEqual([[a.root], [b.root]]);
    expect(b.setMotion).toHaveBeenCalledWith(motion);
    expect(observed).toHaveBeenCalledWith(b.handle);
    slot.setMotion(motion);
    expect(b.setMotion).toHaveBeenCalledTimes(2);
    slot.dispose();
    expect(Math.max(...counts)).toBe(1);
    for (const item of [a, b]) expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it("rolls back throws from preparation or attachment, including an added event", async () => {
    const { slot, roots, counts } = fixture();
    const a = car(), b = car(), c = car(), d = car();
    slot.setMotion(motion);
    await slot.upgradeWith(Promise.resolve(a.handle));
    b.setMotion.mockImplementation(() => { throw Error("motion"); });
    c.root.addEventListener("added", () => { throw Error("attachment"); });
    const controller = new AbortController();
    d.root.addEventListener("added", () => controller.abort());
    for (const item of [b, c, d]) {
      expect(await slot.upgradeWith(Promise.resolve(item.handle), { signal: controller.signal })).toBeNull();
      expect(roots()).toEqual([a.root]);
      expect(item.dispose).toHaveBeenCalledTimes(1);
      expect(a.dispose).not.toHaveBeenCalled();
    }
    expect(Math.max(...counts)).toBe(1);
    slot.dispose();
  });

  it("never retires an active alias, resurrects retired handles or leaks after disposal", async () => {
    const { slot, roots } = fixture();
    const a = car(), b = car(), late = car();
    const stale = slot.upgradeWith(a.load);
    await slot.upgradeWith(Promise.resolve(a.handle));
    a.resolve(a.handle);
    expect(await stale).toBeNull();
    expect(await slot.upgradeWith(a.load)).toBe(a.handle);
    expect(a.dispose).not.toHaveBeenCalled();
    await slot.upgradeWith(Promise.resolve(b.handle));
    expect(await slot.upgradeWith(a.load)).toBeNull();
    expect(roots()).toEqual([b.root]);
    const done = slot.upgradeWith(late.load);
    slot.dispose();
    late.resolve(late.handle);
    expect(await done).toBeNull();
    expect(await slot.upgradeWith(late.load)).toBeNull();
    for (const item of [a, b, late]) expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it("honors new requests from motion and teardown from an observer", async () => {
    const { slot, roots } = fixture();
    const a = car(), b = car();
    slot.setMotion(motion);
    let next!: Promise<HeroPresentationHandle | null>;
    a.setMotion.mockImplementation(() => {
      next = slot.upgradeWith(b.load, { onUpgraded: () => slot.dispose() });
    });
    expect(await slot.upgradeWith(Promise.resolve(a.handle))).toBeNull();
    b.resolve(b.handle);
    expect(await next).toBeNull();
    expect(roots()).toHaveLength(0);
    for (const item of [a, b]) expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it("retains shared meshes until the last real GLB lease is released", async () => {
    const { slot } = fixture();
    const cache = createPlayAssetCache();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    const dispose = vi.spyOn(mesh.geometry, "dispose");
    const scene = new THREE.Group().add(mesh);
    const acquire = () => cache.acquireGlb({
      url: "kart.glb",
      load: async () => ({ scene, scenes: [scene], animations: [] } as unknown as GLTF),
    });
    const [a, b, sibling] = await Promise.all([acquire(), acquire(), acquire()]);
    await slot.upgradeWith(Promise.resolve(car(a.scene, a.release).handle));
    await slot.upgradeWith(Promise.resolve(car(b.scene, b.release).handle));
    expect(cache.getStats().activeLeases).toBe(2);
    slot.dispose();
    expect(cache.getStats().activeLeases).toBe(1);
    expect(dispose).not.toHaveBeenCalled();
    sibling.release();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(cache.getStats().entryCount).toBe(0);
  });
});
