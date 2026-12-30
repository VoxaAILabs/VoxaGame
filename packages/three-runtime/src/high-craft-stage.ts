import * as THREE from "three";
// In Three r180 RGBELoader is a deprecated wrapper around HDRLoader.
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { beginPendingIbl, cancelPendingIbl, completePendingIbl, ownsPendingIbl } from "./pending-ibl.js";
import { validateGeometryCount } from "./physics.js";
import { createDualTireSkidSystem } from "./street-track.js";

const moods = {
  morning: { hdr: "alpine-day", sun: [8, 5, 4], key: 0xffdfb1, power: 2.6, rim: 0xb5ddff,
    sky: 0x649bdb, horizon: 0xffe6ce, ibl: 0.72, exposure: 1.03 },
  noon: { hdr: "alpine-day", sun: [3, 12, 4], key: 0xfff6e4, power: 3.3, rim: 0xc4e7ff,
    sky: 0x3973ce, horizon: 0xe0f3ff, ibl: 0.85, exposure: 0.94 },
  sunset: { hdr: "golden-coast", sun: [-10, 2.2, 4], key: 0xffae57, power: 3.45, rim: 0xffdda1,
    sky: 0x5f65a4, horizon: 0xff8845, ibl: 0.62, exposure: 1.08 },
  twilight: { hdr: "night-city", sun: [-8, 3, -4], key: 0xb5c4ff, power: 1.05, rim: 0xff819c,
    sky: 0x202657, horizon: 0xbb6992, ibl: 0.55, exposure: 1.14 },
  night_floodlit: { hdr: "night-city", sun: [4, 10, -6], key: 0xb0ceff, power: 0.56, rim: 0x75cfff,
    sky: 0x050d23, horizon: 0x354261, ibl: 0.32, exposure: 1.12 },
} as const;

export type ArtKitMood = keyof typeof moods;
export interface ArtKitEnvironmentOptions {
  readonly mood?: ArtKitMood;
  /** Local art-kit URL. False skips loading and bakes the sky immediately. */
  readonly hdrUrl?: string | false;
  readonly background?: boolean;
  readonly center?: THREE.Vector3;
  /** Shadow camera half-width in world units. */
  readonly radius?: number;
}

export interface ArtKitEnvironment {
  readonly lights: THREE.Group;
  readonly ready: Promise<"hdr" | "procedural" | "disposed">;
  dispose(): void;
}

// Render the analytic dome once into PMREM. No sky draw or time uniform per frame.
function bakeSky(pmrem: THREE.PMREMGenerator, mood: ArtKitMood) {
  const p = moods[mood];
  const sky = new THREE.Scene();
  const dome = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, toneMapped: false,
    uniforms: {
      zenith: { value: new THREE.Color(p.sky) }, horizon: { value: new THREE.Color(p.horizon) },
      sun: { value: new THREE.Vector3(...p.sun).normalize() },
      tint: { value: new THREE.Color(p.key).multiplyScalar(mood === "night_floodlit" ? 0 : p.power) },
    },
    vertexShader: `
      varying vec3 ray;
      void main() {
        ray = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 ray;
      uniform vec3 zenith, horizon, sun, tint;
      void main() {
        vec3 d = normalize(ray);
        float glare = dot(d, sun);
        vec3 sky = mix(horizon, zenith, pow(max(0., d.y), .45));
        sky += tint * (.27 * pow(max(0., glare), 24.) + 6. * smoothstep(.9996, .9999, glare));
        gl_FragColor = vec4(mix(zenith * .12, sky, smoothstep(-.12, .015, d.y)), 1.);
      }`,
  }));
  sky.add(dome);
  try { return pmrem.fromScene(sky); }
  finally { dome.geometry.dispose(); dome.material.dispose(); }
}

const stages = new WeakMap<THREE.Scene, ArtKitEnvironment>();

/** For a self-managed WebGL2 stage. Replacing a mood releases its earlier light rig and map. */
export function applyArtKitEnvironment(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, options: ArtKitEnvironmentOptions = {},
): ArtKitEnvironment {
  const mood = options.mood ?? "noon", p = moods[mood];
  const radius = options.radius ?? 18;
  if (!(radius > 0 && Number.isFinite(radius))) throw new RangeError("Expected a positive stage radius");
  stages.get(scene)?.dispose();
  const { toneMapping, outputColorSpace, toneMappingExposure } = renderer;
  const { enabled, type } = renderer.shadowMap;
  const { environment, environmentIntensity, background } = scene;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMappingExposure = p.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const lights = new THREE.Group();
  if (options.center) lights.position.copy(options.center);
  const key = new THREE.DirectionalLight(p.key, p.power);
  key.position.fromArray(p.sun).normalize().multiplyScalar(2 * radius);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.normalBias = radius * 0.001;
  Object.assign(key.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, far: 4 * radius });
  key.shadow.camera.updateProjectionMatrix();
  const rim = new THREE.DirectionalLight(p.rim, mood === "sunset" ? 1.65 : 0.85);
  rim.position.set(-p.sun[0], 4, -p.sun[2]);
  lights.add(key, key.target, rim, rim.target);
  if (mood === "night_floodlit") {
    // Inverse-square attenuation keeps emissive signage legible between pools.
    for (const x of [-1, 1]) for (const z of [-1, 1]) {
      const lamp = new THREE.SpotLight(0xd4eeff, radius * radius * 2.6, radius * 2, 0.46, 0.65);
      lamp.position.set(x * 0.76, 0.78, z * 0.7).multiplyScalar(radius);
      lamp.target.position.set(x * 0.33, 0, z * 0.38).multiplyScalar(radius);
      lights.add(lamp, lamp.target);
    }
  }
  scene.add(lights);

  let target: THREE.WebGLRenderTarget | undefined;
  let disposed = false;
  const owner = beginPendingIbl(scene);
  async function bake(): Promise<"hdr" | "procedural" | "disposed"> {
    const url = options.hdrUrl ?? "./assets/art-kit/hdri/" + p.hdr + ".hdr";
    let source: THREE.DataTexture | undefined;
    if (url && /^(?:\.\/)?[\w/-]+\.hdr$/i.test(url) && !url.startsWith("//")) {
      try { source = await new HDRLoader().loadAsync(url); }
      catch { /* A missing local asset falls back to the same mood's sky. */ }
    }
    let pmrem: THREE.PMREMGenerator | undefined;
    try {
      if (disposed || !ownsPendingIbl(scene, owner)) return "disposed";
      pmrem = new THREE.PMREMGenerator(renderer);
      target = source ? pmrem.fromEquirectangular(source) : bakeSky(pmrem, mood);
      scene.environment = target.texture;
      scene.environmentIntensity = p.ibl;
      if (options.background !== false) scene.background = target.texture;
      completePendingIbl(scene, owner);
      return source ? "hdr" : "procedural";
    } finally {
      cancelPendingIbl(scene, owner);
      pmrem?.dispose();
      source?.dispose();
    }
  }
  const stage = {
    lights, ready: bake(),
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelPendingIbl(scene, owner);
      stages.delete(scene);
      lights.removeFromParent();
      lights.traverse(node => { if (node instanceof THREE.Light) node.dispose(); });
      if (target && scene.environment === target.texture) {
        scene.environment = environment;
        scene.environmentIntensity = environmentIntensity;
      }
      if (target && scene.background === target.texture) scene.background = background;
      target?.dispose();
      Object.assign(renderer, { toneMapping, outputColorSpace, toneMappingExposure });
      Object.assign(renderer.shadowMap, { enabled, type });
    },
  };
  stages.set(scene, stage);
  return stage;
}

export interface WetSlickOptions {
  readonly color?: THREE.ColorRepresentation;
  readonly opacity?: number;
  /** Set to zero for water. */
  readonly oil?: number;
  readonly roughness?: number;
  readonly skyTint?: THREE.ColorRepresentation;
}

/** Share one material across UV-mapped planes or an InstancedMesh. Place them just above the road. */
export function createWetSlickMaterial(options: WetSlickOptions = {}): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    color: options.color ?? 0x10151a, roughness: options.roughness ?? 0.09, ior: 1.34,
    iridescence: THREE.MathUtils.clamp(options.oil ?? 0.32, 0, 1), iridescenceIOR: 1.46,
    transparent: true, opacity: options.opacity ?? 0.88, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  material.customProgramCacheKey = () => "wet-slick-v1";
  material.onBeforeCompile = shader => {
    shader.uniforms.slickSky = { value: new THREE.Color(options.skyTint ?? 0x96cafa) };
    shader.vertexShader = "varying vec4 slickCoord;\n" + shader.vertexShader.replace("#include <project_vertex>", `
      #include <project_vertex>
      vec4 slickOrigin = vec4(0., 0., 0., 1.);
      #ifdef USE_INSTANCING
        slickOrigin = instanceMatrix * slickOrigin;
      #endif
      slickCoord = vec4(uv * 2. - 1., (modelMatrix * slickOrigin).xz);
    `);
    shader.fragmentShader = `
      varying vec4 slickCoord;
      uniform vec3 slickSky;
      float slickHash(vec2 p) {
        vec3 v = fract(p.xyx * .1031);
        v += dot(v, v.yzx + 33.33);
        return fract((v.x + v.y) * v.z);
      }
      float slickNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f*f*(3.-2.*f);
        return mix(mix(slickHash(i), slickHash(i+vec2(1,0)), f.x),
                   mix(slickHash(i+vec2(0,1)), slickHash(i+1.), f.x), f.y);
      }
      float slickFbm(vec2 p) {
        mat2 warp = mat2(1.66, 1.22, -1.22, 1.66);
        float n = 0., a = .53;
        for (int i=0; i<4; ++i) {
          n += a * slickNoise(p);
          p = warp * p + 7.7;
          a *= .5;
        }
        return n;
      }
    ` + shader.fragmentShader.replace("#include <alphamap_fragment>", `
      #include <alphamap_fragment>
      vec2 uvWet = slickCoord.xy, flow = uvWet * vec2(1.8, 2.5) + slickCoord.zw;
      float film = slickFbm(flow);
      vec2 bank = uvWet + vec2(.38, -.63) * (film - .5);
      bank.y += .24 * sin(bank.x * 4. + slickCoord.z) * (.7 + film);
      float edge = .62 - length(bank * vec2(.87, 1.22)) + .95 * (film - .5);
      float feather = max(.055, fwidth(edge));
      float border = max(abs(uvWet.x), abs(uvWet.y));
      diffuseColor.a *= smoothstep(0., 1., edge / feather) * (1. - smoothstep(.82, 1., border));
      if (diffuseColor.a < .002) discard;
    `).replace("#include <roughnessmap_fragment>", `
      #include <roughnessmap_fragment>
      roughnessFactor += .32 * (1. - smoothstep(0., .24, edge));
    `).replace("#include <lights_physical_fragment>", `
      #include <lights_physical_fragment>
      #ifdef USE_IRIDESCENCE
        material.iridescenceThickness = 180. + 640. * film;
      #endif
    `).replace("#include <opaque_fragment>", `
      float grazing = pow(clamp(1. - dot(normal, geometryViewDir), 0., 1.), 5.);
      outgoingLight += slickSky * (.02 + .98 * grazing) * .26;
      #include <opaque_fragment>
    `);
  };
  return material;
}

export interface DebrisLaunch {
  readonly kind?: "shard" | "wheel";
  /** Linear velocity in world units/s and angular velocity in radians/s. */
  readonly velocity: THREE.Vector3;
  readonly spin: THREE.Vector3;
  readonly radius?: number;
  readonly lifetime?: number;
}

export interface DetachableDebrisOptions {
  readonly capacity?: number;
  readonly gravity?: number;
  readonly floorY?: number;
  readonly restitution?: number;
  readonly skids?: Parameters<typeof createDualTireSkidSystem>[1];
  /** Emit sparks or smoke from a hard contact. Copy position if retaining it. */
  readonly onImpact?: (position: THREE.Vector3, speed: number, kind: "shard" | "wheel") => void;
}

export interface DetachableDebrisSystem {
  readonly skids: ReturnType<typeof createDualTireSkidSystem>;
  spawn(position: THREE.Vector3, launch: DebrisLaunch): THREE.Object3D;
  /** Accept up to capacity distinct rigid parts per round. Restore originals on reset or disposal. */
  detach(part: THREE.Object3D, launch: DebrisLaunch): boolean;
  update(seconds: number): void;
  reset(): void;
  dispose(): void;
}

/** Bounded, floor-only rigid bodies. Caller-owned GLB geometry and materials stay caller-owned. */
export function createDetachableDebrisSystem(
  scene: THREE.Scene, options: DetachableDebrisOptions = {},
): DetachableDebrisSystem {
  const capacity = validateGeometryCount(options.capacity ?? 32, "Debris capacity", 1, 512);
  const gravity = options.gravity ?? 9.81, floor = options.floorY ?? 0, bounce = options.restitution ?? 0.48;
  if (![gravity, floor, bounce].every(Number.isFinite) || gravity < 0 || bounce < 0 || bounce > 1)
    throw new RangeError("Expected finite floor, nonnegative gravity and restitution in [0, 1]");
  const skids = createDualTireSkidSystem(scene, options.skids);
  const root = new THREE.Group();
  scene.add(root);
  const tire = new THREE.TorusGeometry(0.73, 0.27, 8, 20);
  const hub = new THREE.CylinderGeometry(0.51, 0.51, 0.38, 12).rotateX(Math.PI / 2);
  const chip = new THREE.DodecahedronGeometry(1).scale(1, 0.48, 0.72);
  const rubber = new THREE.MeshStandardMaterial({ color: 0x19191e, roughness: 0.79 });
  const alloy = new THREE.MeshStandardMaterial({ color: 0x92969d, metalness: 0.82, roughness: 0.31 });
  const bodies = Array.from({ length: capacity }, () => {
    const shard = new THREE.Mesh(chip, alloy);
    const wheel = new THREE.Mesh(tire, rubber);
    wheel.add(new THREE.Mesh(hub, alloy));
    shard.castShadow = wheel.castShadow = true;
    shard.visible = wheel.visible = false;
    root.add(shard, wheel);
    return { shard, wheel, object: shard as THREE.Object3D, velocity: new THREE.Vector3(), spin: new THREE.Vector3(),
      kind: "shard" as "shard" | "wheel", radius: 0, remaining: 0 };
  });
  const detached = new Map<THREE.Object3D, () => void>();
  let cursor = 0, disposed = false;
  function launchBody(launch: DebrisLaunch, part?: THREE.Object3D) {
    if (disposed) throw new Error("Debris system disposed");
    const radius = launch.radius ?? (launch.kind === "wheel" ? 0.36 : 0.14);
    const lifetime = launch.lifetime ?? 5;
    if (!(radius > 0 && lifetime > 0 && Number.isFinite(radius + lifetime)))
      throw new RangeError("Expected a finite positive radius and lifetime");
    const body = bodies[cursor++ % capacity]!;
    body.object.visible = false;
    body.kind = launch.kind ?? "shard";
    body.object = part ?? body[body.kind];
    body.object.visible = true;
    body.velocity.copy(launch.velocity);
    body.spin.copy(launch.spin);
    body.remaining = lifetime;
    body.radius = radius;
    return body;
  }

  const axis = new THREE.Vector3();
  function integrate(dt: number) {
    for (const body of bodies) {
      if (body.remaining <= 0) continue;
      const { object, velocity, spin, radius } = body;
      body.remaining -= dt;
      if (body.remaining <= 0) { object.visible = false; continue; }
      object.position.addScaledVector(velocity, dt);
      object.position.y -= 0.5 * gravity * dt * dt;
      velocity.y -= gravity * dt;
      const speed = spin.length();
      if (speed) object.rotateOnWorldAxis(axis.copy(spin).divideScalar(speed), speed * dt);
      spin.multiplyScalar(Math.exp(-0.32 * dt));
      if (object.position.y <= floor + radius) {
        object.position.y = floor + radius;
        const hit = -velocity.y;
        if (hit <= 0) continue;
        const resting = hit * bounce < 0.24;
        velocity.y = resting ? 0 : hit * bounce;
        const drag = resting ? Math.exp(-(body.kind === "wheel" ? 0.85 : 5) * dt) : 0.84;
        velocity.x *= drag;
        velocity.z *= drag;
        spin.multiplyScalar(resting ? drag : 0.72);
        if (hit > 1) options.onImpact?.(object.position, hit, body.kind);
      }
    }
  }

  function reset() {
    cursor = 0;
    for (const body of bodies) {
      body.remaining = 0;
      body.object.visible = false;
      body.object = body.shard;
    }
    for (const restore of detached.values()) restore();
    detached.clear();
    skids.reset();
  }
  return {
    skids,
    spawn(position, launch) {
      const { object, radius } = launchBody(launch);
      object.position.copy(position);
      object.scale.setScalar(radius);
      object.quaternion.identity();
      return object;
    },
    detach(part, launch) {
      const parent = part.parent;
      if (!parent || detached.has(part) || part === scene || part === root || detached.size >= capacity) return false;
      const position = part.position.clone(), rotation = part.quaternion.clone(), scale = part.scale.clone();
      const visible = part.visible;
      launchBody(launch, part);
      root.attach(part);
      detached.set(part, () => {
        parent.add(part);
        part.position.copy(position);
        part.quaternion.copy(rotation);
        part.scale.copy(scale);
        part.visible = visible;
      });
      return true;
    },
    update(seconds) {
      if (disposed || !Number.isFinite(seconds) || seconds <= 0) return;
      const steps = Math.ceil(Math.min(seconds, 0.25) * 120);
      for (let i = 0; i < steps; i++) integrate(Math.min(seconds, 0.25) / steps);
    },
    reset,
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      root.removeFromParent();
      skids.dispose();
      for (const resource of [tire, hub, chip, rubber, alloy]) resource.dispose();
    },
  };
}
