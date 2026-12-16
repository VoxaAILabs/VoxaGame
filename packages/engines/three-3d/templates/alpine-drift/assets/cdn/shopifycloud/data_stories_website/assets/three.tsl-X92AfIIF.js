// Keep the controller's existing ESM aliases while sharing the engine's Three instance.
export {
  asin as $n, modelWorldMatrixInverse as Aa, shadowPositionWorld as Ao, dFdx as Ar, OnMaterialUpdate as At,
  normalWorld as Ba, distance as Br, min as Ca, color as Cr, modelPosition as Ea, select as Eo, cos as Er,
  NodeUpdateType as Et, sign as Fo, Fn as G, faceDirection as Gr, QuadMesh as Gt, normalize as Ha,
  materialColor as Hi, sqrt as Ho, dot as Hr, normalGeometry as Ia, sin as Io, diffuseColor as Ir,
  texture as Jo, floor as Jr, pass as Ka, acos as Kn, subBuild as Ko, float as Kr, normalLocal as La,
  skinning as Lo, luminance as Mi, mat2 as Ni, cross as Or, WebGLCubeRenderTarget as P, nodeObject as Pa,
  mat3 as Pi, UserDataNode as Pn, positionView as Qa, array as Qn, Discard as R, normalView as Ra,
  smoothstep as Ro, length as Si, Switch as Sn, screenCoordinate as So, NodeMaterial as St, mod as Ta,
  lightShadowMatrix as Ti, TextureNode as Tn, screenUV as To, context as Tr, output as Ua, exp as Ur,
  normalWorldGeometry as Va, abs as Wn, step as Wo, exp2 as Wr, If as X, positionLocal as Xa,
  textureLoad as Xo, fract as Xr, positionGeometry as Ya, textureSize as Zo, fwidth as Zr, Break as _,
  cameraWorldMatrix as _r, hash as ai, uniformArray as as, max as ba, sRGBTransferEOTF as bo,
  ShadowNode as cn, referenceBuffer as co, bool as cr, userData as cs,
  instancedDynamicBufferAttribute as di, varyingProperty as ds, positionWorld as eo, atan as er,
  transformNormalToView as es, int as fi, cameraPosition as fr, vec2 as fs, rotate as go,
  vertexIndex as gs, cameraViewMatrix as hr, uniform as is, log2 as ji, sharedUniformGroup as jo,
  dFdy as jr, OnObjectUpdate as jt, modelWorldMatrix as ka, shadow as ko, reflect as lo, uv as ls,
  inverseSqrt as mi, renderOutput as mo, vec4 as ms, uint as ns, uniformGroup as os,
  BasicShadowFilter as p, StorageBufferAttribute as pn, renderGroup as po, cameraProjectionMatrix as pr,
  vec3 as ps, passTexture as qa, floatBitsToUint as qr, attribute as rr, uintBitsToFloat as rs,
  ShadowBaseNode as sn, RendererUtils as tn, pow as to, instanceIndex as ui, varying as us, Loop as ut,
  round as vo, mix as wa, screenSize as wo, ivec2 as xi, saturate as xo, rtt as yo, clamp as yr,
  Node as yt,
} from "../../../../main.js";

import { EventDispatcher, exp, mrt, mul, wgslFn } from "../../../../main.js";
export * as $o from "../../../../main.js";
export { interleavedGradientNoise as pi } from "../../../../main.js";

// TSL helpers used by the packaged controller's storage buffer passes.
export const Dr = wgslFn("fn trailingZeros(v: u32) -> u32 { return countTrailingZeros(v); }");
export const Ga = wgslFn("fn encodeRGBA(v: vec4f) -> u32 { return pack4x8unorm(v); }");
export const ss = wgslFn("fn decodeRGBA(v: u32) -> vec4f { return unpack4x8unorm(v); }");
function tanh(v) {
  const e = exp(mul(2, v));
  return e.sub(1).div(e.add(1));
}

// The two identity attachments request MaterialBlending (6). r180
// already uses the material blend state for all MRT attachments.
class BlendMode {
  constructor(blending) { this.blending = blending; }
}
function controllerMrt(outputs) {
  const node = mrt(outputs);
  node.setBlendMode = (name, mode) => {
    if (mode.blending !== 6) throw new Error("Unsupported attachment blending for " + name);
    return node;
  };
  return node;
}

class InspectorBase extends EventDispatcher {
  constructor() {
    super();
    this.enabled = true;
    this.isRunning = false;
  }
  get nodeFrame() { return this.renderer._nodes.nodeFrame; }
  setRenderer(renderer) { this.renderer = renderer; return this; }
  getRenderer() { return this.renderer; }
  begin() { this.isRunning = true; }
  finish() { this.isRunning = false; }
}

export { BlendMode as g, controllerMrt as ja, tanh as qo, InspectorBase as $ };
