import * as THREE from "three";

type Factors = Pick<THREE.MeshStandardMaterial, "metalness" | "roughness" | "envMapIntensity">;
type Limits = Partial<Record<
  "maxMetalness" | "minRoughness" | "maxRoughness" | "minEnvMapIntensity", number | undefined
>>;

export function sceneHasActiveEnvironment(scene: THREE.Scene | null): boolean {
  if (!scene?.environment) return false;
  const intensity = scene.environmentIntensity;
  return intensity === undefined || (Number.isFinite(intensity) && intensity > 0);
}

function unit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? THREE.MathUtils.clamp(value, 0, 1) : fallback;
}

// Use exactly the same limits and finite-value guards at fit time and at IBL arrival.
export function calibratedPbr(
  { metalness = NaN, roughness = NaN, envMapIntensity = NaN }: Partial<Factors>,
  limits: Limits | undefined,
  mode: "fallback" | "lit" | "opt-out",
): Factors {
  const dark = mode === "fallback";
  const maxMetal = unit(limits?.maxMetalness, dark ? 0.7 : 1);
  const minRough = unit(limits?.minRoughness, dark ? 0.25 : 0.04);
  const maxRough = Math.max(minRough, unit(limits?.maxRoughness, dark ? 0.92 : 1));
  const floor = typeof limits?.minEnvMapIntensity === "number" && Number.isFinite(limits.minEnvMapIntensity)
    ? Math.max(0, limits.minEnvMapIntensity) : dark ? 1.05 : undefined;
  metalness = Number.isFinite(metalness) ? THREE.MathUtils.clamp(metalness, 0, maxMetal) : 0;
  roughness = Number.isFinite(roughness) ? THREE.MathUtils.clamp(roughness, minRough, maxRough) : dark ? maxRough : 0.5;
  if (!Number.isFinite(envMapIntensity) || envMapIntensity < 0) envMapIntensity = floor ?? 1;
  else if (floor !== undefined) envMapIntensity = Math.max(envMapIntensity, floor);
  else if (mode === "lit" && envMapIntensity === 0) envMapIntensity = 1;
  return { metalness, roughness, envMapIntensity };
}

interface Fallback {
  meshes: Set<THREE.Mesh>;
  original: Partial<Factors>;
  written: Factors;
  limits: Limits;
  forget: () => void;
}

const pending = new WeakMap<THREE.Scene, { owner: symbol; records: Map<THREE.MeshStandardMaterial, Fallback> }>();
const fields = ["metalness", "roughness", "envMapIntensity"] as const;

export function beginPendingIbl(scene: THREE.Scene): symbol {
  const previous = pending.get(scene);
  if (previous) cancelPendingIbl(scene, previous.owner);
  const owner = Symbol();
  pending.set(scene, { owner, records: new Map() });
  return owner;
}

export function ownsPendingIbl(scene: THREE.Scene, owner: symbol): boolean {
  return pending.get(scene)?.owner === owner;
}

export function recordFallbackMaterial(
  scene: THREE.Scene, mesh: THREE.Mesh, material: THREE.MeshStandardMaterial,
  written: Factors | undefined, options: Limits | undefined,
): void {
  const records = pending.get(scene)?.records;
  if (!records) return;
  const existing = records.get(material);
  // A later explicit fit or opt-out supersedes this material's automatic fallback.
  if (!written) {
    existing?.forget();
    return;
  }
  const { maxMetalness, minRoughness, maxRoughness, minEnvMapIntensity } = options ?? {};
  if (existing) {
    // Shared meshes must retain the first snapshot. A re-fit may add explicit bounds.
    existing.meshes.add(mesh);
    if (maxMetalness !== undefined) existing.limits.maxMetalness = maxMetalness;
    if (minRoughness !== undefined) existing.limits.minRoughness = minRoughness;
    if (maxRoughness !== undefined) existing.limits.maxRoughness = maxRoughness;
    if (minEnvMapIntensity !== undefined) existing.limits.minEnvMapIntensity = minEnvMapIntensity;
    return;
  }
  if (fields.every(key => material[key] === written[key])) return;
  const original: Partial<Factors> = {};
  for (const key of fields) {
    if (Number.isFinite(material[key])) original[key] = material[key];
  }
  const forget = () => {
    material.removeEventListener("dispose", forget);
    records.delete(material);
  };
  records.set(material, {
    meshes: new Set([mesh]), original, written, forget,
    limits: { maxMetalness, minRoughness, maxRoughness, minEnvMapIntensity },
  });
  material.addEventListener("dispose", forget);
}

function stillAssigned(mesh: THREE.Mesh, material: THREE.Material, scene: THREE.Scene): boolean {
  if (Array.isArray(mesh.material) ? !mesh.material.includes(material) : mesh.material !== material) return false;
  // Preloaded slots can still be unmounted. Reject a move to a different scene.
  for (let node = mesh.parent; node; node = node.parent) {
    if ((node as THREE.Scene).isScene) return node === scene;
  }
  return true;
}

export function cancelPendingIbl(scene: THREE.Scene, owner: symbol): void {
  const load = pending.get(scene);
  if (load?.owner !== owner) return;
  pending.delete(scene);
  for (const entry of load.records.values()) entry.forget();
}

export function completePendingIbl(scene: THREE.Scene, owner: symbol): void {
  const load = pending.get(scene);
  if (load?.owner !== owner) return;
  try {
    if (!sceneHasActiveEnvironment(scene)) return;
    for (const [material, entry] of load.records) {
      if (material.envMap || ![...entry.meshes].some(mesh => stillAssigned(mesh, material, scene))) continue;
      const lit = calibratedPbr(entry.original, entry.limits, "lit");
      for (const key of fields) {
        if (material[key] === entry.written[key] && lit[key] !== entry.written[key]) material[key] = lit[key];
      }
    }
  } finally {
    cancelPendingIbl(scene, owner);
  }
}
