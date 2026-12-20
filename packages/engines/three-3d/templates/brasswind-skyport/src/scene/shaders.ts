import * as THREE from "three";

export interface SurfaceUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  atlas: THREE.IUniform<THREE.Texture>;
  wash: THREE.IUniform<THREE.Texture>;
  poses: THREE.IUniform<THREE.DataTexture>;
  sunDepth: THREE.IUniform<THREE.Texture | null>;
  movingDepth: THREE.IUniform<THREE.Texture | null>;
  sunDir: THREE.IUniform<THREE.Vector3>;
  sunVP: THREE.IUniform<THREE.Matrix4>;
  timer: THREE.IUniform<number>;
  sunMood: THREE.IUniform<number>;
  skiffGlowPos: THREE.IUniform<THREE.Vector3>;
  skiffGlowPower: THREE.IUniform<number>;
  beaconPos: THREE.IUniform<THREE.Vector3>;
}

const SHARED_VERT = /* glsl */ `
uniform sampler2D poses;
uniform float timer;
in vec4 tint;
in vec4 style;
out vec3 worldPos;
out vec3 worldNorm;
out vec3 anchorPos;
flat out vec4 detail;
flat out vec3 baseColor;
out vec2 texCoord;

void main() {
  mat4 m = instanceMatrix;
  if (tint.w > 0.5) {
    int k = int(tint.w + 0.25);
    mat4 pose = mat4(
      texelFetch(poses, ivec2(0, k), 0),
      texelFetch(poses, ivec2(1, k), 0),
      texelFetch(poses, ivec2(2, k), 0),
      texelFetch(poses, ivec2(3, k), 0)
    );
    m = pose * m;
  }

  vec3 localPos = position;
  vec3 localNorm = normal;

  // Vertex-wind cloth flutter for pennants & banners (style.w ~ -3.0)
  if (style.w < -2.5 && style.w > -3.5) {
    float tip = clamp(uv.x, 0.0, 1.0);
    float phase = m[3].x * 0.21 + m[3].z * 0.17;
    float flutter = sin(timer * 5.2 + tip * 5.4 + phase) * 0.16
                  + sin(timer * 8.6 - tip * 8.0 + phase * 1.4) * 0.055;
    localPos.z += flutter * tip * tip;
    localPos.y += cos(timer * 3.8 + tip * 3.2 + phase) * 0.04 * tip;
  }

  // Gentle billowing curl wave for sculpted ribbon steam plumes (style.w ~ -2.0)
  if (style.w < -1.5 && style.w > -2.5) {
    float rise = clamp(uv.x, 0.0, 1.0);
    float phase = m[3].x * 0.37 + m[3].z * 0.29;
    float sway = sin(timer * 1.7 - rise * 4.5 + phase) * 0.18 * rise;
    float puff = 1.0 + 0.09 * sin(timer * 2.4 - rise * 7.0 + phase);
    localPos.x = localPos.x * puff + sway;
    localPos.z = localPos.z * puff + cos(timer * 1.4 - rise * 3.6 + phase) * 0.12 * rise;
  }

  vec4 wPos = m * vec4(localPos, 1.0);
  worldPos = wPos.xyz;
  anchorPos = (instanceMatrix * vec4(localPos, 1.0)).xyz;
  mat3 q = mat3(m);
  vec3 invScaleSq = vec3(
    max(1e-6, dot(q[0], q[0])),
    max(1e-6, dot(q[1], q[1])),
    max(1e-6, dot(q[2], q[2]))
  );
  worldNorm = normalize(q * (localNorm / invScaleSq));
  texCoord = uv * style.yz;
  detail = style;
  baseColor = tint.rgb;
  gl_Position = projectionMatrix * viewMatrix * wPos;
}
`;

const ATLAS_HELPER = /* glsl */ `
uniform sampler2D atlas;
in vec3 worldPos;
in vec3 worldNorm;
in vec3 anchorPos;
flat in vec4 detail;
flat in vec3 baseColor;
in vec2 texCoord;

vec4 sampleAtlasCell(vec2 uvCoord) {
  vec2 cell = vec2(mod(detail.x, 8.0), 7.0 - floor(detail.x / 8.0));
  vec2 atlasUv = (cell + fract(uvCoord) * 0.96875 + 0.015625) / 8.0;
  vec2 gradUv = uvCoord * 0.12109;
  return textureGrad(atlas, atlasUv, dFdx(gradUv), dFdy(gradUv));
}
`;

export function createDepthMaterial(uniforms: SurfaceUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader: SHARED_VERT,
    side: THREE.DoubleSide,
    colorWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: 1.5,
    polygonOffsetUnits: 2.0,
    fragmentShader:
      ATLAS_HELPER +
      /* glsl */ `
void main() {
  // Clouds, steam ribbons, water & energy rings do not cast hard architectural shadows
  if (detail.w < -0.5) discard;
  if (detail.x >= 15.5 && detail.x <= 18.5 && sampleAtlasCell(texCoord).a < 0.48) discard;
}
`,
  });
}

export function createSurfaceMaterial(uniforms: SurfaceUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader: SHARED_VERT,
    side: THREE.DoubleSide,
    fragmentShader:
      ATLAS_HELPER +
      /* glsl */ `
uniform vec3 sunDir;
uniform mat4 sunVP;
uniform sampler2D sunDepth;
uniform sampler2D movingDepth;
uniform sampler2D wash;
uniform float timer;
uniform float sunMood;
uniform vec3 skiffGlowPos;
uniform float skiffGlowPower;
uniform vec3 beaconPos;

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outContour;

float sampleShadow(vec3 p, vec3 n, float nl) {
  float nCos = clamp(nl, 0.0, 1.0);
  float nOff = mix(0.16, 0.08, nCos);
  vec3 sc = (sunVP * vec4(p + n * nOff, 1.0)).xyz * 0.5 + 0.5;
  if (any(greaterThan(abs(sc - 0.5), vec3(0.498)))) return 0.94;
  float stillBias = mix(0.00075, 0.00024, nCos);
  float movBias = mix(0.00095, 0.00040, nCos);

  // Manual 2x2 bilinear PCF on static shadow map (4 fetches, smooth penumbra)
  vec2 sunSize = vec2(textureSize(sunDepth, 0));
  vec2 sunTexel = 1.0 / sunSize;
  vec2 sunCoord = sc.xy * sunSize - 0.5;
  vec2 sf = fract(sunCoord);
  vec2 sunBase = (floor(sunCoord) + 0.5) * sunTexel;
  float s00 = step(sc.z - stillBias, texture(sunDepth, sunBase).x);
  float s10 = step(sc.z - stillBias, texture(sunDepth, sunBase + vec2(sunTexel.x, 0.0)).x);
  float s01 = step(sc.z - stillBias, texture(sunDepth, sunBase + vec2(0.0, sunTexel.y)).x);
  float s11 = step(sc.z - stillBias, texture(sunDepth, sunBase + sunTexel).x);
  float stillVis = mix(mix(s00, s10, sf.x), mix(s01, s11, sf.x), sf.y);

  // Manual 2x2 bilinear PCF on dynamic shadow map (aligned to movingDepth texels)
  vec2 movSize = vec2(textureSize(movingDepth, 0));
  vec2 movTexel = 1.0 / movSize;
  vec2 movCoord = sc.xy * movSize - 0.5;
  vec2 mf = fract(movCoord);
  vec2 movBase = (floor(movCoord) + 0.5) * movTexel;
  float m00 = step(sc.z - movBias, texture(movingDepth, movBase).x);
  float m10 = step(sc.z - movBias, texture(movingDepth, movBase + vec2(movTexel.x, 0.0)).x);
  float m01 = step(sc.z - movBias, texture(movingDepth, movBase + vec2(0.0, movTexel.y)).x);
  float m11 = step(sc.z - movBias, texture(movingDepth, movBase + movTexel).x);
  float movVis = mix(mix(m00, m10, mf.x), mix(m01, m11, mf.x), mf.y);

  return stillVis * (0.14 + 0.86 * movVis);
}

void main() {
  vec2 uvSample = texCoord;
  bool isWater = (detail.w < -3.5 && detail.w > -4.5);
  bool isCloud = (detail.w < -0.5 && detail.w > -1.5);
  bool isSteam = (detail.w < -1.5 && detail.w > -2.5);
  bool isCloth = (detail.w < -2.5 && detail.w > -3.5);

  if (isWater) {
    uvSample.y += timer * 0.85;
  }

  vec4 texel = detail.x > 0.5 ? sampleAtlasCell(uvSample) : vec4(1.0);
  if (texel.a < 0.46) discard;

  vec3 n = normalize(worldNorm) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 eye = normalize(cameraPosition - worldPos);
  float dist = distance(worldPos, cameraPosition);
  float nl = dot(n, sunDir);
  float rim = 1.0 - max(0.0, dot(n, eye));

  // Multi-scale object-space watercolor paper & graphite wash (macro gouache mottling + distance-faded fine tooth)
  vec2 washField = vec2(anchorPos.x + 0.69 * anchorPos.z, anchorPos.y - 0.41 * anchorPos.z);
  float washFine = texture(wash, washField * 0.23).r;
  float washBroad = texture(wash, washField * 0.058 + vec2(0.31, 0.17)).r;
  float washTone = mix(washFine, washBroad, clamp(0.42 + dist * 0.016, 0.42, 0.90));

  float emit = max(0.0, detail.w);
  vec3 rgb;
  float contourWeight = 1.0;

  if (isCloud) {
    // Ghibli / Moebius painterly cumulus lighting: ultra-soft cream top, peach mid, dusty lavender base
    float cl = dot(n, sunDir);
    float upBias = n.y * 0.5 + 0.5;
    float band = 0.34 * smoothstep(-0.46, -0.10, cl)
               + 0.40 * smoothstep(0.00, 0.28, cl)
               + 0.26 * upBias;
    vec3 shadowCol = mix(vec3(0.66, 0.65, 0.79), vec3(0.46, 0.34, 0.52), sunMood);
    vec3 midCol = mix(vec3(0.98, 0.85, 0.76), vec3(0.96, 0.60, 0.46), sunMood);
    vec3 topCol = mix(vec3(1.00, 0.97, 0.91), vec3(1.00, 0.86, 0.65), sunMood);
    rgb = mix(shadowCol, midCol, smoothstep(0.04, 0.52, band));
    rgb = mix(rgb, topCol, smoothstep(0.45, 0.92, band));
    rgb *= baseColor * (0.92 + 0.12 * washTone);
    float silver = pow(max(0.0, dot(-eye, sunDir)), 3.6) * pow(rim, 1.6);
    rgb += mix(vec3(1.0, 0.92, 0.74), vec3(1.0, 0.65, 0.34), sunMood) * silver * 0.44;
    // Near-zero hard contour line on clouds so cumulus sea feels soft & billowy, never hard-edged dunes!
    contourWeight = 0.04;
  } else if (isSteam) {
    // Curled ribbon steam plume & aqueduct waterfall mist
    float sl = dot(n, sunDir) * 0.5 + 0.5;
    float toon = 0.35 * smoothstep(0.22, 0.45, sl) + 0.45 * smoothstep(0.54, 0.76, sl) + 0.20 * sl;
    vec3 coolBase = mix(vec3(0.76, 0.72, 0.80), vec3(0.64, 0.46, 0.56), sunMood);
    vec3 warmTop = mix(vec3(1.0, 0.95, 0.87), vec3(1.0, 0.78, 0.58), sunMood);
    rgb = baseColor * mix(coolBase, warmTop, toon) * (0.88 + 0.16 * washTone);
    contourWeight = 0.38;
  } else if (isWater) {
    // Shimmering hand-inked aquamarine aqueduct & cascading waterfall
    float sparkle = pow(max(0.0, dot(reflect(-sunDir, n), eye)), 20.0);
    float foam = smoothstep(0.72, 0.96, texel.r);
    rgb = mix(baseColor * texel.rgb, vec3(1.0, 0.97, 0.88), foam * 0.58);
    rgb *= mix(vec3(0.88, 0.95, 1.0), vec3(1.0, 0.84, 0.72), sunMood);
    rgb += vec3(1.0, 0.93, 0.76) * sparkle * 0.45;
    emit = foam * 0.22;
    contourWeight = 0.58;
  } else {
    float sunlit = nl > 0.0 ? sampleShadow(worldPos, n, nl) : 0.0;
    float sunBand = sunlit * (0.38 * smoothstep(-0.03, 0.09, nl) + 0.53 * max(nl, 0.0) + 0.09 * smoothstep(0.68, 0.72, nl));
    float skyFactor = n.y * 0.5 + 0.5;
    vec3 dye = baseColor * texel.rgb * (0.24 + 0.88 * washTone);

    if (detail.x >= 7.5 && detail.x < 15.5) {
      // Subtle bay-window recessed edge darkening
      dye *= 1.0 - 0.22 * pow(abs(fract(texCoord.x) * 2.0 - 1.0), 2.0);
    }

    // Deep dramatic plum-slate shadows vs crisp golden sunlit highlights (high warm-vs-cool contrast!)
    vec3 shadowAmb = mix(vec3(0.30, 0.25, 0.41), vec3(0.20, 0.16, 0.34), sunMood);
    vec3 skyAmb = mix(vec3(0.72, 0.80, 0.91), vec3(0.55, 0.46, 0.65), sunMood);
    vec3 sunTint = mix(vec3(0.80, 0.61, 0.35), vec3(0.95, 0.46, 0.21), sunMood);
    vec3 ambient = mix(shadowAmb, skyAmb, skyFactor);

    rgb = dye * (ambient + sunBand * sunTint) + mix(vec3(0.014, 0.012, 0.036), vec3(0.03, 0.018, 0.05), sunMood) * (1.0 - sunBand);
    // Warm cloud-sea bounce light from underneath
    rgb += mix(vec3(0.14, 0.078, 0.042), vec3(0.16, 0.068, 0.04), sunMood) * max(0.0, -n.y);

    // Crisp brass specular glint + sunlit Fresnel rim
    float spec = pow(max(0.0, dot(reflect(-sunDir, n), eye)), 26.0) * sunlit;
    vec3 rimCol = mix(vec3(1.0, 0.88, 0.58), vec3(1.0, 0.66, 0.36), sunMood);
    rgb += rimCol * (0.24 * spec + 0.14 * pow(rim, 3.0) * (0.18 + 0.82 * sunlit));

    // Warm local lantern bounce lights (Grand Sun-Arch lantern + Active Pier Beacon + Skiff furnace)
    vec3 archLamp = vec3(0.0, 21.5, -14.0) - worldPos;
    float warmLight = max(0.0, dot(normalize(archLamp), n)) / (1.0 + 0.032 * dot(archLamp, archLamp));
    vec3 toBeacon = (beaconPos + vec3(0.0, 5.0, 0.0)) - worldPos;
    warmLight += 0.95 * max(0.0, dot(normalize(toBeacon), n)) / (1.0 + 0.025 * dot(toBeacon, toBeacon));
    vec3 toSkiff = skiffGlowPos - worldPos;
    warmLight += skiffGlowPower * max(0.0, dot(normalize(toSkiff), n)) / (1.0 + 0.18 * dot(toSkiff, toSkiff));
    rgb += vec3(0.94, 0.50, 0.15) * warmLight * (0.72 + 0.85 * sunMood);

    // Warm lit window panes receive refined, restrained golden-honey bloom (never garish neon-yellow!);
    // Shaded deep peacock-blue panes catch crisp cerulean sky reflections!
    bool isWindow = (detail.x >= 7.5 && detail.x < 15.5);
    bool isLanternGlass = (detail.x > 36.5 && detail.x < 37.5);
    if (isWindow && texel.r > 0.72 && texel.g < 0.92 && texel.r > texel.b * 1.48) {
      float duskBoost = mix(0.68, 1.14, sunMood);
      emit = max(emit, texel.g * duskBoost);
      rgb = mix(rgb, texel.rgb * vec3(1.24, 1.03, 0.72), mix(0.80, 0.94, sunMood));
    } else if (isWindow && texel.b > texel.r * 1.08) {
      // Shaded peacock-blue glass panes reflect crisp cerulean skylight & subtle golden Fresnel rim
      vec3 skyRefl = mix(vec3(0.15, 0.35, 0.48), vec3(0.24, 0.22, 0.40), sunMood);
      rgb += skyRefl * (0.38 + 0.56 * rim) + vec3(0.95, 0.84, 0.58) * spec * 0.38;
    } else if (isLanternGlass) {
      // Ribbed amber-orange wrought-iron lantern globe: warm orange gradient, zero blown-out white-yellow blob
      float duskBoost = mix(0.64, 1.12, sunMood);
      float glassBright = smoothstep(0.32, 0.78, texel.r);
      emit = glassBright * duskBoost;
      rgb = mix(rgb, texel.rgb * vec3(1.16, 0.94, 0.66), glassBright * 0.86);
    } else if (emit > 0.0) {
      float duskScale = mix(0.92, 1.24, sunMood);
      emit *= duskScale;
      rgb = mix(rgb, baseColor * texel.rgb * 1.06, min(1.0, emit * 1.2));
    }

    if (isCloth) contourWeight = 0.78;
  }

  // Refined 3-layer aerial perspective fog: crisp jewel-toned mid-harbor, dreamy peach-lavender horizon!
  float fogRate = isCloud ? 0.0019 : 0.0038;
  float fog = 1.0 - exp(-pow(dist * fogRate, 1.62));
  vec3 hazeLow = mix(vec3(0.96, 0.82, 0.71), vec3(0.88, 0.46, 0.32), sunMood);
  vec3 hazeMid = mix(vec3(0.76, 0.72, 0.80), vec3(0.54, 0.35, 0.48), sunMood);
  vec3 hazeHigh = mix(vec3(0.40, 0.68, 0.80), vec3(0.26, 0.24, 0.44), sunMood);
  vec3 haze = mix(hazeLow, hazeMid, smoothstep(-0.22, 0.14, -eye.y));
  haze = mix(haze, hazeHigh, smoothstep(0.10, 0.48, -eye.y));
  rgb = mix(rgb, haze, fog * 0.92);

  outColor = vec4(rgb, clamp(emit * (1.0 - fog * 0.85), 0.0, 1.55));
  outContour = vec4(n * 0.5 + 0.5, contourWeight);
}
`,
  });
}

export interface PostUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  image: THREE.IUniform<THREE.Texture>;
  faces: THREE.IUniform<THREE.Texture>;
  depths: THREE.IUniform<THREE.Texture>;
  sunDir: THREE.IUniform<THREE.Vector3>;
  sunScreenPos: THREE.IUniform<THREE.Vector2>;
  sunInFront: THREE.IUniform<number>;
  cameraTransform: THREE.IUniform<THREE.Matrix4>;
  projectionInv: THREE.IUniform<THREE.Matrix4>;
  planes: THREE.IUniform<THREE.Vector2>;
  size: THREE.IUniform<THREE.Vector2>;
  inkWeight: THREE.IUniform<number>;
  sunMood: THREE.IUniform<number>;
  boostPulse: THREE.IUniform<number>;
  timer: THREE.IUniform<number>;
}

export const FULLSCREEN_VERT = /* glsl */ `
out vec2 st;
void main() {
  st = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export function createPostMaterial(uniforms: PostUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
uniform sampler2D image;
uniform sampler2D faces;
uniform sampler2D depths;
uniform mat4 cameraTransform;
uniform mat4 projectionInv;
uniform vec2 size;
uniform vec2 planes;
uniform vec3 sunDir;
uniform vec2 sunScreenPos;
uniform float sunInFront;
uniform float inkWeight;
uniform float sunMood;
uniform float boostPulse;
uniform float timer;

in vec2 st;
out vec4 outColor;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float linearDepth(vec2 uv) {
  float z = texture(depths, clamp(uv, vec2(0.001), vec2(0.999))).r;
  return planes.x * planes.y / (planes.y - z * (planes.y - planes.x));
}

// Multi-ring soft optical bloom sampling actual warm emissive color across mip cascade
vec3 sampleOpticalBloom(vec2 uv, vec2 px) {
  vec3 acc = vec3(0.0);
  // Ring 1 (tight warm lantern halo)
  vec2 r1 = px * 5.0;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.0471975;
    vec4 s = textureLod(image, uv + vec2(cos(a), sin(a)) * r1, 2.2);
    acc += s.rgb * max(0.0, s.a - 0.08) * 0.12;
  }
  // Ring 2 (medium silky atmospheric scatter)
  vec2 r2 = px * 15.0;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.0471975 + 0.52;
    vec4 s = textureLod(image, uv + vec2(cos(a), sin(a)) * r2, 3.8);
    acc += s.rgb * max(0.0, s.a - 0.05) * 0.15;
  }
  // Wide soft atmospheric bloom core
  vec4 w1 = textureLod(image, uv, 5.1);
  vec4 w2 = textureLod(image, uv, 6.2);
  acc += w1.rgb * w1.a * 0.42 + w2.rgb * w2.a * 0.34;
  return acc;
}

void main() {
  vec2 px = 1.0 / size;
  vec3 viewRay = (projectionInv * vec4(st * 2.0 - 1.0, 1.0, 1.0)).xyz;
  float viewRayLen = length(viewRay);
  vec3 viewRayWorld = mat3(cameraTransform) * viewRay;
  vec3 dir = viewRayWorld / max(1e-5, viewRayLen);
  float z = linearDepth(st);
  vec4 mainSample = textureLod(image, st, 0.0);
  vec4 face = texture(faces, st);
  vec3 c = mainSample.rgb;
  float seed = hash12(gl_FragCoord.xy);
  bool isSky = z > planes.y * 0.985;

  if (isSky) {
    // Rich Franco-Belgian cerulean-to-apricot sky shifting into lantern twilight with sunMood
    vec3 horizonCol = mix(vec3(1.00, 0.85, 0.64), vec3(0.96, 0.45, 0.25), sunMood);
    vec3 midSkyCol = mix(vec3(0.31, 0.67, 0.79), vec3(0.35, 0.28, 0.50), sunMood);
    vec3 zenithCol = mix(vec3(0.09, 0.27, 0.47), vec3(0.08, 0.10, 0.25), sunMood);
    c = mix(horizonCol, midSkyCol, smoothstep(-0.18, 0.17, dir.y));
    c = mix(c, zenithCol, smoothstep(0.11, 0.88, dir.y));

    float sunDot = max(0.0, dot(sunDir, dir));
    vec3 sunGlowCol = mix(vec3(0.68, 0.49, 0.24), vec3(1.0, 0.54, 0.22), sunMood);
    c += sunGlowCol * pow(sunDot, 8.0) * 0.85;
    c += vec3(1.0, 0.95, 0.82) * smoothstep(0.9965, 0.9992, sunDot) * 0.92;
  }

  // Hand-inked depth silhouette & normal-crease line art (live tunable via inkWeight)
  float wt = clamp(size.y * 0.001, 0.78, 1.55) * mix(0.68, 1.32, clamp(inkWeight * 0.65, 0.0, 1.0));
  float edge = 0.0;
  float crease = 0.0;
  float ao = 0.0;
  vec2 stepOff = px * wt;

  // World-space surface normal & exact grazing-angle planar depth-gradient compensation
  vec3 rawN = face.xyz * 2.0 - 1.0;
  float rawNLen = length(rawN);
  vec3 surfN = rawNLen > 0.001 ? rawN / rawNLen : -dir;
  float ndotvRaw = (isSky || face.a < 0.01) ? 1.0 : abs(dot(surfN, dir));
  float ndotv = max(0.03, ndotvRaw);
  float rayPerPx = 2.0 * projectionInv[1][1] / max(1.0, size.y);
  float planarSlope = (isSky || face.a < 0.01)
    ? 0.0
    : (sqrt(max(0.0, 1.0 - ndotv * ndotv)) / max(0.03, ndotvRaw * viewRayLen)) * (ceil(wt) * rayPerPx);
  float edgeLo = 0.0032 + planarSlope * 1.45;
  float edgeHi = 0.0145 + planarSlope * 2.15;
  float creaseSlopeLim = 0.019 + planarSlope * 1.5;

  for (int i = 0; i < 4; i++) {
    float a = float(i) * 1.5707963;
    vec2 d = vec2(cos(a), sin(a)) * stepOff;
    float ds = linearDepth(st + d);
    vec4 f = texture(faces, st + d);
    float slope = (z - ds) / max(0.1, min(z, ds));
    edge = max(edge, smoothstep(edgeLo, edgeHi, slope) * f.a);
    crease = max(crease, smoothstep(0.28, 0.78, length(f.xyz - face.xyz)) * face.a * step(abs(slope), creaseSlopeLim));
  }

  // 6-tap spiral SSAO with tangent-plane depth bias subtraction & grazing attenuation
  if (!isSky) {
    vec3 camRight = cameraTransform[0].xyz;
    vec3 camUp = cameraTransform[1].xyz;
    vec3 nFace = dot(surfN, viewRayWorld) > 0.0 ? -surfN : surfN;
    float D0 = min(dot(nFace, viewRayWorld), -0.03 * viewRayLen);
    for (int i = 0; i < 6; i++) {
      float a = (float(i) + seed) * 2.39996;
      vec2 d = vec2(cos(a), sin(a)) * stepOff * (2.8 + float(i) * 1.55) * clamp(48.0 / z, 0.42, 1.9);
      vec3 deltaRayWorld = camRight * (d.x * 2.0 * projectionInv[0][0]) + camUp * (d.y * 2.0 * projectionInv[1][1]);
      float D1 = D0 + dot(nFace, deltaRayWorld);
      float planeBias = (D1 < D0) ? z * (1.0 - D0 / min(D1, -0.001)) * 1.15 : 0.0;
      float diff = (z - linearDepth(st + d)) - planeBias;
      ao += smoothstep(0.04, 0.26, diff) * (1.0 - smoothstep(0.28, 3.0, diff));
    }
    c *= 1.0 - ao * 0.038 * face.a * smoothstep(0.08, 0.30, ndotv) * (1.0 - min(1.0, mainSample.a));
  }

  // Soft distant aerial ink fade so far skyline towers dissolve gracefully into peach-lavender mist!
  float distFade = mix(1.0, 0.12, smoothstep(30.0, 165.0, z));
  float line = clamp(max(edge * 0.84 * mix(0.28, 1.0, distFade), crease * 0.52 * distFade) * inkWeight, 0.0, 1.0);
  if (isSky) distFade = 0.85;
  vec3 nearInk = vec3(0.095, 0.072, 0.092) + c * 0.085;
  vec3 farInk = mix(vec3(0.50, 0.41, 0.52), vec3(0.36, 0.24, 0.38), sunMood);
  vec3 inkCol = mix(farInk, nearInk, distFade);
  c = mix(c, inkCol, line * (0.72 + 0.28 * distFade));

  // True optical warm lantern bloom (tinted golden-amber, restrained in daylight, rich at Golden Dusk)
  vec3 bloom = sampleOpticalBloom(st, px);
  vec3 warmTint = mix(vec3(1.0, 0.74, 0.36), vec3(1.0, 0.62, 0.24), sunMood);
  c += bloom * warmTint * mix(0.48, 0.94, sunMood);

  // Diagonal golden volumetric sun-shaft god-rays piercing through archways & gear silhouettes
  if (sunInFront > 0.01) {
    vec2 toSun = sunScreenPos - st;
    float rayLen = length(toSun);
    vec2 stepRay = toSun * (0.74 / 12.0);
    vec2 sampleUv = st + stepRay * seed;
    float shaft = 0.0;
    float decay = 1.0;
    for (int i = 0; i < 12; i++) {
      sampleUv += stepRay;
      float sz = linearDepth(sampleUv);
      float skyOpen = step(planes.y * 0.92, sz);
      shaft += skyOpen * decay;
      decay *= 0.88;
    }
    shaft /= 12.0;
    float sunAlign = pow(max(0.0, dot(dir, sunDir)), 2.6);
    float radialMask = exp(-rayLen * 1.15);
    float shimmer = 0.88 + 0.12 * sin(st.x * 26.0 - st.y * 18.0 + timer * 0.7);
    vec3 rayCol = mix(vec3(1.0, 0.86, 0.56), vec3(1.0, 0.60, 0.30), sunMood);
    c += rayCol * shaft * sunInFront * (0.20 * radialMask + 0.24 * sunAlign) * shimmer;
  }

  // Subtle boost-rush warm edge shimmer during Steam-Boost
  if (boostPulse > 0.01) {
    float edgeMask = smoothstep(0.28, 0.76, length(st - 0.5));
    c += vec3(0.24, 0.14, 0.04) * edgeMask * boostPulse;
  }

  // Ligne-claire vibrant print grade + gentle vignette + fine cold-press paper grain
  c = mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, 1.16);
  c = (c - 0.44) * 1.075 + 0.44;
  c *= 1.0 - 0.15 * dot(st - 0.5, st - 0.5);
  float postLuma = dot(c, vec3(0.299, 0.587, 0.114));
  c += (seed - 0.5) * 0.012 * mix(0.35, 1.0, clamp(postLuma, 0.0, 1.0));

  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`,
  });
}

export function createFxaaMaterial(
  inputMap: THREE.Texture,
  sizeUniform: THREE.IUniform<THREE.Vector2>,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      inputMap: { value: inputMap },
      size: sizeUniform,
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
in vec2 st;
uniform vec2 size;
uniform sampler2D inputMap;
out vec4 result;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 px = 1.0 / size;
  vec3 rgb = texture(inputMap, st).rgb;
  float nw = luma(texture(inputMap, st + px * vec2(-1.0, 1.0)).rgb);
  float ne = luma(texture(inputMap, st + px).rgb);
  float sw = luma(texture(inputMap, st - px).rgb);
  float se = luma(texture(inputMap, st + px * vec2(1.0, -1.0)).rgb);
  vec2 tangent = vec2((nw + ne) - (sw + se), (nw + sw) - (ne + se));
  float contrast = max(max(nw, ne), max(sw, se)) - min(min(nw, ne), min(sw, se));
  tangent = clamp(tangent / (0.062 + min(abs(tangent.x), abs(tangent.y))), -4.0, 4.0) * px;
  vec3 sm = (texture(inputMap, st + tangent * 0.22).rgb + texture(inputMap, st - tangent * 0.22).rgb) * 0.5;
  result = vec4(mix(rgb, sm, 0.62 * smoothstep(0.075, 0.35, contrast)), 1.0);
}
`,
  });
}

/**
 * 3D Volumetric Diagonal Golden Sun-Shaft Light Curtains slicing physically
 * through the Grand Sun-Arch, Astrolabe Observatory, and Aqueduct from ANY angle.
 */
export function createGodRayBeamMaterial(sunMoodUniform: THREE.IUniform<number>, timerUniform: THREE.IUniform<number>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      sunMood: sunMoodUniform,
      timer: timerUniform,
    },
    vertexShader: /* glsl */ `
out vec2 vUv;
out vec3 vNormal;
out vec3 vViewDir;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`,
    fragmentShader: /* glsl */ `
uniform float sunMood;
uniform float timer;
in vec2 vUv;
in vec3 vNormal;
in vec3 vViewDir;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outContour;

void main() {
  float edgeSoft = sin(vUv.x * 3.14159265);
  float lenFade = smoothstep(0.0, 0.24, vUv.y) * (1.0 - smoothstep(0.58, 1.0, vUv.y));
  float facing = pow(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.45);
  float rays = 0.62 + 0.38 * sin(vUv.x * 16.0 + sin(timer * 0.45) * 0.8);
  float dust = 0.78 + 0.22 * sin(vUv.y * 22.0 - timer * 0.85 + vUv.x * 11.0);
  float alpha = edgeSoft * edgeSoft * lenFade * facing * rays * dust * mix(0.19, 0.27, sunMood);
  vec3 col = mix(vec3(1.0, 0.90, 0.62), vec3(1.0, 0.66, 0.32), sunMood);
  outColor = vec4(col * alpha, alpha * 0.45);
  outContour = vec4(0.0);
}
`,
  });
}

/**
 * Silky painted translucent wingtip contrail ribbon material (Porco Rosso style!).
 */
export function createContrailRibbonMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      boostMix: { value: 0 },
    },
    vertexShader: /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}
`,
    fragmentShader: /* glsl */ `
uniform float boostMix;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outContour;

void main() {
  // vUv.x = 0 at wingtip -> 1 at faded tail; vUv.y = 0..1 across ribbon width
  float crossSoft = sin(vUv.y * 3.14159265);
  float tailFade = smoothstep(0.0, 0.08, vUv.x) * pow(1.0 - vUv.x, 1.55);
  float alpha = crossSoft * tailFade * mix(0.32, 0.58, boostMix);
  vec3 col = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.72, 0.30), boostMix * 0.75);
  outColor = vec4(col * alpha, alpha * 0.52);
  outContour = vec4(0.0);
}
`,
  });
}
