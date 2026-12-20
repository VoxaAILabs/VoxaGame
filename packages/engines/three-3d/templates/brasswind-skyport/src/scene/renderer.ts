import * as THREE from "three";
import { createPaintAtlas, createPaperWash } from "./atlas.ts";
import type { WorldBuilder } from "./builder.ts";
import { SkyportFxOverlay } from "./fx.ts";
import {
  createDepthMaterial,
  createFxaaMaterial,
  createPostMaterial,
  createSurfaceMaterial,
  type PostUniforms,
  type SurfaceUniforms,
} from "./shaders.ts";

export class SkyportRenderer {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;
  public readonly sunDir = new THREE.Vector3(-0.62, 0.78, -0.44).normalize();

  public readonly surfaceUniforms: SurfaceUniforms;
  public readonly postUniforms: PostUniforms;
  public readonly surfaceMaterial: THREE.ShaderMaterial;
  public readonly depthMaterial: THREE.ShaderMaterial;
  public readonly fx: SkyportFxOverlay;

  private readonly sunCamera: THREE.OrthographicCamera;
  private readonly shadowMatrix = new THREE.Matrix4();
  private readonly shadowTarget: THREE.WebGLRenderTarget;
  private readonly movingShadow: THREE.WebGLRenderTarget;
  private readonly screenTarget: THREE.WebGLRenderTarget;
  private readonly postTarget: THREE.WebGLRenderTarget;
  private readonly postScene = new THREE.Scene();
  private readonly fxaaScene = new THREE.Scene();
  private readonly flatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private density = 1;
  private bakedSunMood = -1;
  private staticShadowsReady = false;
  private lastMovingShadowTime = -1;
  public lastSceneTriangles = 0;
  public lastSceneDrawCalls = 0;
  private readonly tmpSunProj = new THREE.Vector3();
  private readonly tmpCamForward = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, builder: WorldBuilder) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    this.renderer.autoClear = false;
    this.camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.25, 920);
    this.camera.layers.enable(0);
    this.camera.layers.enable(1);

    const atlas = createPaintAtlas();
    const wash = createPaperWash();

    const maxTex = this.renderer.capabilities.maxTextureSize;
    const staticSize = Math.min(4096, maxTex);
    this.shadowTarget = new THREE.WebGLRenderTarget(staticSize, staticSize, {
      depthTexture: new THREE.DepthTexture(staticSize, staticSize, THREE.UnsignedIntType),
    });
    this.movingShadow = new THREE.WebGLRenderTarget(2048, 2048, {
      depthTexture: new THREE.DepthTexture(2048, 2048, THREE.UnsignedIntType),
    });

    this.sunCamera = new THREE.OrthographicCamera(-165, 165, 165, -165, 5, 520);

    this.surfaceUniforms = {
      atlas: { value: atlas },
      wash: { value: wash },
      poses: { value: builder.poseMap },
      sunDepth: { value: this.shadowTarget.depthTexture },
      movingDepth: { value: this.movingShadow.depthTexture },
      sunDir: { value: this.sunDir },
      sunVP: { value: this.shadowMatrix },
      timer: { value: 0 },
      sunMood: { value: 0.14 },
      skiffGlowPos: { value: new THREE.Vector3(0, 10, 0) },
      skiffGlowPower: { value: 0.35 },
      beaconPos: { value: new THREE.Vector3(0, 6, -14) },
    };

    this.depthMaterial = createDepthMaterial(this.surfaceUniforms);
    this.surfaceMaterial = createSurfaceMaterial(this.surfaceUniforms);

    this.screenTarget = new THREE.WebGLRenderTarget(1, 1, {
      count: 2,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    this.screenTarget.textures[0]!.generateMipmaps = true;
    this.screenTarget.textures[0]!.minFilter = THREE.LinearMipmapLinearFilter;
    this.screenTarget.textures[1]!.minFilter = THREE.NearestFilter;
    this.screenTarget.textures[1]!.magFilter = THREE.NearestFilter;

    this.postTarget = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });

    this.postUniforms = {
      image: { value: this.screenTarget.textures[0]! },
      faces: { value: this.screenTarget.textures[1]! },
      depths: { value: this.screenTarget.depthTexture! },
      sunDir: { value: this.sunDir },
      sunScreenPos: { value: new THREE.Vector2(0.5, 0.7) },
      sunInFront: { value: 0 },
      cameraTransform: { value: this.camera.matrixWorld },
      projectionInv: { value: this.camera.projectionMatrixInverse },
      planes: { value: new THREE.Vector2(this.camera.near, this.camera.far) },
      size: { value: new THREE.Vector2(1, 1) },
      inkWeight: { value: 1.0 },
      sunMood: { value: 0.14 },
      boostPulse: { value: 0 },
      timer: { value: 0 },
    };

    const quad = new THREE.PlaneGeometry(2, 2);
    this.postScene.add(new THREE.Mesh(quad, createPostMaterial(this.postUniforms)));
    this.fxaaScene.add(new THREE.Mesh(quad, createFxaaMaterial(this.postTarget.texture, this.postUniforms.size)));

    // Outline-free depth-faded FX overlay composited AFTER postScene (before FXAA)!
    this.fx = new SkyportFxOverlay(
      this.screenTarget.depthTexture!,
      this.postUniforms.size,
      this.postUniforms.planes,
      this.surfaceUniforms.timer,
      this.surfaceUniforms.sunMood,
    );

    this.updateSunDirection(0.14);
  }

  public updateSunDirection(sunMood: number): void {
    const m = Math.max(0, Math.min(1, sunMood));
    this.surfaceUniforms.sunMood.value = m;
    this.postUniforms.sunMood.value = m;
    const elev = THREE.MathUtils.lerp(0.76, 0.24, m);
    const azim = THREE.MathUtils.lerp(-2.22, -2.55, m);
    this.sunDir.set(Math.cos(azim) * Math.cos(elev), Math.sin(elev), Math.sin(azim) * Math.cos(elev)).normalize();
    this.sunCamera.position.copy(this.sunDir).multiplyScalar(255).add(new THREE.Vector3(0, 18, 0));
    this.sunCamera.lookAt(0, 18, 0);
    this.sunCamera.updateMatrixWorld();
    this.shadowMatrix.multiplyMatrices(this.sunCamera.projectionMatrix, this.sunCamera.matrixWorldInverse);
    this.fx.orientShaftsToSun(this.sunDir);
  }

  public bakeStaticShadows(): void {
    this.sunCamera.layers.set(0);
    this.scene.overrideMaterial = this.depthMaterial;
    this.renderer.setRenderTarget(this.shadowTarget);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.scene, this.sunCamera);
    this.scene.overrideMaterial = null;
    this.renderer.setRenderTarget(null);
    this.sunCamera.layers.set(1);
    this.bakedSunMood = this.surfaceUniforms.sunMood.value;
    this.staticShadowsReady = true;
  }

  public resize(width: number, height: number, dpr = window.devicePixelRatio || 1): void {
    const wCss = Math.max(320, width);
    const hCss = Math.max(240, height);
    const pixelCap = Math.sqrt(2650000 / (wCss * hCss));
    const scale = Math.min(dpr, pixelCap) * this.density;
    this.camera.aspect = wCss / hCss;
    this.camera.updateProjectionMatrix();
    const w = Math.max(2, Math.round(wCss * scale));
    const h = Math.max(2, Math.round(hCss * scale));
    this.renderer.setSize(w, h, false);
    this.screenTarget.setSize(w, h);
    this.postTarget.setSize(w, h);
    this.postUniforms.size.value.set(w, h);
  }

  public setDensity(next: number, width: number, height: number): void {
    const clamped = Math.max(0.7, Math.min(1, next));
    if (Math.abs(clamped - this.density) > 0.01) {
      this.density = clamped;
      this.resize(width, height);
    }
  }

  public getDensity(): number {
    return this.density;
  }

  public setTuningVisuals(inkWeight: number, sunMood: number): void {
    this.postUniforms.inkWeight.value = inkWeight;
    const prevMood = this.surfaceUniforms.sunMood.value;
    if (Math.abs(sunMood - prevMood) > 0.001) {
      this.updateSunDirection(sunMood);
    }
  }

  public renderFrame(
    worldTime: number,
    skiffPos: THREE.Vector3,
    skiffGlowPower: number,
    beaconPos: THREE.Vector3,
    boostPulse: number,
  ): void {
    this.surfaceUniforms.timer.value = worldTime;
    this.postUniforms.timer.value = worldTime;
    this.surfaceUniforms.skiffGlowPos.value.copy(skiffPos);
    this.surfaceUniforms.skiffGlowPower.value = skiffGlowPower;
    this.surfaceUniforms.beaconPos.value.copy(beaconPos);
    this.postUniforms.boostPulse.value = boostPulse;

    if (!this.staticShadowsReady || Math.abs(this.bakedSunMood - this.surfaceUniforms.sunMood.value) > 0.04) {
      this.bakeStaticShadows();
    }

    // Dynamic shadow pass for moving skiff, tram, airships, cranes, gears
    if (worldTime !== this.lastMovingShadowTime) {
      this.sunCamera.layers.set(1);
      this.scene.overrideMaterial = this.depthMaterial;
      this.renderer.setRenderTarget(this.movingShadow);
      this.renderer.clear(true, true, false);
      this.renderer.render(this.scene, this.sunCamera);
      this.scene.overrideMaterial = null;
      this.lastMovingShadowTime = worldTime;
    }

    // Update projected sun coordinates for screen-space radial god-rays
    this.camera.updateMatrixWorld();
    this.tmpCamForward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const sunAlign = this.tmpCamForward.dot(this.sunDir);
    if (sunAlign > 0.02) {
      this.tmpSunProj.copy(this.camera.position).addScaledVector(this.sunDir, 360).project(this.camera);
      this.postUniforms.sunScreenPos.value.set(this.tmpSunProj.x * 0.5 + 0.5, this.tmpSunProj.y * 0.5 + 0.5);
      this.postUniforms.sunInFront.value = THREE.MathUtils.smoothstep(sunAlign, 0.02, 0.42);
    } else {
      this.postUniforms.sunInFront.value = 0;
    }
    this.postUniforms.planes.value.set(this.camera.near, this.camera.far);

    // Pass 1: Main MRT Architectural & Skiff Pass (color + emissive alpha, world normal + contour weight, depth)
    this.renderer.setRenderTarget(this.screenTarget);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.scene, this.camera);
    this.lastSceneTriangles = this.renderer.info.render.triangles;
    this.lastSceneDrawCalls = this.renderer.info.render.calls;

    // Pass 2: Post Ligne-Claire Ink Outlines + Sky + SSAO + Optical Bloom + Radial God-Rays -> postTarget
    this.renderer.setRenderTarget(this.postTarget);
    this.renderer.render(this.postScene, this.flatCam);

    // Pass 3: Outline-Free Soft-Depth-Faded Transparent FX (Fireworks, Waterfalls, Watercolor Steam,
    //         Slipstream Contrails, Volumetric Sun-Shafts, Mist Veils)
    //         Composited directly onto postTarget AFTER ink outlines — ZERO polygon black edges!
    this.renderer.render(this.fx.scene, this.camera);

    // Pass 4: Directional Luma FXAA to screen
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.fxaaScene, this.flatCam);
  }

  public dispose(): void {
    this.shadowTarget.dispose();
    this.movingShadow.dispose();
    this.screenTarget.dispose();
    this.postTarget.dispose();
    this.renderer.dispose();
  }
}
