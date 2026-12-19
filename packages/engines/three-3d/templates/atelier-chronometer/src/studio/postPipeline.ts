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
    obsidianMix: number,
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
uniform float obsidianMix;
uniform float phase;

float depthAt(vec2 offset) {
  return texture2D(depthMap, vUv + pixelSize * offset).r * range;
}

float hash(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// 36-tap golden-angle spiral world-space HBAO:
// Carves crisp dark contact shadows between all 128 comb tines, gear teeth, screw slots,
// and layered skeleton bridges at any orthographic macro zoom level.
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
  float result = 0.0;
  for (int i = 0; i < 36; i++) {
    float t = (float(i) + 0.81) / 36.0;
    vec2 delta = floor((1.0 + (3.6 * t + 54.0 * t * t * t) / max(0.06, units)) * heading + 0.5);
    float h = z - depthAt(delta);
    vec3 v = vec3(delta * units, h);
    float len = max(0.0001, length(v));
    float horizon = dot(normal, v) / len;
    // Boost tight micro-contact horizon occlusion (+24% below 12u) to carve razor-sharp inter-tine comb gaps & tooth roots!
    float microBoost = 1.0 + 0.24 * (1.0 - smoothstep(1.8, 12.0, len));
    result += max(0.0, horizon - 0.044) * (1.0 - smoothstep(0.0, 20.0 + 108.0 * t, len)) * microBoost;
    heading = rot * heading;
  }
  return exp(-result * 0.196 * aoStrength);
}

// Clean Leica-grade filmic tone curve (razor micro-contrast, zero milky wash, zero neon halo)
vec3 mapLight(vec3 x) {
  return clamp((x * (2.41 * x + 0.13)) / (x * (2.22 * x + 0.69) + 0.241), 0.0, 1.0);
}

void main() {
  float z = depthAt(vec2(0.0));
  float grain = hash(gl_FragCoord.xy);
  vec2 uv = vUv;

  // Leica Warm-Gray Museum Gallery (obsidianMix = 0)
  float lGallery = 1.0 - smoothstep(0.03, 1.15, distance(uv, vec2(0.32, 0.44)));
  float floorGrad = smoothstep(0.0, 0.24, uv.y);
  vec3 galleryBg = mix(vec3(0.515, 0.512, 0.502), vec3(0.732, 0.731, 0.725), lGallery);
  galleryBg *= mix(0.92, 1.0, floorGrad);

  // Obsidian Dark Gallery (obsidianMix = 1): deep studio slate with subtle focal sweep & base reflection sheen
  float lObsidian = 1.0 - smoothstep(0.04, 1.04, distance(uv, vec2(0.46, 0.54)));
  float tableBand = exp(-pow((uv.y - 0.11) / 0.09, 2.0)) * (1.0 - smoothstep(0.0, 0.55, abs(uv.x - 0.50)));
  vec3 obsidianBg = mix(vec3(0.026, 0.030, 0.039), vec3(0.114, 0.124, 0.145), lObsidian);
  obsidianBg += vec3(0.026, 0.028, 0.034) * tableBand;

  vec3 bg = mix(galleryBg, obsidianBg, obsidianMix);
  bg += 0.0075 * (grain - 0.5);

  vec4 surface = texture2D(source, uv);
  vec3 col = bg;
  if (surface.a > 0.001) {
    float ao = computeHbao(z, fract(grain + phase));
    vec3 lit = (surface.rgb / max(0.001, surface.a)) * ao;
    vec3 graded = pow(mapLight(lit), vec3(1.0 / 2.2));
    col = mix(bg, graded, surface.a);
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
    obsidianMix: { value: 0 },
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
    render(r, scene, camera, worldUnitsPerPixel, aoStrength, obsidianMix, phase) {
      uniforms.range.value = camera.far - camera.near;
      uniforms.units.value = worldUnitsPerPixel;
      uniforms.aoStrength.value = aoStrength;
      uniforms.obsidianMix.value = obsidianMix;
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
