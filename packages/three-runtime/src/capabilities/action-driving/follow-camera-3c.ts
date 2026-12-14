import * as THREE from "three";
import { markOpaqueRuntimeModule } from "../../runtime-session.js";
import { computeVisibleObjectBounds } from "../../visible-object-bounds.js";
import { createSceneLensResolver, createOcclusionSolver, createSubjectFramer, createFollowCamera3C, type CameraTargetState, type FollowCamera3C } from "../../camera-3c.js";
import type { ContactBus } from "../../contact-bus.js";
import {
  computeCraftCameraSafeFrame,
  frameCraftCameraAtAnchor,
  type CraftCameraStagerHandle,
} from "../../craft/camera-staging.js";
import { RUNTIME_ART_RECIPE_BINDINGS } from "../../look-spec-adapter.js";
import type { TerrainSampler } from "../../physics.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeInitContext,
  RuntimeMigrationResult,
  RuntimeStepContext,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";
import type { DrivingPhysicsState } from "./driving-physics.js";

export const FOLLOW_CAMERA_3C_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "chaseDistance",
    label: "追尾镜头距离",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 3.0,
    max: 14.0,
    step: 0.2,
    defaultValue: 5.8,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "cameraDistance"],
  },
  {
    key: "chaseHeight",
    label: "追尾镜头高度",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 1.0,
    max: 7.0,
    step: 0.1,
    defaultValue: 2.4,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头高度"],
  },
  {
    key: "baseFov",
    label: "基础视野角",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 38,
    max: 85,
    step: 1,
    defaultValue: 60,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["fov"],
  },
  {
    key: "boostFovKick",
    label: "加速视野扩张",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 0,
    max: 18,
    step: 0.5,
    defaultValue: 8,
    applyPolicy: "live",
    dependencyDomains: ["camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "driftLateralOffset",
    label: "漂移横向摆幅",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 0,
    max: 3.0,
    step: 0.05,
    defaultValue: 1.15,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "cameraDamping",
    label: "镜头阻尼系数",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "1/s",
    min: 2.0,
    max: 18.0,
    step: 0.5,
    defaultValue: 9.0,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "reducedMotion",
    label: "减弱动态晃动",
    ownerComponent: "follow-camera-3c",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["camera", "ui"],
    impactScope: "declared_param",
  },
];

export interface FollowCamera3CCapabilityState {
  readonly targetX?: number;
  readonly targetY?: number;
  readonly targetZ?: number;
  readonly followHeading?: number;
  readonly speed?: number;
  readonly acceleration?: number;
  readonly posX: number;
  readonly posY: number;
  readonly posZ: number;
  readonly lookX: number;
  readonly lookY: number;
  readonly lookZ: number;
  readonly currentFov: number;
  readonly lateralOffset: number;
  readonly trauma: number;
  readonly occlusionPullback: number;
  readonly lagMeters: number;
  readonly peakFov: number;
  readonly tick: number;
}

export interface FollowCamera3CCapabilityOptions {
  readonly moduleId?: string;
  readonly drivingModuleId?: string;
  readonly targetProvider?: (ctx?: RuntimeInitContext | RuntimeStepContext) => CameraTargetState;
  readonly occlusionDistanceProvider?: (from: readonly [number, number, number], to: readonly [number, number, number]) => number | null;
  readonly camera?: THREE.PerspectiveCamera;
  readonly terrain?: TerrainSampler;
  readonly contactBus?: ContactBus;
  readonly occluders?: readonly THREE.Object3D[];
  /** Optional staged camera for all shots. The owner advances it and sets its subject anchor. */
  readonly cameraStager?: CraftCameraStagerHandle;
  /** The rendered subject, or its current world bounds after animation. */
  readonly subject?: THREE.Object3D;
  readonly subjectBounds?: () => THREE.Box3;
  /** Narrow viewports default to a larger lower inset for touch controls. */
  readonly portraitSafeFrame?: boolean;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-Math.max(0.01, lambda) * dt));
}

/**
 * Composable 3C Follow Camera capability wrapping `createFollowCamera3C` for Three.js presentation
 * while maintaining a pure deterministic chase solver in simulation for headless A/B feel telemetry.
 */
export function createFollowCamera3CCapability(
  options: FollowCamera3CCapabilityOptions,
): {
  readonly module: RuntimeBehaviorModule<FollowCamera3CCapabilityState>;
  readonly getRigHandle: () => FollowCamera3C | null;
} {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.action-driving.follow-camera";
  const drivingModuleId = options.drivingModuleId?.trim() || "cap.action-driving.physics";
  const resolveTarget = (ctx?: RuntimeInitContext | RuntimeStepContext): CameraTargetState => {
    if (options.targetProvider) return options.targetProvider(ctx);
    const ds = ctx?.getModuleState<DrivingPhysicsState>(drivingModuleId)?.controllerSnapshot.state;
    if (ds) {
      return {
        x: ds.x,
        y: ds.y,
        z: ds.z,
        heading: ds.heading,
        speed: ds.speed,
        carveAngle: ds.carveAngle,
        boosting: ds.boosting,
        slip: ds.visualSlipAngle,
        boost: ds.boost,
      };
    }
    return { x: 0, y: 0, z: 0, heading: 0, speed: 0, carveAngle: 0, boosting: false };
  };
  const frame = options.camera && createSubjectFramer(options.camera);
  const sceneLens = options.camera && !options.occluders && !options.occlusionDistanceProvider && createSceneLensResolver(options.camera);
  const bounds = new THREE.Box3();
  const occlusion = createOcclusionSolver({ occluders: options.occluders ?? [], margin: 0.3, probeRadius: 0.12, recoverRate: 9 });
  let rig: FollowCamera3C | null = null;
  if (options.camera && options.terrain && options.contactBus) {
    rig = createFollowCamera3C(options.camera, options.terrain, options.contactBus, {
      framing: "low-three-quarter-drift",
      ...(options.occluders ? { occluders: options.occluders } : {}),
    });
  }

  const computeDesired = (
    target: CameraTargetState,
    distance: number,
    height: number,
    lateralScale: number,
    reducedMotion: boolean,
  ) => {
    const fwdX = -Math.sin(target.heading);
    const fwdZ = -Math.cos(target.heading);
    const rightX = -fwdZ;
    const rightZ = fwdX;
    const slipSignal = target.slip ?? target.carveAngle;
    const lateral = reducedMotion ? 0 : Math.max(-1, Math.min(1, slipSignal)) * lateralScale;
    return {
      x: target.x - fwdX * distance + rightX * lateral,
      y: target.y + height,
      z: target.z - fwdZ * distance + rightZ * lateral,
      lookX: target.x + fwdX * 4.5,
      lookY: target.y + 1.1,
      lookZ: target.z + fwdZ * 4.5,
      lateral,
    };
  };

  const module: RuntimeBehaviorModule<FollowCamera3CCapabilityState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: options.targetProvider || options.occlusionDistanceProvider ? "opaque_unknown" : "controlled",
      declaredCapabilities: ["camera.follow_3c", "camera.occlusion_avoidance", "camera.fov_surge"],
      declaredEditableProps: [],
      declaredParameters: FOLLOW_CAMERA_3C_PARAMETERS,
    },

    init(ctx) {
      const target = resolveTarget(ctx);
      const recipeShot = ctx.getArtRecipe()?.cameraComposition.coreAction;
      const dist =
        typeof ctx.getParam("chaseDistance") === "number"
          ? (ctx.getParam("chaseDistance") as number)
          : (recipeShot?.distance ?? 5.8);
      const height =
        typeof ctx.getParam("chaseHeight") === "number"
          ? (ctx.getParam("chaseHeight") as number)
          : (recipeShot?.height ?? 2.4);
      const baseFov =
        typeof ctx.getParam("baseFov") === "number"
          ? (ctx.getParam("baseFov") as number)
          : (recipeShot?.fov ?? 60);
      const desired = computeDesired(target, dist, height, 0, ctx.getParam("reducedMotion") === true);
      return {
        targetX: target.x, targetY: target.y, targetZ: target.z,
        followHeading: target.heading, speed: target.speed, acceleration: 0,
        posX: desired.x,
        posY: desired.y,
        posZ: desired.z,
        lookX: desired.lookX,
        lookY: desired.lookY,
        lookZ: desired.lookZ,
        currentFov: baseFov,
        lateralOffset: 0,
        trauma: 0,
        occlusionPullback: 0,
        lagMeters: 0,
        peakFov: baseFov,
        tick: 0,
      };
    },

    step(state, _actions, fixedDt, ctx): RuntimeBehaviorStepOutput<FollowCamera3CCapabilityState> {
      const target = resolveTarget(ctx);
      const dist = (ctx.getParam("chaseDistance") as number | undefined) ?? 5.8;
      const height = (ctx.getParam("chaseHeight") as number | undefined) ?? 2.4;
      const baseFov = (ctx.getParam("baseFov") as number | undefined) ?? 60;
      const boostFovKick = (ctx.getParam("boostFovKick") as number | undefined) ?? 8;
      const driftLateralOffset = (ctx.getParam("driftLateralOffset") as number | undefined) ?? 1.15;
      const damping = (ctx.getParam("cameraDamping") as number | undefined) ?? 9.0;
      const reducedMotion = ctx.getParam("reducedMotion") === true;

      // Move the arm's origin by the full measured displacement (also handles reverse,
      // teleport and varying simulation rates). Only local boom motion is damped.
      const dx = target.x - (state.targetX ?? target.x);
      const dy = target.y - (state.targetY ?? target.y);
      const dz = target.z - (state.targetZ ?? target.z);
      const turn = target.heading - (state.followHeading ?? target.heading);
      const followHeading = target.heading - THREE.MathUtils.clamp(
        Math.atan2(Math.sin(turn), Math.cos(turn)) * Math.exp(-damping * fixedDt), -0.5, 0.5);
      const acceleration = damp(state.acceleration ?? 0, THREE.MathUtils.clamp(
        (target.speed - (state.speed ?? target.speed)) / Math.max(fixedDt, 0.001), -20, 20), 5, fixedDt);
      const localSlip = damp(state.lateralOffset, reducedMotion ? 0 :
        THREE.MathUtils.clamp(target.slip ?? target.carveAngle, -1, 1) * driftLateralOffset, damping, fixedDt);
      const desired = computeDesired({ ...target, heading: followHeading,
        slip: localSlip / Math.max(0.001, driftLateralOffset) },
        dist + (reducedMotion ? 0 : Math.max(0, acceleration) * 0.025), height, driftLateralOffset, reducedMotion);

      let effX = desired.x;
      let effY = desired.y;
      let effZ = desired.z;
      let occlusionPullback = 0;
      if (options.occlusionDistanceProvider) {
        const hitDist = options.occlusionDistanceProvider(
          [target.x, target.y + 1.2, target.z],
          [desired.x, desired.y, desired.z],
        );
        if (hitDist !== null && hitDist < dist) {
          const ratio = Math.max(0.25, (hitDist - 0.3) / Math.max(0.5, dist));
          effX = target.x + (desired.x - target.x) * ratio;
          effY = target.y + 1.2 + (desired.y - (target.y + 1.2)) * ratio;
          effZ = target.z + (desired.z - target.z) * ratio;
          occlusionPullback = Number((dist - hitDist).toFixed(3));
        }
      }

      // Rotate the previous boom and aim with the smoothed frame. Damping their
      // world coordinates would cut the corner through the subject on hard turns.
      const yaw = followHeading - (state.followHeading ?? followHeading);
      const c = Math.cos(yaw), s = Math.sin(yaw);
      const rotateX = (x: number, z: number) => target.x + c * (x + dx - target.x) + s * (z + dz - target.z);
      const rotateZ = (x: number, z: number) => target.z - s * (x + dx - target.x) + c * (z + dz - target.z);
      const posX = occlusionPullback > 0 ? effX : damp(rotateX(state.posX, state.posZ), effX, damping, fixedDt);
      const posY = occlusionPullback > 0 ? effY : damp(state.posY + dy, effY, damping, fixedDt);
      const posZ = occlusionPullback > 0 ? effZ : damp(rotateZ(state.posX, state.posZ), effZ, damping, fixedDt);
      const lookX = damp(rotateX(state.lookX, state.lookZ), desired.lookX, damping * 1.25, fixedDt);
      const lookY = damp(state.lookY + dy, desired.lookY, damping * 1.25, fixedDt);
      const lookZ = damp(rotateZ(state.lookX, state.lookZ), desired.lookZ, damping * 1.25, fixedDt);

      const boostFactor = target.boosting ? Math.max(0.7, target.boost ?? 1) : (target.boost ?? 0);
      const desiredFov = baseFov + (reducedMotion ? 0 : boostFovKick * boostFactor);
      const currentFov = damp(state.currentFov, desiredFov, damping * 0.85, fixedDt);
      const lateralOffset = localSlip;
      const trauma = Math.max(0, state.trauma * Math.exp(-2.4 * fixedDt));
      const lagMeters = Math.hypot(posX - effX, posY - effY, posZ - effZ);

      return {
        state: {
          targetX: target.x, targetY: target.y, targetZ: target.z,
          followHeading, speed: target.speed, acceleration,
          posX,
          posY,
          posZ,
          lookX,
          lookY,
          lookZ,
          currentFov,
          lateralOffset,
          trauma,
          occlusionPullback,
          lagMeters,
          peakFov: Math.max(state.peakFov, currentFov),
          tick: ctx.tick,
        },
        events:
          occlusionPullback > 0.1
            ? [
                {
                  kind: "camera_occlusion_pullback",
                  tick: ctx.tick,
                  sourceModuleId: moduleId,
                  channel: "gameplay",
                  intensity: occlusionPullback,
                },
              ]
            : [],
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    restore(snap): FollowCamera3CCapabilityState {
      return { ...(snap.data as FollowCamera3CCapabilityState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<FollowCamera3CCapabilityState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported follow-camera schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, _viewContext) {
      // The simulation solver is authoritative in both rig and plain-camera modes.
      // Updating the legacy rig here would run a second, frame-rate-dependent solver.
      if (options.camera) {
        if (options.cameraStager) {
          options.cameraStager.applyToCamera(options.camera);
          return;
        }
        const anchor = [readonlyState.lookX, readonlyState.lookY, readonlyState.lookZ] as const;
        let position = [readonlyState.posX, readonlyState.posY, readonlyState.posZ] as readonly [number, number, number];
        let lookAt = anchor as readonly [number, number, number];
        let fov = readonlyState.currentFov;

        if (options.portraitSafeFrame !== false && !options.subject && !options.subjectBounds && options.camera.aspect > 0 && options.camera.aspect < 1) {
          const shot = RUNTIME_ART_RECIPE_BINDINGS["kinetic-arcade-coastal"].cameraComposition.coreAction;
          const backward = new THREE.Vector3().fromArray(position).sub(new THREE.Vector3().fromArray(anchor));
          const safe = computeCraftCameraSafeFrame(
            { ...shot, distance: Math.max(0.5, backward.length()), fov },
            { width: options.camera.aspect * 1000, height: 1000 },
          );
          ({ position, lookAt } = frameCraftCameraAtAnchor(anchor, backward, safe));
          fov = safe.effectiveFov;
        }

        options.camera.position.set(...position);
        options.camera.fov = fov;
        options.camera.updateProjectionMatrix();
        options.camera.lookAt(...lookAt);
        const box = options.subjectBounds?.() ?? (options.subject
          ? computeVisibleObjectBounds(options.subject, bounds) : null);
        if (box && frame) {
          frame(box, { resolveLens(center, lens) {
            if (sceneLens && options.subject) sceneLens(options.subject, center, lens);
            else occlusion.resolve(center, lens, 0, lens);
            if (!options.occlusionDistanceProvider) return;
            const hit = options.occlusionDistanceProvider(center.toArray(), lens.toArray());
            const distance = center.distanceTo(lens);
            if (hit !== null && Number.isFinite(hit) && hit > 0 && hit < distance) {
              lens.lerp(center, 1 - Math.max(0.01, hit - 0.3) / distance);
            }
          } });
        } else if (options.occluders?.length) {
          const pivot = new THREE.Vector3(readonlyState.targetX, (readonlyState.targetY ?? 0) + 1, readonlyState.targetZ);
          occlusion.resolve(pivot, options.camera.position, 0, options.camera.position);
          options.camera.lookAt(...lookAt);
        }
      }
    },

    getDiagnostics(state) {
      return {
        cameraFov: Number(state.currentFov.toFixed(2)),
        cameraPeakFov: Number(state.peakFov.toFixed(2)),
        cameraLagMeters: Number(state.lagMeters.toFixed(3)),
        cameraLateralOffset: Number(state.lateralOffset.toFixed(3)),
        cameraOcclusionPullback: Number(state.occlusionPullback.toFixed(3)),
      };
    },
  };

  return {
    module: options.targetProvider || options.occlusionDistanceProvider ? markOpaqueRuntimeModule(module) : module,
    getRigHandle: () => rig,
  };
}
