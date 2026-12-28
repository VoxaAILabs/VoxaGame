import * as T from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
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

export type Paddock = Awaited<ReturnType<typeof loadPaddock>>

export async function loadPaddock() {
  const loader = new T.TextureLoader()
  const [model, map, normalMap, packed] = await Promise.all([
    new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync('./assets/paddock.glb'),
    loader.loadAsync('./assets/roan.webp'),
    loader.loadAsync('./assets/nap.webp'),
    loader.loadAsync('./assets/occlusion.webp'),
  ])
  for (const t of [map, normalMap, packed]) {
    t.flipY = false
    t.anisotropy = 4
  }
  map.colorSpace = T.SRGBColorSpace
  const standard = (roughness: number, metalness = 0) =>
    new T.MeshStandardMaterial({ vertexColors: true, roughness, metalness, side: T.DoubleSide })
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
  const meshes = new Map<string, T.Mesh>()
  model.scene.traverse((item) => {
    if (!(item instanceof T.Mesh)) return
    const finish = item.material.name
    if (finish !== 'Paint' && !materials[finish]) throw new Error('Unknown paddock finish ' + finish)
    item.material.dispose()
    if (finish !== 'Paint') item.material = materials[finish]
    item.castShadow = finish !== 'Glass' && finish !== 'Hair'
    item.receiveShadow = true
    meshes.set(item.name, item)
  })
  return {
    cloth,
    attach(rig: T.Group, id: number) {
      function add(name: string, parent: T.Object3D = rig) {
        const source = meshes.get(name)
        if (!source) throw new Error('Missing paddock mesh ' + name)
        const piece = source.clone()
        if (parent !== rig) piece.position.sub(parent.position)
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
        color: [0xff8205, 0x0b7be0, 0xdf2e52, 0x1d8e46][id],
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
      materials['paint' + id] = enamel.material = paint
      return { head, tail, helm, paint }
    },
    dispose() {
      for (const m of meshes.values()) m.geometry.dispose()
      for (const mat of Object.values(materials)) mat.dispose()
      for (const t of [map, normalMap, packed, threads]) t.dispose()
    },
  }
}
