import * as THREE from "three";

export interface PostPipeline {
  readonly target: THREE.WebGLRenderTarget;
  setSize(pixelWidth: number, pixelHeight: number): void;
  render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.OrthographicCamera,
    worldUnitsPerPixel: number,
    aoStrength: number,
    noirMix: number,
    phase: number,
  ): void;
  dispose(): void;
}

const POST_VERTEX = `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const POST_FRAGMENT = `varying vec2 vUv;
uniform sampler2D source;
uniform sampler2D depthMap;
uniform vec2 pixelSize;
uniform float range;
uniform float units;
uniform float aoStrength;
uniform float noirMix;
uniform float phase;

float depthAt(vec2 offset) {
  return texture2D(depthMap, vUv + pixelSize * offset).r * range;
}

float hash(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// Sculptural 36-tap golden-angle dual-range world-space HBAO:
// Tight near-contact taps blacken comb tine gaps & involute tooth roots;
// wider taps carve deep shadows under multi-story skeleton bridges!
float computeHbao(float z, float dither) {
  if (aoStrength <= 0.001) return 1.0;
  float xp = depthAt(vec2(1.0, 0.0)) - z;
  float xm = z - depthAt(vec2(-1.0, 0.0));
  float yp = depthAt(vec2(0.0, 1.0)) - z;
  float ym = z - depthAt(vec2(0.0, -1.0));
  float dx = abs(xp) < abs(xm) ? xp : xm;
  float dy = abs(yp) < abs(ym) ? yp : ym;
  vec3 normal = normalize(vec3(dx, dy, units));

  vec2 heading = vec2(cos(dither * 6.2831853), sin(dither * 6.2831853));
  mat2 rot = mat2(-0.737368878, 0.675490294, -0.675490294, -0.737368878);
  float occ = 0.0;
  for (int i = 0; i < 36; i++) {
    float t = (float(i) + 0.72) / 36.0;
    vec2 delta = floor((1.0 + (2.4 * t + 48.0 * t * t * t) / max(0.05, units)) * heading + 0.5);
    float h = z - depthAt(delta);
    vec3 v = vec3(delta * units, h);
    float len = max(0.0001, length(v));
    float horizon = dot(normal, v) / len;
    // Stronger micro-crevice sensitivity for comb tines & gear teeth
    float rangeFade = 1.0 - smoothstep(0.0, 16.0 + 104.0 * t, len);
    occ += max(0.0, horizon - 0.032) * rangeFade;
    heading = rot * heading;
  }
  return exp(-occ * 0.275 * aoStrength);
}

// Tight, ghost-free optical micro-bloom ONLY for true HDR gemstone fire (> 1.85)
// Eliminates any faint halo/ghosting on the top gold winding crown & comb outer edge!
vec3 sampleSelectiveBloom(vec2 uv) {
  vec3 bloom = vec3(0.0);
  float r1 = 2.2;
  float r2 = 5.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.78539816 + 0.19;
    vec2 dir = vec2(cos(a), sin(a)) * pixelSize;
    vec4 s1 = texture2D(source, uv + dir * r1);
    vec4 s2 = texture2D(source, uv + dir * r2);
    vec3 c1 = s1.rgb / max(0.001, s1.a);
    vec3 c2 = s2.rgb / max(0.001, s2.a);
    bloom += max(c1 - vec3(1.85), vec3(0.0)) * s1.a * 0.048;
    bloom += max(c2 - vec3(2.05), vec3(0.0)) * s2.a * 0.024;
  }
  return bloom;
}

// High-contrast photographic watch-catalog filmic curve (richer deep blacks & crisp highlight rolloff)
vec3 filmicToneMap(vec3 x) {
  vec3 mapped = clamp((x * (2.58 * x + 0.11)) / (x * (2.30 * x + 0.72) + 0.22), 0.0, 1.0);
  return mapped;
}

void main() {
  float z = depthAt(vec2(0.0));
  float grain = hash(gl_FragCoord.xy);
  vec2 uv = vUv;

  // Master-Atelier Warm Charcoal-Stone Gallery (noirMix = 0) <-> Dramatic Obsidian Showcase Noir (noirMix = 1)
  // Deep radial vignette eliminates flat pale gray wash and makes satin gold & blued steel BLAZE!
  float spot = 1.0 - smoothstep(0.02, 0.96, distance(uv, vec2(0.49, 0.54)));
  float cornerVig = 1.0 - smoothstep(0.32, 1.18, length((uv - vec2(0.50, 0.50)) * vec2(1.18, 1.0)));
  float floorShade = smoothstep(0.0, 0.36, uv.y);

  // Neutral-warm museum limestone-charcoal studio (zero pinkish cast, rich tonal depth!)
  vec3 galleryBg = mix(vec3(0.285, 0.282, 0.278), vec3(0.618, 0.606, 0.585), spot * 0.88 + cornerVig * 0.12);
  galleryBg *= mix(0.84, 1.0, floorShade);

  // Deep obsidian luxury salon showcase
  vec3 noirBg = mix(vec3(0.024, 0.029, 0.044), vec3(0.135, 0.158, 0.212), spot);
  noirBg *= mix(0.76, 1.0, floorShade);

  vec3 bg = mix(galleryBg, noirBg, noirMix);
  bg += 0.008 * (grain - 0.5);

  vec4 surface = texture2D(source, uv);
  vec3 bloom = sampleSelectiveBloom(uv) * mix(0.48, 0.82, noirMix);

  vec3 col = bg;
  if (surface.a > 0.001) {
    float ao = computeHbao(z, fract(grain + phase));
    vec3 linearColor = surface.rgb / max(0.001, surface.a);
    // Apply sculptural HBAO to metallic/stone surfaces while keeping jewel & spark HDR fire clean
    vec3 baseLit = min(linearColor, vec3(1.25)) * ao + max(linearColor - vec3(1.25), vec3(0.0));
    vec3 graded = pow(filmicToneMap(baseLit + bloom), vec3(1.0 / 2.2));
    col = mix(bg, graded, surface.a);
  } else {
    col = clamp(bg + pow(filmicToneMap(bloom), vec3(1.0 / 2.2)) * 0.38, 0.0, 1.0);
  }

  gl_FragColor = vec4(col, 1.0);
}`;

export function createPostPipeline(
  renderer: THREE.WebGLRenderer,
  cameraRange: number,
): PostPipeline {
  const supportsFloat = renderer.extensions.has("EXT_color_buffer_float");
  const depthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: supportsFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    samples: 4,
    depthTexture,
  });

  const uniforms = {
    source: { value: target.texture },
    depthMap: { value: depthTexture },
    pixelSize: { value: new THREE.Vector2(1, 1) },
    range: { value: cameraRange },
    units: { value: 1 },
    aoStrength: { value: 1 },
    noirMix: { value: 0 },
    phase: { value: 0 },
  };

  const postScene = new THREE.Scene();
  const postCamera = new THREE.Camera();
  const postGeo = new THREE.PlaneGeometry(2, 2);
  const postMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: POST_VERTEX,
    fragmentShader: POST_FRAGMENT,
    depthWrite: false,
    depthTest: false,
  });
  const quad = new THREE.Mesh(postGeo, postMat);
  quad.frustumCulled = false;
  postScene.add(quad);

  return {
    target,
    setSize(pixelWidth: number, pixelHeight: number) {
      const w = Math.max(1, Math.round(pixelWidth));
      const h = Math.max(1, Math.round(pixelHeight));
      target.setSize(w, h);
      uniforms.pixelSize.value.set(1 / w, 1 / h);
    },
    render(r, scene, camera, worldUnitsPerPixel, aoStrength, noirMix, phase) {
      uniforms.range.value = camera.far - camera.near;
      uniforms.units.value = worldUnitsPerPixel;
      uniforms.aoStrength.value = aoStrength;
      uniforms.noirMix.value = noirMix;
      uniforms.phase.value = phase;

      r.setRenderTarget(target);
      r.render(scene, camera);
      r.setRenderTarget(null);
      r.render(postScene, postCamera);
    },
    dispose() {
      target.dispose();
      depthTexture.dispose();
      postGeo.dispose();
      postMat.dispose();
    },
  };
}
