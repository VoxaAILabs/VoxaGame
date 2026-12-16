// Named bindings shared by the native scene, simulation and fallback renderer.
// Keep these explicit so unused WebGPU/TSL exports stay out of the game bundle.
export {
  ACESFilmicToneMapping, AddEquation, AdditiveBlending, AlphaFormat, AmbientLight, AnimationClip,
  AnimationMixer, BackSide, Bone, Box3, BoxGeometry, BufferAttribute, BufferGeometry, ByteType, Camera,
  CanvasTexture, CatmullRomCurve3, CircleGeometry, ClampToEdgeWrapping, Clock, Color, ColorManagement,
  CompressedArrayTexture, CompressedCubeTexture, CompressedTexture, CubeTexture, CubeTextureLoader,
  CustomBlending, CylinderGeometry, Data3DTexture, DataArrayTexture, DataTexture, DataTextureLoader,
  DataUtils, DefaultLoadingManager, DepthFormat, DepthStencilFormat, DepthTexture, DetachedBindMode,
  DirectionalLight, DoubleSide, DstAlphaFactor, DstColorFactor, DynamicDrawUsage, Euler, EventDispatcher,
  FileLoader, Float32BufferAttribute, FloatType, Fog, Frustum, Group, HalfFloatType, ImageBitmapLoader,
  ImageLoader, IndirectStorageBufferAttribute, InstancedBufferAttribute, InstancedBufferGeometry,
  InstancedInterleavedBuffer, InstancedMesh, IntType, InterleavedBuffer, InterleavedBufferAttribute,
  Interpolant, InterpolateDiscrete, InterpolateLinear, Layers, LessEqualCompare, Line, LineBasicMaterial,
  LineLoop, LineSegments, LinearFilter, LinearInterpolant, LinearMipmapLinearFilter,
  LinearMipmapNearestFilter, LinearSRGBColorSpace, LinearToneMapping, Loader, LoaderUtils, LoopOnce,
  LoopRepeat, Material, MathUtils, Matrix3, Matrix4, MaxEquation, Mesh, MeshBasicMaterial,
  MeshBasicNodeMaterial, MeshLambertMaterial, MeshLambertNodeMaterial, MeshPhysicalMaterial,
  MeshStandardMaterial, MirroredRepeatWrapping, NearestFilter, NearestMipmapLinearFilter,
  NearestMipmapNearestFilter, NoBlending, NoColorSpace, NoToneMapping, Node, NodeMaterial, NodeUpdateType,
  NumberKeyframeTrack, Object3D, OneFactor, OneMinusSrcAlphaFactor, OrthographicCamera, PCFShadowMap,
  PCFSoftShadowMap, PerspectiveCamera, Plane, PlaneGeometry, PointLight, Points, PointsMaterial,
  PostProcessing, PropertyBinding, QuadMesh, Quaternion, QuaternionKeyframeTrack, RED_GREEN_RGTC2_Format,
  RED_RGTC1_Format, REVISION, RGBAFormat, RGBAIntegerFormat, RGBA_ASTC_4x4_Format, RGBA_ASTC_6x6_Format,
  RGBA_BPTC_Format, RGBA_ETC2_EAC_Format, RGBA_PVRTC_2BPPV1_Format, RGBA_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT1_Format, RGBA_S3TC_DXT5_Format, RGBFormat, RGBIntegerFormat, RGB_BPTC_UNSIGNED_Format,
  RGB_ETC1_Format, RGB_ETC2_Format, RGB_PVRTC_4BPPV1_Format, RGB_S3TC_DXT1_Format, RGFormat,
  RGIntegerFormat, Raycaster, RedFormat, RedIntegerFormat, RenderTarget, RendererUtils, RepeatWrapping,
  SIGNED_RED_GREEN_RGTC2_Format, SIGNED_RED_RGTC1_Format, SRGBColorSpace, Scene, ShaderMaterial,
  ShadowBaseNode, ShadowNode, ShortType, Skeleton, SkinnedMesh, Sphere, SphereGeometry, SpotLight, Sprite,
  StorageBufferAttribute, Texture, TextureLoader, TextureNode, TimestampQuery, Triangle,
  Uint16BufferAttribute, Uint32BufferAttribute, Uniform, UnsignedByteType, UnsignedInt101111Type,
  UnsignedInt248Type, UnsignedInt5999Type, UnsignedIntType, UnsignedShort4444Type, UnsignedShort5551Type,
  UnsignedShortType, UserDataNode, Vector2, Vector3, Vector4, VectorKeyframeTrack, WebGLCubeRenderTarget,
  WebGPUCoordinateSystem, WebGPURenderer, ZeroFactor,
} from "three/webgpu";
export {
  BasicShadowFilter, Break, Discard, Fn, If, Loop, OnMaterialUpdate, OnObjectUpdate, Return, Switch, abs,
  acos, array, asin, atan, atomicAdd, atomicLoad, atomicMax, atomicMin, atomicStore, attribute, bool,
  cameraPosition, cameraProjectionMatrix, cameraViewMatrix, cameraWorldMatrix, clamp, color, context, cos,
  cross, dFdx, dFdy, diffuseColor, distance, dot, exp, exp2, faceDirection, float, floatBitsToUint, floor,
  fract, frontFacing, fwidth, getViewPosition, hash, instanceIndex, instancedDynamicBufferAttribute, int,
  inverseSqrt, ivec2, length, lightShadowMatrix, localId, log2, luminance, mat2, mat3, materialColor, max,
  min, mix, mod, modelPosition, modelWorldMatrix, modelWorldMatrixInverse, mrt, mul, nodeObject,
  normalGeometry, normalLocal, normalView, normalWorld, normalWorldGeometry, normalize, output, pass,
  passTexture, positionGeometry, positionLocal, positionView, positionWorld, pow, referenceBuffer, reflect,
  refract, renderGroup, renderOutput, rotate, round, rtt, sRGBTransferEOTF, sRGBTransferOETF, saturate,
  screenCoordinate, screenSize, screenUV, select, shadow, shadowPositionWorld, sharedUniformGroup, sign,
  sin, skinning, smoothstep, sqrt, step, storage, subBuild, texture, textureLoad, textureSize,
  transformNormalToView, uint, uintBitsToFloat, uniform, uniformArray, uniformGroup, userData, uv, uvec2,
  varying, varyingProperty, vec2, vec3, vec4, vertexIndex, wgslFn, workgroupId,
} from "three/tsl";
export { bloom } from "three/addons/tsl/display/BloomNode.js";

import { dot, fract, vec2 } from "three/tsl";

export function interleavedGradientNoise(position: Parameters<typeof dot>[0]) {
  return fract(fract(dot(position, vec2(0.06711056, 0.00583715))).mul(52.9829189));
}
