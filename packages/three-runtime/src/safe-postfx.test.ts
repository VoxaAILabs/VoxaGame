import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { loadThreeRuntimeCraft } from "./index.js";

const { renderWithPreservedTarget, createHostSafePostFxPass } = await loadThreeRuntimeCraft(THREE);

function fixture(output: THREE.WebGLRenderTarget | null) {
  let target = output, face = 3, mip = 2, test = true;
  const viewport = new THREE.Vector4(3, 7, 100, 80);
  const scissor = new THREE.Vector4(9, 4, 50, 40);
  const draws: { target: typeof output; object: THREE.Object3D; material?: THREE.ShaderMaterial; clear: boolean }[] = [];
  const renderer = {
    autoClear: false,
    getRenderTarget: () => target,
    setRenderTarget(next: typeof target, f = 0, level = 0) { target = next; face = f; mip = level; },
    getActiveCubeFace: () => face,
    getActiveMipmapLevel: () => mip,
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(640, 360),
    getViewport: (v: THREE.Vector4) => v.copy(viewport),
    getScissor: (v: THREE.Vector4) => v.copy(scissor),
    getScissorTest: () => test,
    setViewport: (v: THREE.Vector4) => viewport.copy(v),
    setScissor: (v: THREE.Vector4) => scissor.copy(v),
    setScissorTest: (value: boolean) => { test = value; },
    render(object: THREE.Object3D) {
      draws.push({ target, object, clear: renderer.autoClear,
        ...(object instanceof THREE.Mesh ? { material: object.material } : {}) });
    },
  } as unknown as THREE.WebGLRenderer;
  const snapshot = () => ({ face, mip, viewport: viewport.toArray(), scissor: scissor.toArray(), test, clear: renderer.autoClear });
  return { renderer, snapshot, draws };
}

it.each([false, true])("forwards and restores the target on success, nested renders and exceptions (capture=%s)", capture => {
  const output = capture ? new THREE.WebGLRenderTarget(60, 40) : null;
  const { renderer, snapshot } = fixture(output);
  const original = snapshot();
  const scratch = new THREE.WebGLRenderTarget();
  expect(renderWithPreservedTarget(renderer, prev => {
    expect(prev).toBe(output);
    renderer.setRenderTarget(scratch);
    expect(renderWithPreservedTarget(renderer, current => {
      renderer.setRenderTarget(null);
      return current;
    })).toBe(scratch);
    expect(renderer.getRenderTarget()).toBe(scratch);
    return 42;
  })).toBe(42);
  expect(renderer.getRenderTarget()).toBe(output);
  expect(snapshot()).toEqual(original);
  expect(() => renderWithPreservedTarget(renderer, prev => {
    expect(prev).toBe(output);
    renderer.setRenderTarget(scratch);
    renderer.autoClear = true;
    renderer.setViewport(new THREE.Vector4(0, 0, 1, 1));
    renderer.setScissor(new THREE.Vector4(0, 0, 1, 1));
    renderer.setScissorTest(false);
    throw new Error("draw failed");
  })).toThrow("draw failed");
  expect(renderer.getRenderTarget()).toBe(output);
  expect(snapshot()).toEqual(original);
  scratch.dispose();
  output?.dispose();
});

it.each([false, true])("blits to the actual caller target and disposes only its own resources (capture=%s)", capture => {
  const output = capture ? new THREE.WebGLRenderTarget(320, 180) : null;
  const borrowed = output && vi.spyOn(output, "dispose");
  const { renderer, snapshot, draws } = fixture(output);
  renderer.autoClear = true;
  const original = snapshot();
  const pass = createHostSafePostFxPass(renderer, { threshold: 0.7, bloomStrength: 0.4 });
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  pass.render(scene, camera);
  expect(draws).toHaveLength(3);
  const [first, second, third] = draws;
  const source = first!.target!, bloom = second!.target!;
  expect(first!.object).toBe(scene);
  expect(source).not.toBe(output);
  expect(bloom).not.toBe(source);
  expect(bloom).not.toBe(output);
  expect([source.width, source.height, bloom.width, bloom.height]).toEqual([640, 360, 320, 180]);
  expect(second!.material!.uniforms.source!.value).toBe(source.texture);
  expect(second!.material!.uniforms.threshold!.value).toBe(0.7);
  expect(third!.material!.uniforms.source!.value).toBe(source.texture);
  expect(third!.material!.uniforms.highlights!.value).toBe(bloom.texture);
  expect(third!.material!.uniforms.strength!.value).toBe(0.4);
  expect(third!.target).toBe(output);
  expect(third!.clear).toBe(false);
  expect(renderer.getRenderTarget()).toBe(output);
  expect(snapshot()).toEqual(original);
  pass.resize(101, 55);
  expect([source.width, source.height, bloom.width, bloom.height]).toEqual([101, 55, 51, 28]);
  expect(third!.material!.uniforms.texel!.value.toArray()).toEqual([1 / 51, 1 / 28]);
  const resources = [source, bloom, second!.material!, third!.material!, (third!.object as THREE.Mesh).geometry];
  const dispose = resources.map(resource => vi.spyOn(resource, "dispose"));
  pass.render(scene, camera);
  expect(draws[3]!.target).toBe(source);
  expect(draws[4]!.target).toBe(bloom);
  pass.dispose();
  pass.dispose();
  for (const release of dispose) expect(release).toHaveBeenCalledOnce();
  expect(() => pass.render(scene, camera)).toThrow(/disposed/);
  if (borrowed) expect(borrowed).not.toHaveBeenCalled();
  output?.dispose();
});

it.each([1, 2, 3])("restores the borrowed attachment when draw %i fails", failAt => {
  const target = new THREE.WebGLRenderTarget();
  const { renderer, snapshot } = fixture(target);
  const original = snapshot();
  let call = 0;
  renderer.render = () => {
    if (++call !== failAt) return;
    renderer.setRenderTarget(null);
    renderer.setScissorTest(false);
    throw new Error("aborted");
  };
  const pass = createHostSafePostFxPass(renderer);
  expect(() => pass.render(new THREE.Scene(), new THREE.Camera())).toThrow("aborted");
  expect(renderer.getRenderTarget()).toBe(target);
  expect(snapshot()).toEqual(original);
  pass.dispose();
  target.dispose();
});
