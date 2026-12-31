import type * as THREE from "three";

export interface HostSafePostFxOptions {
  /** Linear light. Defaults to 0.8. */
  readonly threshold?: number;
  /** Additive glow multiplier. Defaults to 0.25. */
  readonly bloomStrength?: number;
}

export interface HostSafePostFxPass {
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  /** Output size in physical pixels. */
  resize(width: number, height: number): void;
  dispose(): void;
}

const vertexShader = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const thresholdShader = `
  varying vec2 vUv;
  uniform sampler2D source;
  uniform float threshold;
  void main() {
    vec3 rgb = texture2D(source, vUv).rgb;
    float peak = max(max(rgb.r, rgb.g), rgb.b);
    gl_FragColor = vec4(rgb * max(peak - threshold, 0.0) / max(peak, 0.0001), 1.0);
  }
`;

const compositeShader = `
  varying vec2 vUv;
  uniform sampler2D source;
  uniform sampler2D highlights;
  uniform vec2 texel;
  uniform float strength;
  void main() {
    vec4 base = texture2D(source, vUv);
    vec3 glow = vec3(0.0);
    for (int i = -1; i <= 1; i++) {
      for (int j = -1; j <= 1; j++) {
        vec2 d = vec2(float(i), float(j));
        float weight = (2.0 - abs(d.x)) * (2.0 - abs(d.y));
        glow += texture2D(highlights, vUv + d * texel).rgb * weight;
      }
    }
    vec3 rgb = base.rgb + glow * (strength / 16.0);
    // Compress only the highlights and preserve hue.
    float peak = max(max(rgb.r, rgb.g), rgb.b);
    float excess = max(peak - 0.8, 0.0);
    if (peak > 0.8) rgb *= (0.8 + excess / (1.0 + 5.0 * excess)) / peak;
    gl_FragColor = vec4(rgb, base.a);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createPostFxTools(three: typeof THREE) {
  function withOutput<T>(
    renderer: THREE.WebGLRenderer,
    render: (target: THREE.WebGLRenderTarget | null, bindOutput: () => void) => T,
  ): T {
    const target = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace?.() ?? 0, mip = renderer.getActiveMipmapLevel?.() ?? 0;
    const viewport = renderer.getViewport(new three.Vector4());
    const scissor = renderer.getScissor(new three.Vector4());
    const scissorTest = renderer.getScissorTest();
    const autoClear = renderer.autoClear;

    // Logical display settings are distinct from a bound target's physical pixels.
    // Also retain overrides made after binding (e.g. a split-screen capture).
    const activeViewport = target && renderer.getCurrentViewport?.(new three.Vector4());
    const gl = target && renderer.getContext?.();
    const activeScissor = gl?.getParameter(gl.SCISSOR_BOX) as Int32Array | undefined;
    const activeTest = gl?.isEnabled(gl.SCISSOR_TEST);

    function bindOutput() {
      renderer.setViewport(viewport);
      renderer.setScissor(scissor);
      renderer.setScissorTest(scissorTest);
      renderer.setRenderTarget(target, face, mip);
      if (target && activeViewport && !activeViewport.equals(target.viewport)) {
        renderer.setViewport(viewport);
        renderer.state.viewport(activeViewport);
      }
      if (activeScissor) renderer.state.scissor(new three.Vector4().fromArray(activeScissor));
      if (activeTest !== undefined) renderer.state.setScissorTest(activeTest);
    }

    try {
      return render(target, bindOutput);
    } finally {
      renderer.autoClear = autoClear;
      bindOutput();
    }
  }

  /** The borrowed output is valid for synchronous draws, including nested passes. */
  function renderWithPreservedTarget<T>(
    renderer: THREE.WebGLRenderer,
    renderFn: (prevTarget: THREE.WebGLRenderTarget | null) => T,
  ): T {
    return withOutput(renderer, prevTarget => renderFn(prevTarget));
  }

  /** Owns two private targets and a fullscreen quad. Never owns the caller's output. */
  function createHostSafePostFxPass(
    renderer: THREE.WebGLRenderer,
    options: HostSafePostFxOptions = {},
  ): HostSafePostFxPass {
    const hdr = renderer.extensions?.has("EXT_color_buffer_float") ||
      renderer.extensions?.has("EXT_color_buffer_half_float");
    const type = hdr ? three.HalfFloatType : three.UnsignedByteType;
    const source = new three.WebGLRenderTarget(1, 1, { type });
    const highlights = new three.WebGLRenderTarget(1, 1, { type, depthBuffer: false });
    const texel = new three.Vector2(1, 1);
    const common = { vertexShader, depthWrite: false, depthTest: false, blending: three.NoBlending };
    const threshold = new three.ShaderMaterial({
      ...common, fragmentShader: thresholdShader, toneMapped: false,
      uniforms: { source: { value: source.texture }, threshold: { value: options.threshold ?? 0.8 } },
    });
    const composite = new three.ShaderMaterial({
      ...common, fragmentShader: compositeShader,
      uniforms: {
        source: { value: source.texture }, highlights: { value: highlights.texture },
        texel: { value: texel }, strength: { value: options.bloomStrength ?? 0.25 },
      },
    });
    const quad = new three.Mesh(new three.PlaneGeometry(2, 2), threshold);
    quad.frustumCulled = false;
    const screenCamera = new three.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    let disposed = false;

    function resize(width: number, height: number) {
      if (disposed) return;
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw new RangeError("Invalid post-processing size");
      const w = Math.max(1, Math.floor(width)), h = Math.max(1, Math.floor(height));
      source.setSize(w, h);
      highlights.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
      texel.set(1 / highlights.width, 1 / highlights.height);
    }
    const size = renderer.getDrawingBufferSize(new three.Vector2());
    resize(size.x, size.y);

    return {
      resize,
      render(scene, camera) {
        if (disposed) throw new Error("Post-processing pass already disposed");
        withOutput(renderer, (_, bindOutput) => {
          renderer.autoClear = true;
          renderer.setRenderTarget(source);
          renderer.render(scene, camera);
          renderer.setRenderTarget(highlights);
          quad.material = threshold;
          renderer.render(quad, screenCamera);
          bindOutput();
          // No clear: the caller may own other views in this attachment.
          renderer.autoClear = false;
          quad.material = composite;
          renderer.render(quad, screenCamera);
        });
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        source.dispose();
        highlights.dispose();
        threshold.dispose();
        composite.dispose();
        quad.geometry.dispose();
      },
    };
  }

  return { renderWithPreservedTarget, createHostSafePostFxPass };
}
