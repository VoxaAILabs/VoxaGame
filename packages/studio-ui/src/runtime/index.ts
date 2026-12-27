// Browser-safe UI entry for the local and cloud studio runtime adapters.
export { changedNumber, dragMotion } from "./play-motion.js";
export type { StudioEdit, StudioTransport } from "../transport.js";
export {
  extractOriginFromPreviewUrl,
  isLocalDesktopPreviewOrigin,
  isPrivateCloudPreviewOrigin,
  isPublicPlayOrigin,
  parseStrictPreviewTargetOrigin,
  type PreviewOriginKind,
  type StrictPreviewOriginOptions,
  type StrictPreviewOriginResult,
} from "./origin-guard.js";
export {
  MAX_EDITABLE_TITLE_UTF16,
  MAX_INSTANT_TITLE_UTF16,
  containsLeakedInternalPath,
  deriveInstantStudioTitle,
  hasLoneSurrogate,
  sanitizeUserFacingText,
  stripLoneSurrogates,
  truncateUtf16Safe,
  validateEditableTitle,
  type TitleValidationError,
} from "./title-and-sanitize.js";
export {
  DEFAULT_STUDIO_MODEL_CHOICE,
  STUDIO_MODEL_PRESETS,
  describeModelChoice,
  validateModelChoiceSelection,
  verifyResolvedModelRoute,
  type ModelChoiceValidationResult,
  type StudioModelPreset,
  type StudioProvider,
} from "./model-policy.js";
export {
  buildComparisonSideFromBuild,
  evaluatePairedComparison,
  type ComparisonVerdict,
  type PairedActionComparisonState,
  type PairedComparisonEvaluation,
  type ReplayComparisonSide,
} from "./comparison.js";
export {
  StudioTransportError,
  createCloudStudioTransport,
  parseSseStream,
  type CloudStudioTransport,
  type CloudStudioTransportOptions,
  type RemixProvenanceInfo,
  type SseFrame,
} from "./cloud-transport.js";
export {
  createDesktopStudioTransport,
  type DesktopStudioIpcBridge,
} from "./desktop-transport.js";
export {
  DeviceDiagnosticController,
  type AuthorizedPreviewMount,
  type DeviceDiagnosticControllerOptions,
  type DiagnosticCaptureRunInput,
  type DiagnosticHookState,
  type DiagnosticRunOutcome,
  type DomHitTestResult,
  type SameFrameCapturePayload,
} from "./device-diagnostics.js";
export {
  StudioRuntimeController,
  createStudioRuntime,
  type ActiveJobState,
  type ActivePreviewState,
  type PendingPreviewCandidate,
  type ProgressStreamMode,
  type RemixForkStatus,
  type StageInteractionMode,
  type StudioChatMessage,
  type StudioOriginKind,
  type StudioPublishInput,
  type StudioPublishResult,
  type StudioRevisionRecord,
  type StudioRuntimeNotice,
  type StudioRuntimeOptions,
  type StudioRuntimeSnapshot,
  type StudioTechnicalLogEntry,
} from "./studio-runtime.js";
export * from "./workspace.js";
