import * as T from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'

const GoldenHourCinemaShader = {
  name: 'GoldenHourCinemaShader',
  uniforms: {
    tDiffuse: { value: null as T.Texture | null },
    uBoost: { value: 0 },
    uReduced: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uBoost;
    uniform float uReduced;
    varying vec2 vUv;

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);

      // Subtle dynamic edge zoom-streak on strong boost only (disabled under reducedMotion)
      vec3 col;
      float boostFx = uBoost * (1.0 - uReduced);
      if (boostFx > 0.02) {
        float edgeMask = smoothstep(0.24, 0.78, dist);
        float pull = boostFx * 0.011 * edgeMask;
        vec3 c0 = texture2D(tDiffuse, vUv).rgb;
        vec3 c1 = texture2D(tDiffuse, clamp(vUv - centered * pull * 0.5, 0.001, 0.999)).rgb;
        vec3 c2 = texture2D(tDiffuse, clamp(vUv - centered * pull, 0.001, 0.999)).rgb;
        col = c0 * 0.56 + c1 * 0.28 + c2 * 0.16;
      } else {
        col = texture2D(tDiffuse, vUv).rgb;
      }

      col = clamp(col, vec3(0.0), vec3(24.0));

      // Filmic golden-hour split-tone grading in linear HDR space:
      // Warm amber-gold lift in sunlit mid-highlights + deep cool Mediterranean teal-blue shadows (zero washed-out haze!).
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float shadowMask = 1.0 - smoothstep(0.02, 0.28, luma);
      float highMask = smoothstep(0.26, 1.15, luma);
      vec3 shadowTint = vec3(0.92, 0.97, 1.08);
      vec3 highlightTint = vec3(1.05, 1.00, 0.93);
      col *= mix(vec3(1.0), shadowTint, shadowMask * 0.48);
      col *= mix(vec3(1.0), highlightTint, highMask * 0.50);

      // Gentle cinematic contrast around 0.18 middle grey + vivid saturation so fiery orange & turquoise pop!
      col = max(vec3(0.0), (col - 0.16) * 1.07 + 0.16);
      float lumaPost = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = max(vec3(0.0), mix(vec3(lumaPost), col, 1.10));

      // Gentle optical cinema lens vignette (keeps center crisp and frames the golden vista)
      float vig = 1.0 - smoothstep(0.46, 0.98, dist) * (0.16 + boostFx * 0.05);
      col *= vig;

      gl_FragColor = vec4(col, 1.0);
    }
  `,
}

export interface CitrusPostFx {
  readonly active: boolean
  update(boost: number, reduced: boolean): void
  dispose(): void
}

function canUseHdrComposer(renderer: T.WebGLRenderer): boolean {
  try {
    if (!renderer.capabilities?.isWebGL2) return false
    const gl = renderer.getContext?.()
    if (!gl || gl.isContextLost?.()) return false
    const ext = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
    return Boolean(ext)
  } catch {
    return false
  }
}

export function installCitrusPostFx(
  renderer: T.WebGLRenderer,
  scene: T.Scene,
  camera: T.PerspectiveCamera,
): CitrusPostFx {
  if (!canUseHdrComposer(renderer)) {
    return {
      active: false,
      update() {},
      dispose() {},
    }
  }

  const size = new T.Vector2()
  renderer.getSize(size)
  let lastW = Math.max(1, Math.round(size.x || window.innerWidth || 1280))
  let lastH = Math.max(1, Math.round(size.y || window.innerHeight || 720))
  let lastDpr = Math.min(renderer.getPixelRatio?.() || 1, 2)

  const maxSamples = Math.min(4, (renderer.capabilities as { maxSamples?: number })?.maxSamples ?? 4)
  const rt = new T.WebGLRenderTarget(Math.max(1, Math.floor(lastW * lastDpr)), Math.max(1, Math.floor(lastH * lastDpr)), {
    type: T.HalfFloatType,
    samples: maxSamples,
  })

  const composer = new EffectComposer(renderer, rt)
  composer.setPixelRatio(lastDpr)
  composer.setSize(lastW, lastH)

  const renderPass = new RenderPass(scene, camera)
  composer.addPass(renderPass)

  // High-threshold selective bloom: ONLY compact HDR sun core, jet flames, sparks, vintage headlights & water sun glints glow!
  const bloomPass = new UnrealBloomPass(new T.Vector2(lastW, lastH), 0.25, 0.36, 1.48)
  composer.addPass(bloomPass)

  const gradePass = new ShaderPass(GoldenHourCinemaShader)
  composer.addPass(gradePass)

  const outputPass = new OutputPass()
  composer.addPass(outputPass)

  const rawRender = renderer.render.bind(renderer)
  let inComposer = false
  let failed = false
  let disposed = false
  const curSize = new T.Vector2()

  renderer.render = function patchedRender(targetScene: T.Object3D, targetCamera: T.Camera) {
    if (disposed || failed || inComposer || targetScene !== scene || targetCamera !== camera) {
      rawRender(targetScene, targetCamera)
      return
    }
    try {
      renderer.getSize(curSize)
      const w = Math.max(1, Math.round(curSize.x))
      const h = Math.max(1, Math.round(curSize.y))
      const dpr = Math.min(renderer.getPixelRatio?.() || 1, 2)
      if (w !== lastW || h !== lastH || Math.abs(dpr - lastDpr) > 0.01) {
        lastW = w
        lastH = h
        lastDpr = dpr
        composer.setPixelRatio(dpr)
        composer.setSize(w, h)
        bloomPass.resolution.set(w, h)
      }
      inComposer = true
      composer.render()
    } catch {
      failed = true
      rawRender(targetScene, targetCamera)
    } finally {
      inComposer = false
    }
  }

  return {
    get active() {
      return !disposed && !failed
    },
    update(boost: number, reduced: boolean) {
      if (disposed || failed) return
      const b = Math.max(0, Math.min(1, boost))
      gradePass.uniforms.uBoost.value = b
      gradePass.uniforms.uReduced.value = reduced ? 1 : 0
      bloomPass.strength = 0.24 + b * 0.08
      bloomPass.radius = 0.36 + b * 0.06
      bloomPass.threshold = 1.48 - b * 0.06
    },
    dispose() {
      if (disposed) return
      disposed = true
      renderer.render = rawRender
      bloomPass.dispose()
      gradePass.dispose()
      outputPass.dispose()
      composer.dispose()
      rt.dispose()
    },
  }
}
