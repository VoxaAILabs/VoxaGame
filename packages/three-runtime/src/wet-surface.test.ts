import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  createWetAsphaltSurface,
  createWetAsphaltSurfaceAsync,
  evaluateSchlickFresnel,
  resolveWetReflectionStrategy,
  sampleOrganicPuddleMask,
} from "./wet-surface.js";
import { createWebGpuReflectorNode } from "./render-webgpu.js";

function makeCurvedRoadGeometry(): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(20, 60, 4, 8);
  const pos = geo.getAttribute("position") as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    // Elevate vertices into a curved hillside slope (non-coplanar)
    pos.setZ(i, Math.sin(y * 0.12) * 3.5 + x * x * 0.02);
  }
  pos.needsUpdate = true;
  return geo;
}

describe("wet-surface", () => {
  it("dispatches geometry-aware reflection strategies across planar, curved/sloped, WebGPU/WebGL2, and quality tiers", () => {
    const flatGeo = new THREE.PlaneGeometry(40, 120, 1, 1);
    const curvedGeo = makeCurvedRoadGeometry();

    const planarHighWebGl = resolveWetReflectionStrategy({
      requestedStrategy: "planar",
      geometry: flatGeo,
      qualityTier: "high",
      backend: "webgl2",
    });
    expect(planarHighWebGl.activeStrategy).toBe("planar");
    expect(planarHighWebGl.isCoplanar).toBe(true);
    expect(planarHighWebGl.reflectionScale).toBe(0.5);
    expect(planarHighWebGl.updateIntervalFrames).toBe(1);
    expect(planarHighWebGl.usesPlanarTarget).toBe(true);

    const planarMedWebGpu = resolveWetReflectionStrategy({
      requestedStrategy: "planar",
      geometry: flatGeo,
      qualityTier: "medium",
      backend: "webgpu",
    });
    expect(planarMedWebGpu.activeStrategy).toBe("planar");
    expect(planarMedWebGpu.reflectionScale).toBe(0.25);
    expect(planarMedWebGpu.updateIntervalFrames).toBe(2);
    expect(planarMedWebGpu.usesWebGpuReflector).toBe(true);

    const ssrCurvedWebGpu = resolveWetReflectionStrategy({
      requestedStrategy: "ssr-probe",
      geometry: curvedGeo,
      qualityTier: "high",
      backend: "webgpu",
    });
    expect(ssrCurvedWebGpu.activeStrategy).toBe("probe-only");
    expect(ssrCurvedWebGpu.isCoplanar).toBe(false);
    expect(ssrCurvedWebGpu.usesSsr).toBe(false);
    for (const requestedStrategy of ["ssr-probe", "planar", "auto"] as const) {
      expect(resolveWetReflectionStrategy({ backend: "webgpu", geometry: curvedGeo,
        geometryKind: "planar", requestedStrategy })).toMatchObject({
        activeStrategy: "probe-only", usesSsr: false, usesWebGpuReflector: false, usesLocalProbe: true,
      });
    }

    const ssrFlatWebGlFallback = resolveWetReflectionStrategy({
      requestedStrategy: "ssr-probe",
      geometry: flatGeo,
      qualityTier: "high",
      backend: "webgl2",
    });
    expect(ssrFlatWebGlFallback.activeStrategy).toBe("planar");
    expect(ssrFlatWebGlFallback.usesPlanarTarget).toBe(true);

    const ssrCurvedWebGlFallback = resolveWetReflectionStrategy({
      requestedStrategy: "ssr-probe",
      geometry: curvedGeo,
      qualityTier: "high",
      backend: "webgl2",
    });
    expect(ssrCurvedWebGlFallback.activeStrategy).toBe("probe-only");
    expect(ssrCurvedWebGlFallback.usesLocalProbe).toBe(true);

    const lowTier = resolveWetReflectionStrategy({
      requestedStrategy: "planar",
      geometry: flatGeo,
      qualityTier: "low",
      backend: "webgl2",
    });
    expect(lowTier.activeStrategy).toBe("probe-only");
    expect(lowTier.usesPlanarTarget).toBe(false);

    const offTier = resolveWetReflectionStrategy({
      requestedStrategy: "off",
      geometry: flatGeo,
      qualityTier: "high",
      backend: "webgpu",
    });
    expect(offTier.activeStrategy).toBe("off");
    expect(offTier.usesLocalProbe).toBe(false);

    flatGeo.dispose();
    curvedGeo.dispose();
  });

  it("enforces physical dry/wet roughness stratification and organic non-uniform puddle gradients", () => {
    const surface = createWetAsphaltSurface({
      dryRoughness: 0.99, // should clamp to 0.90
      puddleRoughness: 0.01, // should clamp to 0.04
      wetness: 0.9,
      puddleCoverage: 0.55,
      reflectionsEnabled: true,
    });

    const st = surface.getState();
    expect(st.dryRoughness).toBe(0.9);
    expect(st.puddleRoughness).toBe(0.04);

    // Sample a grid of coordinates: organic fBm mask must produce both dry & puddle zones (not uniform)
    const masks: number[] = [];
    const roughnesses: number[] = [];
    for (let x = -40; x <= 40; x += 5) {
      for (let z = -40; z <= 40; z += 5) {
        const mask = sampleOrganicPuddleMask(x, z, 0.55, 0.9);
        masks.push(mask);
        const resp = surface.evaluateSurfaceResponse({
          worldX: x,
          worldZ: z,
          viewCosTheta: 0.25,
          incomingReflectionLuminance: 2.0,
        });
        roughnesses.push(resp.effectiveRoughness);
      }
    }

    const minMask = Math.min(...masks);
    const maxMask = Math.max(...masks);
    expect(maxMask - minMask).toBeGreaterThan(0.5);

    const minRough = Math.min(...roughnesses);
    const maxRough = Math.max(...roughnesses);
    expect(minRough).toBeLessThan(0.25);
    expect(maxRough).toBeGreaterThan(0.75);

    // Schlick Fresnel increases strongly at grazing angles
    expect(evaluateSchlickFresnel(0.08, 0.02)).toBeGreaterThan(evaluateSchlickFresnel(0.85, 0.02) * 10);

    surface.dispose();
  });

  it("produces measurable directional specular difference when toggling setReflectionsEnabled(true/false)", () => {
    const surface = createWetAsphaltSurface({
      wetness: 0.95,
      puddleCoverage: 0.85,
      reflectionsEnabled: true,
      qualityTier: "high",
      backend: "webgl2",
    });

    // Find a puddle point
    let puddleCoord = { x: 0, z: 0 };
    let bestMask = -1;
    for (let x = -30; x <= 30; x += 3) {
      for (let z = -30; z <= 30; z += 3) {
        const m = sampleOrganicPuddleMask(x, z, 0.85, 0.95);
        if (m > bestMask) {
          bestMask = m;
          puddleCoord = { x, z };
        }
      }
    }
    expect(bestMask).toBeGreaterThan(0.5);

    const onResp = surface.evaluateSurfaceResponse({
      worldX: puddleCoord.x,
      worldZ: puddleCoord.z,
      viewCosTheta: 0.2,
      incomingReflectionLuminance: 3.5,
    });
    expect(surface.uniforms.uReflectionsEnabled!.value).toBe(1.0);
    expect(surface.getState().hasPlanarTarget).toBe(true);
    expect(onResp.directionalSpecularContribution).toBeGreaterThan(0.8);

    surface.setReflectionsEnabled(false);
    const offResp = surface.evaluateSurfaceResponse({
      worldX: puddleCoord.x,
      worldZ: puddleCoord.z,
      viewCosTheta: 0.2,
      incomingReflectionLuminance: 3.5,
    });
    expect(surface.uniforms.uReflectionsEnabled!.value).toBe(0.0);
    expect(surface.getState().hasPlanarTarget).toBe(false);
    expect(offResp.directionalSpecularContribution).toBe(0);
    expect(onResp.directionalSpecularContribution - offResp.directionalSpecularContribution).toBeGreaterThan(0.8);

    surface.dispose();
  });

  it("throttles planar captures and hides self during mirror render pass", () => {
    const surface = createWetAsphaltSurface({
      qualityTier: "medium",
      backend: "webgl2",
      viewportWidth: 1280,
      viewportHeight: 720,
    });

    expect(surface.getState().targetWidth).toBe(320); // 0.25x on medium
    expect(surface.getState().targetHeight).toBe(180);

    const scene = new THREE.Scene();
    scene.add(surface.group);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 300);
    camera.position.set(0, 4, 12);
    camera.lookAt(0, 0, -20);

    let meshVisibleDuringRender = true;
    const mockRenderer = {
      getRenderTarget: () => null,
      setRenderTarget: vi.fn(),
      clear: vi.fn(),
      render: vi.fn(() => {
        meshVisibleDuringRender = surface.mesh.visible;
      }),
      xr: { enabled: false },
      shadowMap: { enabled: true, autoUpdate: true },
    } as unknown as THREE.WebGLRenderer;

    // Frame 0 captures, frame 1 skipped (medium interval=2), frame 2 captures
    surface.update(1 / 60, camera, scene, mockRenderer);
    surface.update(1 / 60, camera, scene, mockRenderer);
    surface.update(1 / 60, camera, scene, mockRenderer);

    expect(meshVisibleDuringRender).toBe(false);
    expect(surface.mesh.visible).toBe(true);
    expect(surface.getState().captureCount).toBe(2);
    expect(surface.uniforms.uHasPlanarReflection!.value).toBe(1.0);

    surface.dispose();
  });

  it("P1-3: wires TSL reflector into MeshPhysicalNodeMaterial on WebGPU with surface-aligned target and single-bounce isolation", async () => {
    const reflector = await createWebGpuReflectorNode({ qualityTier: "high" });
    expect(reflector.active).toBe(true);
    expect(reflector.target).toBeInstanceOf(THREE.Object3D);
    expect((reflector.node as { reflector?: { bounces?: boolean } })?.reflector?.bounces).toBe(false);

    const surface = createWetAsphaltSurface({
      backend: "webgpu",
      webgpuReflector: reflector,
      width: 12,
      length: 24,
      wetness: 0.9,
      puddleCoverage: 0.72,
    });

    const mat = surface.material as THREE.Material & Record<string, unknown>;
    expect(mat.isNodeMaterial).toBe(true);
    expect(mat.roughnessMap).toBeInstanceOf(THREE.DataTexture);
    expect(mat.emissiveNode).toBeTruthy();

    // Target is mounted under mesh so local +Z points straight +Y in world space and tracks group transform.
    surface.group.position.set(3, 1.5, -4);
    surface.update(1 / 60);
    const targetWorldPos = new THREE.Vector3();
    reflector.target!.getWorldPosition(targetWorldPos);
    expect(targetWorldPos.x).toBeCloseTo(3, 4);
    expect(targetWorldPos.y).toBeCloseTo(1.5, 4);
    expect(targetWorldPos.z).toBeCloseTo(-4, 4);

    const targetWorldQuat = new THREE.Quaternion();
    reflector.target!.getWorldQuaternion(targetWorldQuat);
    const planeNormal = new THREE.Vector3(0, 0, 1).applyQuaternion(targetWorldQuat).normalize();
    expect(planeNormal.x).toBeCloseTo(0, 4);
    expect(planeNormal.y).toBeCloseTo(1, 4);
    expect(planeNormal.z).toBeCloseTo(0, 4);

    // Async factory also yields a NodeMaterial with reflector wired cleanly
    const asyncSurface = await createWetAsphaltSurfaceAsync({
      backend: "webgpu",
      width: 10,
      length: 10,
    });
    expect((asyncSurface.material as unknown as Record<string, unknown>).isNodeMaterial).toBe(true);
    expect((asyncSurface.material as unknown as Record<string, unknown>).emissiveNode).toBeTruthy();

    asyncSurface.setStrategy("off");
    expect(asyncSurface.getState()).toMatchObject({ reflectionsEnabled: false, hasWebGpuReflector: false });
    asyncSurface.setStrategy("auto");
    expect(asyncSurface.getState()).toMatchObject({ reflectionsEnabled: true, hasWebGpuReflector: true });
    asyncSurface.dispose();
    surface.dispose();
    reflector.dispose();
  });
});
