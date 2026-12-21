export { composeAuthorContext, type AuthorContextInput } from "./context.js";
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
