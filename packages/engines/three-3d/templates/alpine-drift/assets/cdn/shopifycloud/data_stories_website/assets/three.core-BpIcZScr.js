// Keep the controller's existing ESM aliases while sharing the engine's Three instance.
export {
  UnsignedShort5551Type as $a, Material as $n, RGBAFormat as $r, BufferAttribute as A,
  RGB_PVRTC_4BPPV1_Format as Ai, Line as An, Plane as Ar, RedIntegerFormat as Bi,
  LinearMipmapLinearFilter as Bn, PropertyBinding as Br, Bone as C, RGBFormat as Ci,
  NumberKeyframeTrack as Cr, RGB_ETC1_Format as Di, OrthographicCamera as Dr, DynamicDrawUsage as Dt,
  Box3 as E, RGB_BPTC_UNSIGNED_Format as Ei, Layers as En, Points as Fr, ColorManagement as G,
  Uniform as Ga, QuaternionKeyframeTrack as Gr, RenderTarget as Hi, LinearMipmapLinearFilter as Hn,
  Frustum as Ht, TimestampQuery as Ia, LineLoop as In, PointsMaterial as Ir, CompressedCubeTexture as J,
  UnsignedInt101111Type as Ja, Loader as Kn, CanvasTexture as L, Raycaster as Li, LineSegments as Ln,
  Float32BufferAttribute as Lt, LineBasicMaterial as Mn, EventDispatcher as Mt, ByteType as N,
  RGFormat as Ni, PointLight as Nr, BoxGeometry as O, RGB_ETC2_Format as Oi, RGIntegerFormat as Pi,
  UnsignedShort4444Type as Qa, SRGBColorSpace as Qi, LinearFilter as Rn, FloatType as Rt,
  DirectionalLight as St, Color as U, LinearMipmapNearestFilter as Un, ClampToEdgeWrapping as V,
  RepeatWrapping as Wi, LinearSRGBColorSpace as Wn, Quaternion as Wr, UnsignedInt5999Type as Xa,
  SIGNED_RED_RGTC1_Format as Xi, RED_RGTC1_Format as Xr, CompressedTexture as Y, UnsignedInt248Type as Ya,
  SIGNED_RED_GREEN_RGTC2_Format as Yi, LoopOnce as Yn, RED_GREEN_RGTC2_Format as Yr, HalfFloatType as Yt,
  UnsignedIntType as Za, LoopRepeat as Zn, SpotLight as _a, RGBA_PVRTC_2BPPV1_Format as _i,
  InterpolateLinear as _n, NearestFilter as _r, DefaultLoadingManager as _t, AnimationClip as a,
  InstancedBufferGeometry as an, Mesh as ar, NearestMipmapLinearFilter as br, DepthTexture as bt,
  Skeleton as ca, CylinderGeometry as ct, RGBA_ASTC_6x6_Format as di, IntType as dn,
  DataArrayTexture as dt, Scene as ea, RGBAIntegerFormat as ei, UnsignedShortType as eo, Sphere as fa,
  InterleavedBuffer as fn, DataTexture as ft, RGBA_ETC2_EAC_Format as gi, InterpolateDiscrete as gn,
  MirroredRepeatWrapping as gr, RGBA_BPTC_Format as hi, InstancedBufferAttribute as in,
  VectorKeyframeTrack as io, Matrix4 as ir, BufferGeometry as j, Texture as ja, RGB_S3TC_DXT1_Format as ji,
  PlaneGeometry as jr, Euler as jt, PerspectiveCamera as kr, Interpolant as mn, MeshStandardMaterial as mr,
  DataUtils as mt, AlphaFormat as n, Vector3 as no, InstancedInterleavedBuffer as on,
  MeshBasicMaterial as or, SphereGeometry as pa, InterleavedBufferAttribute as pn,
  MeshPhysicalMaterial as pr, CompressedArrayTexture as q, UnsignedByteType as qa, LoaderUtils as qn,
  Group as qt, Vector4 as ro, Matrix3 as rr, AnimationMixer as s, ShortType as sa,
  RGBA_ASTC_4x4_Format as si, InstancedMesh as sn, ShaderMaterial as ta, Vector2 as to, MathUtils as tr,
  CubeTexture as tt, SkinnedMesh as ua, Data3DTexture as ut, RGBA_PVRTC_4BPPV1_Format as vi,
  DepthFormat as vt, RGBIntegerFormat as wi, Object3D as wr, RGBA_S3TC_DXT5_Format as xi,
  NearestMipmapNearestFilter as xr, DetachedBindMode as xt, RGBA_S3TC_DXT1_Format as yi,
  DepthStencilFormat as yt, CatmullRomCurve3 as z, Triangle as za, RedFormat as zi,
  LinearInterpolant as zn, Fog as zt,
} from "../../../../main.js";

import {
  FileLoader, ImageBitmapLoader, ImageLoader, TextureLoader, CubeTextureLoader, DataTextureLoader,
} from "../../../../main.js";

// The offline controller forwards fetch hints on its nested loaders. r180
// uses the browser defaults (auto/default) for these local requests.
function withFetchHints(Loader) {
  return class extends Loader {
    setPriority(value) { this.priority = value; return this; }
    setCache(value) { this.cache = value; return this; }
  };
}

export const Ft = withFetchHints(FileLoader);
export const $t = withFetchHints(ImageBitmapLoader);
export const en = withFetchHints(ImageLoader);
export const Ma = withFetchHints(TextureLoader);
export const nt = withFetchHints(CubeTextureLoader);
export const pt = withFetchHints(DataTextureLoader);

// KTX2's EAC format identifiers are part of the controller's format table.
export const qr = 37488, Ji = 37489, Zr = 37490, Zi = 37491;

const warnings = new Set();
let log = null;
function getConsoleFunction() { return log; }
function setConsoleFunction(handler) { log = handler; }
function warnOnce(message, ...details) {
  if (warnings.has(message)) return;
  warnings.add(message);
  if (log) log("warn", message, ...details);
  else console.warn(message, ...details);
}

export { getConsoleFunction as So, setConsoleFunction as To, warnOnce as Do };
