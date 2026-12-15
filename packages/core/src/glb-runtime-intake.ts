import {
  ACTOR_ROLE_BUDGETS,
  inspectGlbRigMetadata,
  isValidWheelCount,
  resolveActorPipelineBudget,
  type ActorRole,
} from "./actor-pipeline.js";
import { ensureGlbDracoDecoderReady, inspectEmbeddedGlbTextures, inspectGlbBuffer, type GlbInspectionReport } from "./glb.js";

import {
  GLB_RUNTIME_PROFILES,
  MODEL3D_STANDARD_POLYCOUNT,
  type ActorBudgetTier,
  type GlbRuntimeProfile,
  type GlbRuntimeIntake,
  type Model3dAssetTier,
} from "@pressmake/protocol";
export const GLB_RUNTIME_MAX_BYTES = ACTOR_ROLE_BUDGETS.hero.maxBytes;
export const GLB_RUNTIME_DEFAULT_TRIANGLES = MODEL3D_STANDARD_POLYCOUNT;
export const GLB_STATIC_CHARACTER_PROFILES = ["static-humanoid", "static-character"] as const;
export type GlbStaticCharacterProfile = typeof GLB_STATIC_CHARACTER_PROFILES[number];
export type GlbRuntimeIntakeProfile = GlbRuntimeProfile | GlbStaticCharacterProfile;

export {
  ACTOR_ROLE_BUDGETS,
  resolveActorPipelineBudget,
  resolveActorRuntimeBudget,
  type ActorRuntimeBudget,
  type ResolveActorBudgetInput,
  type ResolvedActorBudget,
} from "./actor-pipeline.js";

/** Identical structural/size checks for generator results, recovered receipts, and local art. */
export function assessGlbRuntimeIntake(
  bytes: Buffer,
  opts: {
    profile?: GlbRuntimeIntakeProfile;
    role?: ActorRole;
    budgetTier?: ActorBudgetTier;
    assetTier?: Model3dAssetTier;
    maxTriangles?: number;
    maxTextureDimension?: number;
    maxBytes?: number;
    outputPath?: string;
    prompt?: string;
    slotId?: string;
    slotLabel?: string;
    inspection?: GlbInspectionReport;
  } = {},
): GlbRuntimeIntake {
  const requestedProfile = opts.profile ?? "static";
  const isStaticCharacter = (GLB_STATIC_CHARACTER_PROFILES as readonly string[]).includes(requestedProfile);
  if (!isStaticCharacter && !GLB_RUNTIME_PROFILES.includes(requestedProfile as GlbRuntimeProfile)) {
    throw new Error("Unknown GLB runtime profile");
  }
  const profile: GlbRuntimeProfile = isStaticCharacter ? "static" : (requestedProfile as GlbRuntimeProfile);
  const { maxTriangles: limit, maxBytes, maxTextureDimension } = resolveActorPipelineBudget({
    profile,
    role: opts.role ?? (isStaticCharacter ? "humanoid_actor" : undefined),
    budgetTier: opts.budgetTier,
    assetTier: opts.assetTier,
    outputPath: opts.outputPath,
    prompt: opts.prompt,
    slotId: opts.slotId,
    slotLabel: opts.slotLabel,
    maxTriangles: opts.maxTriangles,
    maxTextureDimension: opts.maxTextureDimension,
    maxBytes: opts.maxBytes,
  });
  const report = opts.inspection ?? inspectGlbBuffer(bytes);
  const issues: GlbRuntimeIntake["issues"][number][] = [];
  if (!report.valid || !report.selfContained) issues.push("not-self-contained");
  if (report.geometryVerified === false) issues.push("unverified-compressed-geometry");
  if (report.geometryVerified !== false && report.invalidSkinningAttributes) issues.push("invalid-skinning");
  if (report.unsupportedSkinningInfluences) issues.push("unsupported-skinning-influences");
  const hasFiniteBounds = Boolean(
    report.bounds &&
      report.bounds.size.every((n) => Number.isFinite(n)) &&
      (report.heightMeters ?? 0) > 0,
  );
  if (report.triangleCount < 1 || (isStaticCharacter && !hasFiniteBounds)) {
    issues.push("no-drawable-geometry");
  }
  if (report.triangleCount > limit) issues.push("triangle-budget");
  if (bytes.byteLength > maxBytes) issues.push("byte-budget");
  if (report.valid && report.selfContained) {
    try {
      if (inspectEmbeddedGlbTextures(bytes).some(({ width, height }) => Math.max(width, height) > maxTextureDimension)) {
        issues.push("texture-dimension-budget");
      }
    } catch (err) {
      if (err instanceof Error && /^Image size \(\d+B\) out of allowed bounds/.test(err.message)) {
        if (!issues.includes("byte-budget")) issues.push("byte-budget");
      } else {
        throw err;
      }
    }
  }

  const hasUsableHumanoidRig = report.geometryVerified !== false && !report.unsupportedSkinningInfluences &&
    report.hasSkinningAttributes && report.skinCount > 0 &&
    report.jointCount >= 12 && report.humanoidRigCoverage >= .65 && (report.heightMeters ?? 0) > 0;
  // Static display can retain wheel diagnostics without promising an articulated drive.
  const wheels = profile === "articulated-vehicle" || (profile === "static" && opts.role === "vehicle_prop")
    ? inspectGlbRigMetadata(bytes, "vehicle_prop", report).wheelNodes.length : 0;
  if (profile === "animated-humanoid" && !hasUsableHumanoidRig) issues.push("missing-humanoid-rig");
  if (profile === "articulated-vehicle" && !isValidWheelCount(wheels)) issues.push("missing-independent-wheels");

  const animationReadiness: "clips" | "rigged-no-clips" | "static" =
    hasUsableHumanoidRig && (report.playableAnimationCount ?? report.animationCount) > 0
      ? "clips"
      : hasUsableHumanoidRig
        ? "rigged-no-clips"
        : "static";

  return {
    profile,
    status: issues.length ? "source-only" : "eligible-for-scene-review",
    issues,
    actual: {
      triangles: report.triangleCount, bytes: bytes.byteLength, textures: report.textureCount,
      mappedHumanoidCoverage: report.humanoidRigCoverage, jointCount: report.jointCount,
      animationClips: report.animationCount, wheelNodes: wheels,
      hasUsableHumanoidRig,
      animationReadiness,
    },
    budget: { triangles: limit, bytes: maxBytes, maxTextureDimension },
    sceneReviewRequired: true,
  };
}

/** Async wrapper ensuring the Draco WASM decoder is initialized before evaluating intake readiness. */
export async function assessGlbRuntimeIntakeAsync(
  bytes: Buffer,
  opts: Parameters<typeof assessGlbRuntimeIntake>[1] = {},
): Promise<GlbRuntimeIntake> {
  await ensureGlbDracoDecoderReady();
  return assessGlbRuntimeIntake(bytes, opts);
}
