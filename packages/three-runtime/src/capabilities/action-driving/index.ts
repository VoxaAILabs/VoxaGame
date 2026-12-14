export {
  DEFAULT_CIRCUIT_CONTROL_POINTS,
  DRIVING_PHYSICS_PARAMETERS,
  createDrivingPhysicsCapability,
  type DrivingFeelTelemetry,
  type DrivingPhysicsCapabilityOptions,
  type DrivingPhysicsState,
} from "./driving-physics.js";

export {
  FOLLOW_CAMERA_3C_PARAMETERS,
  createFollowCamera3CCapability,
  type FollowCamera3CCapabilityOptions,
  type FollowCamera3CCapabilityState,
} from "./follow-camera-3c.js";

export {
  DRIFT_FEEDBACK_PARAMETERS,
  createDriftFeedbackCapability,
  type DriftFeedbackCapabilityOptions,
  type DriftFeedbackState,
} from "./drift-feedback.js";

export {
  createActionDrivingCraftSuite,
  type ActionDrivingCraftSuiteHandle,
  type ActionDrivingCraftSuiteOptions,
} from "./driving-craft.js";

// Studio Host bundles this entry for Node. The vehicle-presentation barrel
// also exports the browser GLTF loader, so expose the shared modules directly.
export {
  cloneHeroAssetForOpponent,
  createStylizedChibiDriver,
  disposeClonedOpponent,
  mountSeatedDriver,
  type ChibiDriverOptions,
  type OpponentLiveryOptions,
  type SeatedDriverHandle,
  type SeatedDriverMountOptions,
  type SeatedDriverOptions,
} from "./vehicle-driver-livery.js";

export {
  createSignatureEffects,
  type SignatureEffectsHandle,
  type SignatureEffectsHeroState,
  type SignatureEffectsOptions,
  type SignatureEffectsStats,
} from "./vehicle-signature-effects.js";

export {
  buildFallbackRimAccents,
  buildFallbackVehicleModel,
  buildHeadlightHazeCones,
  buildPbrWheelAssembly,
  buildStationaryBrakeCaliper,
  buildTaillightGlowGroup,
  classifyVerifiedMaterialRole,
  createVehicleWheelRigController,
  createVerifiedRoleMaterial,
  findWheelHubs,
  getRegisteredVehicleWheelRigs,
  isWheelName,
  mountReplacementPbrWheels,
  mountVehicleWheelRig,
  unregisterVehicleWheelRig,
  type PbrWheelAssemblyOptions,
  type PbrWheelAssemblyResult,
  type RegisteredVehicleWheelEntry,
  type RegisteredVehicleWheelRig,
  type StationaryBrakeCaliperOptions,
  type StationaryBrakeCaliperResult,
  type VehicleHeadlightBundle,
  type VehicleTaillightBundle,
  type VehicleWheelFitContract,
  type VehicleWheelFitEntry,
  type VehicleWheelHub,
  type VehicleWheelRigController,
  type VehicleWheelRigControllerOptions,
  type VehicleWheelRigMode,
  type VehicleWheelRigMountResult,
  type VehicleWheelRigSnapshot,
  type VehicleWheelSlot,
  type VehicleWheelStepInput,
  type VerifiedVehicleMaterialRole,
} from "./vehicle-materials.js";
