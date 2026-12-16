import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSoftboxEquirectTexture, createStudioIblEnvironment } from "./studio-ibl.js";

afterEach(() => vi.restoreAllMocks());

function panorama(texture: THREE.DataTexture) {
  const { data, width, height } = texture.image;
  const pixels = data as Uint16Array;
  const linear = THREE.DataUtils.fromHalfFloat;
  const green = (x: number, y: number) => linear(pixels[4 * (y * width + x) + 1]!);
  return { width, height, pixels, green };
}

describe("softbox HDR panorama", () => {
  it.each([256, 512, 1024] as const)("preserves finite HDR panels, flags and a continuous strip at width %i", (resolution) => {
    const texture = createSoftboxEquirectTexture({ resolution });
    expect(texture.mapping).toBe(THREE.EquirectangularReflectionMapping);
    expect(texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(texture.type).toBe(THREE.HalfFloatType);
    const { width, height, pixels, green } = panorama(texture);
    expect([width, height]).toEqual([resolution, resolution / 2]);
    expect(pixels).toHaveLength(width * height * 4);
    // Reject all half-float NaNs/infinities, negative values and non-opaque alpha.
    expect(pixels.every((v, i) => i % 4 === 3 ? v === 0x3c00 : v < 0x7c00)).toBe(true);

    let bright = 0;
    let dark = 0;
    let energy = 0;
    let area = 0;
    for (let y = 0; y < height; y++) {
      const weight = Math.sin(Math.PI * (y + 0.5) / height);
      for (let x = 0; x < width; x++) {
        const value = green(x, y);
        if (value > 5) bright += weight;
        if (value < 0.02) dark += weight;
        energy += value * weight;
        area += weight;
      }
    }
    expect(bright / area).toBeGreaterThan(0.07);
    expect(bright / area).toBeLessThan(0.18);
    expect(dark / area).toBeGreaterThan(0.06);
    expect(energy / area).toBeGreaterThan(0.8);
    expect(energy / area).toBeLessThan(1.6);

    // The tall +X strip stays connected, with negative space on both sides.
    const x = Math.floor(width * 0.478);
    const y = Math.floor(height * 0.57);
    const radius = width / 16;
    for (let i = -radius; i <= radius; i++) {
      expect(green(x, y + i)).toBeGreaterThan(7);
    }
    expect(green(x - radius, y)).toBeLessThan(0.2);
    expect(green(x + radius, y)).toBeLessThan(0.2);
    expect(green(Math.floor(width * 0.594), height / 2)).toBeLessThan(0.02);
    texture.dispose();
  });

  it("has higher directional contrast for polished than rough GGX reflections", () => {
    const texture = createSoftboxEquirectTexture();
    const { width, height, green } = panorama(texture);
    // Independent normal-incidence GGX integral. With view = normal,
    // dot(N,H)^2 = (1 + dot(N,L)) / 2. Constant factors cancel in the ratio.
    const reflection = (normal: THREE.Vector3, roughness: number) => {
      const alphaSq = roughness ** 4;
      let radiance = 0;
      let total = 0;
      const direction = new THREE.Vector3();
      for (let y = 0; y < height; y++) {
        const lat = ((y + 0.5) / height - 0.5) * Math.PI;
        const area = Math.cos(lat);
        for (let x = 0; x < width; x++) {
          const lon = ((x + 0.5) / width - 0.5) * Math.PI * 2;
          direction.set(area * Math.cos(lon), Math.sin(lat), area * Math.sin(lon));
          const nl = normal.dot(direction);
          if (nl <= 0) continue;
          const nhSq = (1 + nl) / 2;
          const weight = area * nl / (1 + nhSq * (alphaSq - 1)) ** 2;
          radiance += weight * green(x, y);
          total += weight;
        }
      }
      return radiance / total;
    };
    const strip = new THREE.Vector3(0.98, 0.22, -0.14).normalize();
    const flag = new THREE.Vector3(0.81, -0.01, 0.54).normalize();
    expect(reflection(strip, 0.12)).toBeGreaterThan(2 * reflection(strip, 0.6));
    expect(reflection(flag, 0.12)).toBeLessThan(reflection(flag, 0.6) / 5);
    texture.dispose();
  });

  it("rotates the entire default panorama by exactly a quarter turn across the seam", () => {
    const base = createSoftboxEquirectTexture();
    const rotated = createSoftboxEquirectTexture({ rotation: Math.PI / 2 });
    const { width, height, green } = panorama(base);
    expect([width, height]).toEqual([256, 128]);
    const sample = panorama(rotated).green;
    let error = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        error = Math.max(error, Math.abs(sample(x, y) - green((x + width / 4) % width, y)));
      }
    }
    expect(error).toBeLessThan(0.01);
    base.dispose();
    rotated.dispose();
  });
});

describe("softbox renderer ownership", () => {
  it("keeps the WebGPU panorama local and separates renderer, layout, size, rotation and background", () => {
    const gpu = {
      isWebGPURenderer: true,
      getContext: vi.fn(),
      render: vi.fn(),
      init: vi.fn(),
      dispose: vi.fn(),
      domElement: {} as HTMLCanvasElement,
      toneMapping: THREE.NoToneMapping,
      toneMappingExposure: 1,
      outputColorSpace: THREE.SRGBColorSpace,
    };
    const loadAsync = vi.fn();
    const first = createStudioIblEnvironment(gpu, new THREE.Scene(), {
      softbox: {}, hdrUrl: "unused.hdr", loader: { loadAsync },
    });
    const shared = createStudioIblEnvironment(gpu, new THREE.Scene(), {
      softbox: { resolution: 256, rotation: 2 * Math.PI }, intensity: 0.5,
    });
    expect(first.texture()).toBeInstanceOf(THREE.DataTexture);
    expect(first.source()).toBe("procedural");
    expect(shared.texture()).toBe(first.texture());
    expect(shared.cacheHit).toBe(true);
    const distinct = [
      createStudioIblEnvironment(gpu, new THREE.Scene()),
      createStudioIblEnvironment(gpu, new THREE.Scene(), { softbox: { resolution: 512 } }),
      createStudioIblEnvironment(gpu, new THREE.Scene(), { softbox: { rotation: 0.25 } }),
      createStudioIblEnvironment(gpu, new THREE.Scene(), { softbox: {}, applyBackground: true }),
      createStudioIblEnvironment({ ...gpu }, new THREE.Scene(), { softbox: {} }),
    ];
    expect(distinct.every(handle => !handle.cacheHit && handle.texture() !== first.texture())).toBe(true);
    expect(gpu.getContext).not.toHaveBeenCalled();
    expect(loadAsync).not.toHaveBeenCalled();
    const release = vi.spyOn(first.texture()!, "dispose");
    first.dispose();
    expect(release).not.toHaveBeenCalled();
    shared.dispose();
    expect(release).toHaveBeenCalledOnce();
    for (const handle of distinct) handle.dispose();
    const rebuilt = createStudioIblEnvironment(gpu, new THREE.Scene(), { softbox: {} });
    expect(rebuilt.cacheHit).toBe(false);
    expect(rebuilt.iblLoaded()).toBe(true);
    rebuilt.dispose();
  });

  it("holds the background and PMREM until the last scene releases them, and recovers from a failed bake", () => {
    const renderer = {
      compile: vi.fn(),
      getContext: () => ({ isContextLost: () => false }),
    } as unknown as THREE.WebGLRenderer;
    const scene = new THREE.Scene();
    const target = new THREE.WebGLRenderTarget();
    const release = vi.spyOn(target, "dispose");
    const generator = THREE.PMREMGenerator.prototype;
    const bake = vi.spyOn(generator, "fromEquirectangular")
      .mockReturnValueOnce(target)
      .mockImplementationOnce(() => { throw new Error("prefilter unavailable"); });
    const cleanup = vi.spyOn(generator, "dispose");
    const options = { softbox: {}, applyBackground: true };
    const first = createStudioIblEnvironment(renderer, scene, options);
    const second = createStudioIblEnvironment(renderer, new THREE.Scene(), options);
    const source = bake.mock.calls[0]![0];
    expect(scene.background).toBe(source);
    expect(scene.environment).toBe(target.texture);
    const dispose = vi.spyOn(source, "dispose");
    first.dispose();
    expect(scene.background).toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    second.dispose();
    second.dispose();
    expect(release).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    const fallback = createStudioIblEnvironment(renderer, scene, { softbox: {} });
    expect(scene.environment).toBe(bake.mock.calls[1]![0]);
    expect(scene.environment?.mapping).toBe(THREE.EquirectangularReflectionMapping);
    expect(cleanup).toHaveBeenCalledTimes(2);
    const releaseFallback = vi.spyOn(fallback.texture()!, "dispose");
    fallback.dispose();
    expect(releaseFallback).toHaveBeenCalledOnce();
  });
});
