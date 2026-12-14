// A dynamic namespace import of three/webgpu and three/tsl retains every
// exported node and utility, even for scenes using only the default shell.
export { WebGPURenderer, MeshStandardNodeMaterial, MeshPhysicalNodeMaterial, PostProcessing } from "three/webgpu";
export {
  pass, reflector, mrt, output, normalView, positionViewDirection, metalness, roughness,
  uv, texture, uniform, float, clamp, dot, pow, sub, add, mul, mix,
} from "three/tsl";
