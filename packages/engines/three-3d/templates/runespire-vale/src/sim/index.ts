/**
 * Runespire Vale (圣符峡谷) — Simulation Public Barrel Export
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

export { SeededRng, createRng } from "./rng.ts";
export {
  NAV_GRID_SIZE,
  NAV_HALF_EXTENT,
  createNavGrid,
  isPositionBlocked,
  hasWalkableLine,
  findPath,
  smoothPath,
  resolveSafePosition,
  applyContinuousMove,
  type DynamicObstacleCircle,
  type MovableBody,
  type NavGrid,
} from "./nav.ts";
export {
  FOG_GRID_SIZE,
  CLOSE_REVEAL_RADIUS,
  UPHILL_VISION_RADIUS,
  SENTRY_TRUE_SIGHT_RADIUS,
  BUILDING_TRUE_SIGHT_RADIUS,
  createTreeSpatialGrid,
  hasTreeLineOfSight,
  isNearAnyTree,
  getEffectiveVisionRadius,
  canViewerSeePoint,
  isDetectedByTrueSight,
  isUnitVisibleToTeam,
  computeFogGrid,
  type VisionUnitLike,
  type TreeSpatialGrid,
} from "./vision.ts";
export {
  findBasicAttackTarget,
  resolveSmartAim,
  isAttackableTarget,
  isTowerProtectedCheck,
  isCoreProtectedCheck,
  isUnitProtected,
  type SmartAimSpec,
} from "./targeting.ts";
export {
  recomputeHeroStats,
  computeSkillStats,
  getHeroPassiveValue,
  getEffectiveMoveSpeed,
  getEffectiveAttackPeriod,
  isEscortedByMinions,
  computeSiegeFactor,
  applyShield,
  applyHeal,
  applyCC,
  cleanseUnit,
  applyDamage,
  resolveBasicAttackHit,
  launchBasicAttack,
  grantXp,
  levelUpHeroSkill,
  selectHeroTalent,
  planItemPurchase,
  buyHeroItem,
  sellHeroItem,
  undoHeroPurchase,
  buyHeroWard,
  getHeroBuybackCost,
  executeHeroBuyback,
  getHeroQuickBuySuggestions,
  type ComputedSkillStats,
  type ItemPurchasePlan,
} from "./combat.ts";
export {
  tickHeroPassives,
  executeHeroSkill,
  executeActiveItem,
  executeUtility,
  applyRuneEffect,
} from "./skills-exec.ts";
export { updateTeamMacro, tickHeroAi } from "./ai.ts";
export { FIXED_DT, RunespireSimEngine, createRunespireSim } from "./engine.ts";
export type { QuickBuySuggestion } from "./state.ts";
