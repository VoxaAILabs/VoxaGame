import * as THREE from "three";
import type { HeroMotionState, HeroPresentationHandle } from "../hero-presentation.js";

export interface StagedKartRacerSlotOptions {
  readonly objectId: string;
  readonly accentColor?: string | number;
  readonly role?: "player" | "rival";
  readonly castShadow?: boolean;
}

export interface StagedKartRacerSlot {
  /** Stable outer group added to `scene`; receives world position & yaw from physics. */
  readonly root: THREE.Group;
  /** Stable inner body group; receives pitch/roll offsets from physics/stunts. */
  readonly body: THREE.Group;
  readonly upgraded: boolean;
  readonly disposed: boolean;
  /** Forward per-frame kart motion (wheels, drift, driver animation) to stand-in or upgraded GLB. */
  setMotion(motion: HeroMotionState): void;
  /**
   * Attach a background full-detail `HeroPresentationHandle` loader.
   * When resolved (and not cancelled/disposed), seamlessly swaps out the stand-in geometry
   * while preserving identical physics, VFX attachments, and close-up fidelity.
   */
  upgradeWith(
    loadHandle: Promise<HeroPresentationHandle>,
    options?: {
      readonly signal?: AbortSignal;
      readonly castShadow?: boolean;
      readonly onUpgraded?: (handle: HeroPresentationHandle) => void;
    },
  ): Promise<HeroPresentationHandle | null>;
  dispose(): void;
}

function buildStylizedKartStandIn(accentColor: string | number, castShadow: boolean): {
  group: THREE.Group;
  wheels: THREE.Mesh[];
  dispose(): void;
} {
  const group = new THREE.Group();
  group.name = "StagedKartStandIn";

  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  const hullGeo = new THREE.BoxGeometry(1.18, 0.42, 2.25);
  const noseGeo = new THREE.BoxGeometry(0.92, 0.28, 0.72);
  const helmetGeo = new THREE.SphereGeometry(0.32, 12, 10);
  const wheelGeo = new THREE.CylinderGeometry(0.27, 0.27, 0.22, 12);
  wheelGeo.rotateZ(Math.PI / 2);
  geometries.push(hullGeo, noseGeo, helmetGeo, wheelGeo);

  const bodyMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    roughness: 0.42,
    metalness: 0.18,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: 0xf4f7fb,
    roughness: 0.35,
    metalness: 0.1,
  });
  const wheelMat = new THREE.MeshStandardMaterial({
    color: 0x1c2430,
    roughness: 0.78,
    metalness: 0.05,
  });
  materials.push(bodyMat, trimMat, wheelMat);

  const hull = new THREE.Mesh(hullGeo, bodyMat);
  hull.position.set(0, 0.44, 0.04);
  hull.castShadow = castShadow;
  hull.receiveShadow = true;
  group.add(hull);

  const nose = new THREE.Mesh(noseGeo, trimMat);
  nose.position.set(0, 0.38, -1.16);
  nose.castShadow = castShadow;
  group.add(nose);

  const helmet = new THREE.Mesh(helmetGeo, trimMat);
  helmet.position.set(0, 1.02, 0.12);
  helmet.castShadow = castShadow;
  group.add(helmet);

  const wheelCoords: readonly [number, number, number][] = [
    [-0.72, 0.27, -0.78],
    [0.72, 0.27, -0.78],
    [-0.76, 0.27, 0.8],
    [0.76, 0.27, 0.8],
  ];
  const wheels: THREE.Mesh[] = [];
  for (const [x, y, z] of wheelCoords) {
    const w = new THREE.Mesh(wheelGeo, wheelMat);
    w.position.set(x, y, z);
    w.castShadow = castShadow;
    group.add(w);
    wheels.push(w);
  }

  return {
    group,
    wheels,
    dispose() {
      group.removeFromParent();
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}

/**
 * Mounts an instant low-cost rival kart slot that can be upgraded asynchronously to a
 * full-fidelity `HeroPresentationHandle` after the hero kart and track are already playable.
 */
export function createStagedKartRacerSlot(
  scene: THREE.Scene,
  options: StagedKartRacerSlotOptions,
): StagedKartRacerSlot {
  const root = new THREE.Group();
  root.name = `StagedRacerSlot_${options.objectId}`;
  root.userData.pressmakeRole = options.role ?? "rival";
  root.userData.pressmakeObjectId = options.objectId;

  const body = new THREE.Group();
  body.name = `StagedRacerBody_${options.objectId}`;
  root.add(body);
  scene.add(root);

  let standIn: ReturnType<typeof buildStylizedKartStandIn> | null = buildStylizedKartStandIn(
    options.accentColor ?? 0x4cc9f0,
    options.castShadow ?? true,
  );
  body.add(standIn.group);

  let upgradedHandle: HeroPresentationHandle | null = null;
  let epoch = 0;
  const retired = new WeakSet<HeroPresentationHandle>();
  let disposed = false;
  let lastMotion: HeroMotionState | null = null;

  function release(handle: HeroPresentationHandle): void {
    if (handle === upgradedHandle || retired.has(handle)) return;
    retired.add(handle);
    // The handle owns its asset-cache leases. Never traverse and free shared meshes here.
    try { handle.root.removeFromParent(); } catch { /* Detached before Three fires removed. */ }
    try { handle.dispose(); } catch { /* Keep the winning binding even if cleanup fails. */ }
  }

  const applyShadowFlag = (obj: THREE.Object3D, castShadow: boolean): void => {
    obj.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        child.castShadow = castShadow;
      }
    });
  };

  return {
    root,
    body,
    get upgraded() {
      return upgradedHandle !== null;
    },
    get disposed() {
      return disposed;
    },
    setMotion(motion: HeroMotionState): void {
      if (disposed) return;
      lastMotion = motion;
      if (upgradedHandle) {
        upgradedHandle.setMotion(motion);
      } else if (standIn) {
        const spin = (motion.speed ?? 0) * (motion.dt ?? 0) * 2.2;
        const steer = motion.steer ?? 0;
        for (let i = 0; i < standIn.wheels.length; i++) {
          const w = standIn.wheels[i]!;
          w.rotation.x -= spin;
          if (i < 2) w.rotation.y = steer * 0.42;
        }
      }
    },
    async upgradeWith(loadHandle, upgradeOpts) {
      const version = ++epoch;
      const current = () => !disposed && version === epoch && !upgradeOpts?.signal?.aborted;
      let handle: HeroPresentationHandle;
      try {
        handle = await loadHandle;
      } catch {
        return null;
      }
      if (!current() || retired.has(handle)) {
        release(handle);
        return null;
      }
      if (handle === upgradedHandle) return handle;

      const previous = upgradedHandle;
      const placeholder = standIn;
      const oldRoot = previous?.root ?? placeholder!.group;
      try {
        if (upgradeOpts?.castShadow === false) {
          applyShadowFlag(handle.root, false);
        }
        handle.root.position.set(0, 0, 0);
        handle.root.rotation.set(0, 0, 0);
        handle.root.scale.set(1, 1, 1);
        if (lastMotion) handle.setMotion(lastMotion);
        // Motion and Three's removed/added events can synchronously invalidate the request.
        if (current()) body.remove(oldRoot);
        if (current()) body.add(handle.root);
      } catch {
        // An added listener can throw after the new root is already attached.
        release(handle);
      }
      if (!current() || retired.has(handle) || handle.root.parent !== body) {
        release(handle);
        if (!disposed && oldRoot.parent !== body) body.add(oldRoot);
        return null;
      }

      upgradedHandle = handle;
      standIn = null;
      if (previous) release(previous);
      placeholder?.dispose();
      if (disposed) return null;
      try { upgradeOpts?.onUpgraded?.(handle); } catch { /* Observers cannot veto a completed swap. */ }
      return disposed ? null : handle;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (standIn) {
        standIn.dispose();
        standIn = null;
      }
      if (upgradedHandle) {
        const handle = upgradedHandle;
        upgradedHandle = null;
        release(handle);
      }
      root.removeFromParent();
    },
  };
}
