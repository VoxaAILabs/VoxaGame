import * as T from 'three'
import { createManagedLifecycleResources, disposeThreeResources } from '@pressmake/game-sdk/voxa-play'
import { fetchDetail, loadTexture } from './textures'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { SUN_DIRECTION } from './atmosphere'
import { finishes } from './sculpt'

// Hair uses the underlying skin normals. Light the fibre tips from both sides
// without adding a second specular lobe to the face or the eyes.
function coat(extra: T.MeshStandardMaterialParameters) {
  const mat = new T.MeshStandardMaterial({ roughness: 0.89, vertexColors: true, ...extra })
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.sunDirection = { value: SUN_DIRECTION }
    shader.fragmentShader =
      'uniform vec3 sunDirection;\n' +
      shader.fragmentShader
        .replace(
          '#include <normal_fragment_begin>',
          '#include <normal_fragment_begin>\n#ifdef DOUBLE_SIDED\nnormal *= faceDirection;\n#endif',
        )
        .replace(
          '#include <opaque_fragment>',
          `vec3 nFibre = normal;
       float fuzz = pow(1.-clamp(dot(nFibre,normalize(vViewPosition)),0.,1.),3.);
       float key = smoothstep(-.48,.78,dot(nFibre,mat3(viewMatrix)*sunDirection));
       float undercoat = smoothstep(-.64,.42,nFibre.y);
       outgoingLight *= .58+.42*undercoat;
       outgoingLight += fuzz * mix(vec3(.068,.047,.044),vec3(.58,.306,.154),key);
       #include <opaque_fragment>`,
        )
  }
  return mat
}

// Alternating warp and weft. A mipmapped tangent normal keeps individual
// threads from scintillating at chase distance. Both meshes use the same tile.
function weave() {
  const size = 128
  const pixels = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const u = (x * Math.PI) / 4,
        v = (y * Math.PI) / 4
      const warp = 0.5 + 0.5 * Math.sin(0.5 * u) * Math.sin(0.5 * v)
      pixels[i] = 128 + 76 * Math.cos(u) * warp
      pixels[i + 1] = 128 + 76 * Math.cos(v) * (1 - warp)
      pixels[i + 2] = 236
      pixels[i + 3] = 255
    }
  const tile = new T.DataTexture(pixels, size, size)
  tile.wrapS = tile.wrapT = T.RepeatWrapping
  tile.magFilter = T.LinearFilter
  tile.minFilter = T.LinearMipmapLinearFilter
  tile.generateMipmaps = true
  tile.repeat.set(10, 1)
  tile.anisotropy = 4
  tile.needsUpdate = true
  return tile
}

export interface DriverVisual {
  group: T.Group
  head: T.Object3D
  tail: T.Object3D
  helm: T.Object3D
  paint: T.MeshStandardMaterial
}

export interface Paddock {
  drivers: DriverVisual[]
  dispose(): void
}

const liveries = [0xff8205, 0x0b7be0, 0xdf2e52, 0x1d8e46]

// Keep the number decal flush with the same curved hood as the baked model.
function cowl() {
  const geometry = new T.CylinderGeometry(1, 1, 1, 32, 10)
  const p = geometry.getAttribute('position')
  const curve = (v: number) => Math.sign(v) * Math.abs(v) ** 0.644
  for (let i = 0; i < p.count; i++) {
    const t = p.getY(i) + 0.5
    const top = 0.549 + 0.801 * t - 0.372 * t * t
    const bottom = 0.153 + 0.056 * t
    p.setXYZ(i, (0.343 + 0.2 * t) * curve(p.getX(i)),
      bottom + (top - bottom) * (0.5 + 0.5 * curve(-p.getZ(i))), -1.549 + 1.331 * t)
  }
  geometry.computeVertexNormals()
  return geometry
}

export function fallbackPaddock(): Paddock {
  const hood = cowl()
  const sphere = new T.SphereGeometry(1, 20, 14)
  const wheel = new T.TorusGeometry(0.25, 0.038, 8, 24)
  const dark = new T.MeshStandardMaterial({ color: 0x202333, roughness: 0.42 })
  const glass = new T.MeshStandardMaterial({ color: 0x19304c, metalness: 0.32, roughness: 0.12 })
  const ivory = new T.MeshStandardMaterial({ color: 0xffedcb })
  const drivers = liveries.map((color, id) => {
    const group = new T.Group()
    const paint = new T.MeshStandardMaterial({ color, roughness: 0.24, metalness: 0.24 })
    if (id === 0) paint.color.fromArray(finishes[0][0])
    function piece(parent: T.Object3D, mat: T.Material, x: number, y: number, z: number,
      w = 1, h = 1, d = 1, geometry: T.BufferGeometry = sphere) {
      const mesh = new T.Mesh(geometry, mat)
      mesh.position.set(x, y, z)
      mesh.scale.set(w, h, d)
      mesh.castShadow = mesh.receiveShadow = true
      parent.add(mesh)
      return mesh
    }
    piece(group, paint, 0, 0, 0, 1, 1, 1, hood)
    piece(group, dark, 0, 0.35, -1.55, 0.29, 0.15, 0.035)
    piece(group, paint, 0, 0.56, 0.68, 0.64, 0.4, 0.69)
    piece(group, dark, 0, 1.11, 0.08, 0.46, 0.58, 0.38)
    const head = new T.Group()
    head.name = 'Helmet' + id
    head.position.set(0, 2.005, -0.08)
    group.add(head)
    piece(head, paint, 0, 0, 0, 0.73, 0.67, 0.67)
    piece(head, ivory, 0, -0.05, -0.16, 0.75, 0.4, 0.57)
    piece(head, glass, 0, -0.05, -0.22, 0.74, 0.345, 0.56)
    piece(head, ivory, 0, 0.24, 0, 0.085, 0.445, 0.665)
    for (const side of [-1, 1]) {
      piece(head, dark, side * 0.49, 0.48, 0, 0.156, id === 1 ? 0.46 : 0.216, 0.145).rotation.z = -side * 0.4
      piece(head, ivory, side * 0.22, -0.05, -0.75, 0.049, 0.102, 0.034)
      piece(group, paint, side * 0.6, 0.46, 0, 0.28, 0.23, 0.67)
      piece(group, paint, side * 0.32, 1.15, -0.22, 0.14, 0.155, 0.33)
      piece(group, ivory, side * 0.245, 1.15, -0.5, 0.116, 0.125, 0.122)
    }
    const helm = piece(group, dark, 0, 1.133, -0.499, 1, 1, 1, wheel)
    piece(helm, ivory, 0, 0.25, 0, 0.05, 0.042, 0.042)
    const tail = piece(group, dark, -0.29, 1.05, 0.77, 0.17, 0.17, 0.36)
    helm.name = 'Helm' + id
    tail.name = 'Tail' + id
    return { group, head, tail, helm, paint }
  })
  return { drivers, dispose: () => disposeThreeResources({ scenes: drivers.map(d => d.group) }) }
}

export function createCloth() {
  const threads = weave()
  const cloth = new T.MeshStandardMaterial({
    normalMap: threads,
    normalScale: new T.Vector2(0.56, 0.56),
    roughness: 0.96,
    envMapIntensity: 0.34,
    side: T.DoubleSide,
    color: 0xeaccbd,
    vertexColors: true,
  })
  cloth.addEventListener('dispose', () => threads.dispose())
  return cloth
}

export async function loadPaddock(signal: AbortSignal, cloth: T.Material): Promise<Paddock> {
  const bundle = createManagedLifecycleResources()
  const controller = new AbortController()
  const cancel = () => {
    controller.abort()
    bundle.disposeAll()
  }
  signal.addEventListener('abort', cancel, { once: true })
  const child = controller.signal
  async function readModel() {
    const data = await (await fetchDetail('paddock.glb', child)).arrayBuffer()
    child.throwIfAborted()
    const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js')
    child.throwIfAborted()
    const model = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(data, '')
    // Clones borrow this geometry. Only the source scene owns and frees it.
    bundle.addCleanup(() => disposeThreeResources({ scene: model.scene }))
    return model.scene
  }
  async function readMap(file: string) {
    const texture = await loadTexture(file, child)
    // Registration after cancellation immediately releases a late decode.
    texture.anisotropy = 4
    bundle.addCleanup(() => texture.dispose())
    return texture
  }
  try {
    signal.throwIfAborted()
    const [scene, map, normalMap, packed] = await Promise.all([
      readModel(), readMap('roan.webp'), readMap('nap.webp'), readMap('occlusion.webp'),
    ])
    child.throwIfAborted()
    map.colorSpace = T.SRGBColorSpace
    const drivers = buildDrivers(scene, cloth, map, normalMap, packed, bundle)
    return { drivers, dispose: bundle.disposeAll }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function buildDrivers(scene: T.Group, cloth: T.Material, map: T.Texture, normalMap: T.Texture, packed: T.Texture,
  bundle: ReturnType<typeof createManagedLifecycleResources>) {
  const standard = (roughness: number, metalness = 0) =>
    new T.MeshStandardMaterial({ vertexColors: true, roughness, metalness, side: T.DoubleSide })
  const materials: Record<string, T.Material> = {
    Face: coat({
      map,
      normalMap,
      normalScale: new T.Vector2(0.66, 0.66),
      aoMap: packed,
      aoMapIntensity: 0.8,
      roughnessMap: packed,
    }),
    Velvet: coat({ side: T.DoubleSide }),
    Hair: coat({ side: T.DoubleSide, roughness: 1 }),
    Nickel: standard(0.236, 0.68),
    Hide: standard(0.5),
    Spark: new T.MeshBasicMaterial({ vertexColors: true }),
    Lacquer: standard(0.175, 0.09),
    Silk: cloth,
    Glass: new T.MeshPhysicalMaterial({
      vertexColors: true,
      color: 0x5397bd,
      roughness: 0.094,
      metalness: 0.32,
      clearcoat: 1,
      transparent: true,
      opacity: 0.17,
      depthWrite: false,
      side: T.DoubleSide,
      forceSinglePass: true,
    }),
  }
  materials.Glass.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `vec3 direction = reflect(-normalize(vViewPosition),normal);
       float sky = smoothstep(.06,.57,direction.y);
       float sunset = pow(max(0.,dot(direction,normalize(vec3(-.68,.43,.67)))),46.);
       outgoingLight += vec3(1.88,1.04,.38)*sunset;
       diffuseColor.a += .32*sunset;
       outgoingLight += vec3(.146,.288,.518)*sky;
       diffuseColor.a += sky*.158;
       #include <opaque_fragment>`,
    )
  }
  for (const mat of Object.values(materials)) {
    if (mat !== cloth) bundle.addCleanup(() => mat.dispose())
  }
  const meshes = new Map<string, T.Mesh>()
  scene.traverse((item) => {
    if (!(item instanceof T.Mesh)) return
    meshes.set(item.name, item)
  })
  return liveries.map((color, id) => {
    const group = new T.Group()
    function add(name: string, parent: T.Object3D = group) {
      const source = meshes.get(name)
      if (!source) throw new Error('Missing paddock mesh ' + name)
      const piece = new T.Mesh(source.geometry, source.material).copy(source, false)
      if (Array.isArray(piece.material)) throw new Error('Unexpected material array')
      const finish = piece.material.name
      if (finish !== 'Paint') {
        if (!Object.hasOwn(materials, finish)) throw new Error('Unknown paddock finish ' + finish)
        piece.material = materials[finish]
      }
      piece.castShadow = finish !== 'Glass' && finish !== 'Hair'
      piece.receiveShadow = true
      if (parent !== group) piece.position.sub(parent.position)
      parent.add(piece)
      return piece
    }
    const head = add('Pelt' + id)
    for (const key of ['Whiskers', 'Detail', 'Ears', 'Glints', 'Iris']) add(key + id, head)
    if (id === 0) {
      head.scale.set(1.045, 1.037, 1.03)
      add('Beading', head)
      add('Visors', head)
    }
    const tail = add('Tail' + id)
    add('Brush' + id, tail)
    const helm = add('Helm' + id)
    add('Hub' + id, helm)
    for (const key of ['Coat', 'Guard', 'Silk', 'Mittens']) add(key + id)
    const enamel = add('Enamel')
    add('Fasteners')
    add('Intake')
    const paint = new T.MeshPhysicalMaterial({
      color,
      vertexColors: true,
      metalness: 0.258,
      roughness: 0.244,
      clearcoat: 1,
      clearcoatRoughness: 0.144,
    })
    // Reflect a low warm strip along the rolled shoulder and a cooler
    // sky band on top. Keep flakes fixed to the pressed metal in motion.
    paint.onBeforeCompile = (shader) => {
      shader.vertexShader =
        'varying vec3 vPanel;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvPanel = position;')
      shader.fragmentShader =
        'varying vec3 vPanel;\n' +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          `vec3 ray = reflect(-normalize(vViewPosition), normal);
         vec3 seed = fract(vPanel*vec3(66.27,87.51,48.196));
         float flake = fract(dot(seed,seed.zxy+13.21))-.5;
         float grain = 1. - smoothstep(.003,.015,length(fwidth(vPanel)));
         float rim = pow(1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.),2.);
         float strip = ray.x-.48*ray.y+.346;
         float gloss = exp(-strip*strip*46.);
         float lip = exp(-68.*pow(abs(ray.y-.39),2.));
         float base = .39+.52*smoothstep(.17,.84,vPanel.y);
         float orange = smoothstep(.85,.99,diffuse.r)*smoothstep(.11,.2,diffuse.g);
         float grit = grain*(1.-smoothstep(.15,.64,vPanel.y))*smoothstep(.12,.54,flake);
         vec3 copper = mix(vec3(1.),vec3(1.01,.616,.401),orange);
         outgoingLight *= copper * (base+.205*gloss) * (1.+grain*flake*.263);
         outgoingLight += vec3(1.,.54,.125)*gloss*(.203+.29*rim);
         outgoingLight += vec3(.18,.163,.139)*lip*rim + vec3(.105,.063,.051)*grit;
         #include <opaque_fragment>`,
        )
    }
    if (!id) paint.color.fromArray(finishes[0][0])
    bundle.addCleanup(() => paint.dispose())
    enamel.material = paint
    return { group, head, tail, helm, paint }
  })
}
