export { authorShotIndex, linkAuthorShots, viewportHint, authorStudy, allowsAuthorStudy, isAuthorStudyPath, type AuthorShot, type AuthorReference } from "./shot-comparison.js";
export { composeAuthorContext, type AuthorContextInput } from "./context.js";
export { buildProjectMap, type ProjectMap } from "./project-map.js";
export { readProjectMapFiles, type ProjectFocus, type ProjectMapFile, type ProjectMapInput } from "./project-map-input.js";
export { AUTHORING_SKILL_INDEX } from "./skills.js";
export { formatDesignConstraintsPromptBlock } from "./constraints.js";
export {
  buildVisualCriticContext, VISUAL_CRITIC_DIMENSIONS, VISUAL_CRITIC_RUBRIC_SYSTEM_PROMPT,
  VISUAL_CRITIC_PAIRWISE_SYSTEM_PROMPT,
} from "./visual-critic.js";
export { projectVersionDecision, type ProjectVersionInput } from "./versions.js";
export {
  shouldAdoptRefinedCandidate, visualRegressionReason, assessCoverageRegression,
  visualTargetIdentity, DEFECT_SEVERITY_RANK,
  type ActionDeclaration, type CandidateActionEvidenceSummary, type CoverageRegressionCheckResult,
  type CandidateAdoptionHardGates, type ShouldAdoptRefinedCandidateInput, type CandidateAdoptionDecision,
} from "./adoption.js";
export { applyDirectionPatch, directionReceipt, DIRECTION_PATCH_HINT } from "./direction.js";
