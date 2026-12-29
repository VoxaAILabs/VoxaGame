import { Local3dSlotIdSchema, resolve3dAssetIntent } from "@pressmake/protocol";
import type {
  AdoptLocal3dDisposition,
  AdoptLocal3dRequest,
  AdoptLocal3dResult,
  CancelLocal3dRequest,
  DiscardLocal3dRequest,
  Local3dCapabilities,
  Local3dCandidate,
  Local3dFailureDetail,
  Local3dFailureStage,
  Local3dModel,
  Local3dParams,
  Local3dProgress,
  Local3dSlotPreviewIssue,
  Local3dSlotPreviewResult,
  Local3dStats,
  MediaCapabilitiesStatus,
  Model3dIntentManualOverride,
  ModelSourceReasonCode,
  Resolved3dAssetIntent,
  ResolveModelSourceResult,
  StartLocal3dRequest,
  StartLocal3dResult,
  UndoLocal3dSlotReplaceRequest,
  UndoLocal3dSlotReplaceResult,
} from "@pressmake/protocol";
import { decodeBase64ToBytes } from "../glb-viewer.js";
import { getActiveWorkbenchLocale, tr, tt } from "../i18n/runtime-locale.js";
import { formatBytes } from "../state.js";
import { formatStudio3dDisplayName } from "../workshop-helpers.js";
import type { Ai3dCategoryPreset, Ai3dReferenceImageSelection } from "./media-tasks-and-ai-gen.js";
import {
  formatCompact3dProviderLabel,
  isReferentialEditPrompt,
  resolveDefaultTextured3dModel,
  resolveStudio3dOriginLabel,
} from "./studio3d-models.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState, Studio3dActiveModel } from "./types.js";
import type { Studio3dPopoverId } from "./workshop-popovers.js";

export const LOCAL_3D_ENGINE_STORAGE_KEY = "pressmake.studio3d.engine";
export const LOCAL_3D_SAVED_CATEGORY_STORAGE_KEY = "pressmake.studio3d.local-categories";
export const LOCAL_3D_REMOTE_NOTICE_STORAGE_KEY = "pressmake.studio3d.remote-locality-seen";
export const LOCAL_3D_SAVED_ASSET_RE = /^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/;
export const LOCAL_3D_PROMPT_MAX_CHARS = 8000;
export const LOCAL_3D_EDIT_MAX_CHARS = 4000;
export const BLENDER_DOWNLOAD_URL = "https://www.blender.org/download/";

const MAX_STORED_CANDIDATES = 6;
const SNAPSHOT_IMAGE_RE = /^assets\/.+\.(?:png|jpe?g|webp)$/i;
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const HEX_COLOR_RE = /^#[a-fA-F0-9]{6}$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{2,80}$/;
const DIAGNOSTIC_ID_RE = /^l3d_[a-f0-9]{8}$/;

export type Studio3dEngineId = "cloud" | "local";
export type Studio3dDockAction = "generate" | "setup" | "choose" | "checking";

export interface Studio3dEngineRouteInput {
  readonly manualPreference: Studio3dEngineId | null;
  readonly cloudAvailable: boolean;
  readonly localSupported: boolean;
  readonly localCaps: Local3dCapabilities | null;
  readonly localProbing: boolean;
}

export interface Studio3dEngineRouteResult {
  readonly activeEngine: Studio3dEngineId;
  readonly isProbing: boolean;
  readonly localReady: boolean;
  readonly localUsable: boolean;
  readonly bothUnavailable: boolean;
  readonly showCloudUpsellInPopover: boolean;
  readonly showUnconfiguredGuide: boolean;
}

export type Local3dEditTarget =
  | {
      readonly kind: "candidate";
      readonly candidateId: string;
      readonly category: Ai3dCategoryPreset;
      readonly title: string;
      readonly editKind?: "script_refine" | "params_only";
      readonly params?: Local3dParams;
    }
  | {
      readonly kind: "source-ref";
      readonly sourceRef: string;
      readonly assetRelPath: string;
      readonly category: Ai3dCategoryPreset;
      readonly title: string;
      readonly editKind: "script_refine" | "params_only";
      readonly params?: Local3dParams;
      readonly reasonCode?: ModelSourceReasonCode;
      readonly editLimitBytes?: number;
      readonly recipeId?: string;
      readonly slotIds: readonly string[];
      readonly canReplaceSlot: boolean;
    }
  | {
      readonly kind: "saved-asset";
      readonly assetRelPath: string;
      readonly category?: Ai3dCategoryPreset;
      readonly title: string;
    };

export type ViewedStudio3dAsset =
  | {
      readonly kind: "workspace-file";
      readonly relPath: string;
      readonly title: string;
      readonly editable: boolean;
      readonly userSelected: boolean;
      readonly resolvedSource?: ResolveModelSourceResult;
    }
  | {
      readonly kind: "local-candidate";
      readonly candidateId: string;
      readonly title: string;
    }
  | {
      readonly kind: "cloud-preview";
      readonly operationId: string;
      readonly title: string;
    };

export type Studio3dIntentState =
  | { readonly mode: "create" }
  | { readonly mode: "refine"; readonly target: Local3dEditTarget };

export interface Studio3dReferentialGuardState {
  readonly prompt: string;
  readonly viewedKey: string;
  readonly targetTitle: string;
  readonly targetRelPath?: string;
  readonly targetEditable: boolean;
  readonly targetCategory?: Ai3dCategoryPreset;
}

export interface Local3dProgressKey {
  readonly projectId: string;
  readonly sessionId: string;
  readonly jobId: string;
  readonly candidateId: string;
  readonly lastSequence: number;
}

export interface Local3dBlobUrlManager {
  createFromBase64(glbBase64: string): { readonly bytes: Uint8Array; readonly blobUrl: string };
  revoke(url: string | null | undefined): void;
  revokeAll(): void;
  activeCount(): number;
}

export interface Local3dShelfEntry {
  readonly key: string;
  readonly title: string;
  readonly subtitle: string;
  readonly tooltip: string;
  readonly active: boolean;
  readonly variant: "mesh" | "pending" | "ready";
  readonly group: "in-progress" | "unsaved";
  readonly onClick: () => void;
}

export interface Local3dWorkshopHooks {
  getCloudCapabilities(): MediaCapabilitiesStatus;
  getSelectedCategory(): Ai3dCategoryPreset;
  setSelectedCategory(category: Ai3dCategoryPreset): void;
  getIntentOverride?(): Model3dIntentManualOverride;
  setIntentOverride?(override: Model3dIntentManualOverride): Resolved3dAssetIntent;
  resetIntentOverride?(): void;
  getResolvedIntent?(promptOverride?: string): Resolved3dAssetIntent;
  getSelectedReferenceImage(): Ai3dReferenceImageSelection | null;
  setSelectedReferenceImage?(selection: Ai3dReferenceImageSelection | null): void;
  clearSelectedReferenceImage(): void;
  getActiveSlotContext(): { slotId: string; label: string } | null;
  clearActiveSlotContext(): void;
  loadModelIntoInlineViewport(model: Studio3dActiveModel): void;
  clearInlineStudio3dViewport(): void;
  setViewportOrigin?(origin: string): void;
  captureStageReferenceFrame?(viewedKey: string): string | null;
  renderStudio3dShelf(): void;
  syncStudio3dViewportControls(): void;
  closeStudio3dPopovers(id?: Studio3dPopoverId, opts?: { readonly restoreFocus?: boolean }): void;
  openStudio3dPopover?(id: Studio3dPopoverId): void;
  toggleStudio3dPopover(id: Studio3dPopoverId): boolean;
  isStudio3dPopoverOpen(id: Studio3dPopoverId): boolean;
  refreshWorkspaceMediaSection(): Promise<void>;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  syncAi3dPromptLimit(): void;
  insertInstructionIntoComposer?(instruction: string, dedupeToken?: string | null): void;
  submitViaActiveCreateEngine?(): void;
  restoreWorkspaceModel?(relPath: string): Promise<void>;
}

export function isSavedLocal3dAssetPath(relPath: string | null | undefined): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  return LOCAL_3D_SAVED_ASSET_RE.test(normalized);
}

export function readStudio3dEnginePreference(
  storage: Pick<Storage, "getItem"> | null | undefined,
): Studio3dEngineId | null {
  try {
    const raw = storage?.getItem(LOCAL_3D_ENGINE_STORAGE_KEY);
    return raw === "cloud" || raw === "local" ? raw : null;
  } catch {
    return null;
  }
}

export function writeStudio3dEnginePreference(
  storage: Pick<Storage, "setItem"> | null | undefined,
  engine: Studio3dEngineId,
): void {
  try {
    storage?.setItem(LOCAL_3D_ENGINE_STORAGE_KEY, engine);
  } catch {
    // Ignore storage quota or restricted storage failures.
  }
}

export function resolveStudio3dEngineRoute(
  input: Studio3dEngineRouteInput,
): Studio3dEngineRouteResult {
  if (!input.localSupported) {
    return {
      activeEngine: "cloud",
      isProbing: false,
      localReady: false,
      localUsable: false,
      bothUnavailable: !input.cloudAvailable,
      showCloudUpsellInPopover: false,
      showUnconfiguredGuide: !input.cloudAvailable,
    };
  }

  const localReady = Boolean(input.localCaps?.eligible);
  const isProbing = Boolean(
    !localReady && (input.localProbing || input.localCaps?.reasonCode === "probing"),
  );
  const localUsable = localReady || isProbing;
  const bothUnavailable = !input.cloudAvailable && !localUsable;

  let activeEngine: Studio3dEngineId;
  if (input.manualPreference === "cloud" && input.cloudAvailable) {
    activeEngine = "cloud";
  } else if (input.manualPreference === "local" && localUsable) {
    activeEngine = "local";
  } else if (bothUnavailable) {
    activeEngine = input.manualPreference ?? "cloud";
  } else if (input.cloudAvailable) {
    activeEngine = "cloud";
  } else if (localUsable) {
    activeEngine = "local";
  } else {
    activeEngine = "cloud";
  }

  const showCloudUpsellInPopover = false;
  const showUnconfiguredGuide = bothUnavailable || (activeEngine === "cloud" && !input.cloudAvailable);

  return {
    activeEngine,
    isProbing,
    localReady,
    localUsable,
    bothUnavailable,
    showCloudUpsellInPopover,
    showUnconfiguredGuide,
  };
}

export function getLocal3dEngineCopy() {
  return {
    localTitle: "Blender",
    localMenuLabel: tr("Blender（本机建模）", "Blender (Local)"),
    localLockedLabel: tr("本机建模", "Local Modeling"),
    localSubtitle: tr(
      "使用本机 Blender 与当前对话模型生成",
      "Built locally in Blender with your active chat model",
    ),
    cloudTitle: "Voxa3D",
    cloudSubtitle: tr("云端 3D 生成", "Cloud 3D generation"),
    cloudUpsell: tr("3D 服务设置…", "3D Service Settings…"),
    characterStaticNote: tr(
      "生成静态造型，未绑骨",
      "Generates a static pose (not rigged)",
    ),
    imageUnsupportedNote: tr(
      "当前对话模型不支持图片输入，暂不可用参考图",
      "Active chat model does not support image input",
    ),
  };
}

export function formatLocal3dReasonCode(reasonCode: Local3dCapabilities["reasonCode"]): string {
  switch (reasonCode) {
    case "ready":
      return tr("本机建模就绪", "Local modeling ready");
    case "probing":
      return tr("正在检测本机 Blender 环境…", "Checking local Blender environment…");
    case "no_blender":
      return tr("未检测到本机 Blender 4.0+", "Blender 4.0+ not detected");
    case "no_gltf_exporter":
      return tr("当前 Blender 缺少 glTF 2.0 导出器", "Installed Blender is missing the glTF 2.0 exporter");
    case "sandbox_unsupported":
      return tr("当前系统不支持本地 Blender 沙箱", "Local Blender sandbox is not supported on this system");
    case "sandbox_unverified":
      return tr("本地 Blender 沙箱校验未通过", "Local Blender sandbox check did not pass");
    case "no_chat_model":
      return tr("请先配置可用的对话模型", "Configure an active chat model first");
    case "policy_blocked":
      return tr("当前项目素材策略限制使用本地建模", "Local modeling is restricted by project asset policy");
  }
}

export function formatLocal3dLocalityNote(
  caps: Pick<Local3dModel, "activeModelLabel" | "modelDataLocality">,
  hasReferenceImage = false,
): string {
  if (caps.modelDataLocality === "remote") {
    return hasReferenceImage
      ? tr(
          "将把建模脚本、参考图和要求发送给当前对话模型，可能计费",
          "Sends modeling script, reference image, and prompt to your active chat model (usage may apply)",
        )
      : tr(
          "将把建模脚本和要求发送给当前对话模型，可能计费",
          "Sends modeling script and prompt to your active chat model (usage may apply)",
        );
  }
  if (caps.modelDataLocality === "local") {
    return tr(
      "使用本机对话模型与本机 Blender 生成",
      "Uses your local chat model and local Blender",
    );
  }
  return caps.activeModelLabel
    ? tr("使用当前已配置的对话模型", "Uses your active chat model")
    : "";
}

export function formatLocal3dStage(stage: Local3dProgress["stage"]): string {
  switch (stage) {
    case "probing":
      return tr("检测本地环境…", "Checking local environment…");
    case "queued":
      return tr("排队等待中…", "Queued…");
    case "authoring_script":
      return tr("编写模型脚本…", "Authoring model script…");
    case "running_blender":
      return tr("Blender 构建模型中…", "Building in Blender…");
    case "baking_pbr":
      return tr("烘焙 PBR 贴图中…", "Baking PBR textures…");
    case "optimizing_lods":
      return tr("优化网格与细节中…", "Optimizing mesh & LODs…");
    case "repairing":
      return tr("自动修复脚本中…", "Repairing model script…");
    case "inspecting_mesh":
      return tr("检查网格质量…", "Inspecting mesh quality…");
    case "preview_ready":
      return tr("预览已就绪", "Preview ready");
    case "failed":
      return tr("生成未完成", "Build incomplete");
    case "cancelled":
      return tr("已取消", "Cancelled");
  }
}

export function formatLocal3dFailureStage(stage: Local3dFailureStage): string {
  switch (stage) {
    case "capability":
      return tr("环境检测阶段", "environment check");
    case "model_generation":
      return tr("脚本生成阶段", "script generation");
    case "static_check":
      return tr("脚本安全校验阶段", "script safety check");
    case "blender_exec":
      return tr("执行阶段", "execution");
    case "output_scan":
      return tr("输出扫描阶段", "output scan");
    case "pbr_bake":
      return tr("贴图烘焙阶段", "texture baking");
    case "lod_optimize":
      return tr("模型优化阶段", "LOD optimization");
    case "intake":
      return tr("模型质检阶段", "mesh inspection");
    case "publish":
      return tr("输出写入阶段", "output publishing");
    case "cleanup":
      return tr("临时清理阶段", "cleanup");
  }
}

function appendLocal3dDiagnosticRef(message: string, diagnosticId: string | undefined): string {
  if (!diagnosticId || !DIAGNOSTIC_ID_RE.test(diagnosticId) || message.includes(diagnosticId)) {
    return message;
  }
  return tr(`${message}（诊断号 ${diagnosticId}）`, `${message} (ref ${diagnosticId})`);
}

export function extractLocal3dErrorCode(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ERROR_CODE_RE.test(trimmed)) return trimmed;
  const ipcMatch = /(?:Error invoking remote method [^:]+:\s*)?(?:Error:\s*)?([A-Z0-9_]{2,80})\s*$/.exec(trimmed);
  if (ipcMatch?.[1] && ERROR_CODE_RE.test(ipcMatch[1])) return ipcMatch[1];
  const tokenMatch = /\b(INVALID_LOCAL_3D_REQUEST|MODEL_TIMEOUT|LOCAL_3D_MODEL_FAILED|LOCAL_3D_CONNECTION_LOST|IMAGE_UNSUPPORTED|POLICY_BLOCKED|POLICY_CHANGED|SESSION_CHANGED|CANDIDATE_EXPIRED|CANDIDATE_BUSY|CANDIDATE_HASH_MISMATCH|GLB_HASH_MISMATCH|LOCAL_3D_BUILD_MISMATCH|PATCH_BASE_CONFLICT|PARENT_CONFLICT|MISSING_RECIPE|UNTRUSTED_RECIPE|INVALID_PARENT|PARAMS_ONLY_SOURCE|SOURCE_REF_EXPIRED|NO_ORIGINAL_TARGET|ORIGINAL_HASH_MISMATCH|SLOT_PREVIEW_EXPIRED|INVALID_SLOT_PREVIEW_TOKEN|SLOT_TARGET_CONFLICT|UNDO_TOKEN_EXPIRED|UNDO_TARGET_CONFLICT|PREVIEW_NOT_ADOPTABLE|LOCAL_3D_BUSY|PROJECT_BUSY|LOCAL_3D_CAS_CONFLICT|IDEMPOTENCY_CONFLICT|INVALID_REFERENCE|REFERENCE_CONFLICT|NO_BLENDER|NO_GLTF_EXPORTER|SANDBOX_UNSUPPORTED|SANDBOX_UNVERIFIED|NO_CHAT_MODEL|PROBING|MODEL_FAILED|REPEATED_OUTPUT|INVALID_JSON|INVALID_RECIPE|INVALID_EDIT|RESPONSE_LIMIT|MISSING_EDITABLE_PARTS|SCRIPT_SECURITY_REJECTED|SANDBOX_REJECTED|SANDBOX_VIOLATION|OUTPUT_SCAN_REJECTED|MAX_OUTPUT_BYTES_EXCEEDED|MISSING_RAW_GLB|MISSING_UV|BLENDER_TIMEOUT|BLENDER_IN_PROGRESS_TIMEOUT|BLENDER_SCRIPT_REPAIR_EXHAUSTED|BLENDER_FAILED|BLENDER_EXIT_NONZERO|BLENDER_RUNNER_ERROR|TIMEOUT|EMPTY_GEOMETRY|MISSING_PRESERVED_NODE|INVALID_LOD|UNCHANGED_OUTPUT|UNKNOWN_PARAMETER|INVALID_PARAMETER|UNKNOWN_JOB|NOT_READY|MISSING_PROJECT|CLEANUP_FAILED|LOCAL_3D_FAILED)\b/.exec(trimmed);
  return tokenMatch?.[1] ?? null;
}

export function formatLocal3dError(codeOrErr: unknown, detail?: Local3dFailureDetail | null): string {
  const message = codeOrErr instanceof Error ? codeOrErr.message : String(codeOrErr);
  const code = /Project session has changed|Project handle mismatch|project is closing|Missing required projectSessionId/i.test(message)
    ? "SESSION_CHANGED" : extractLocal3dErrorCode(codeOrErr);
  const withRef = (msg: string) => appendLocal3dDiagnosticRef(msg, detail?.diagnosticId);
  if (/No handler registered|Studio UtilityProcess|Studio worker RPC.*timed out/i.test(message)) {
    return withRef(tr("本地建模服务未响应，请重新打开项目后重试", "The local modeling service did not respond. Reopen the project and retry."));
  }

  // 1. Prefer structured, redacted failureDetail when available for precise user guidance.
  if (detail) {
    if (detail.reasonCode === "INVALID_EDIT" && detail.editField) {
      if (detail.editField === "conflict") return withRef(tr(
        "参数修改和脚本补丁不能同时提交，请分开修改", "Submit parameter changes and script patches separately.",
      ));
      return withRef(tr(`模型补丁字段 ${detail.editField} 无效，请重试`, `Invalid model patch field ${detail.editField}. Please retry.`));
    }
    const http = detail.httpStatus ? ` (HTTP ${detail.httpStatus})` : "";
    switch (detail.modelSubreason) {
      case "stream_disconnected":
        return withRef(tr(`模型响应流中断${http}，脚本未接收完整。请检查网络或代理后重试`,
          `The model stream disconnected${http} before the script arrived in full. Check the network or proxy and retry.`));
      case "process_exited": {
        const exit = [detail.exitCode !== undefined ? tr(`退出码 ${detail.exitCode}`, `exit code ${detail.exitCode}`) : "",
          detail.signalName].filter(Boolean).join(", ");
        const cause = exit ? ` (${exit})` : "";
        return withRef(tr(`模型进程意外退出${cause}，请检查本机模型客户端后重试`,
          `The model process exited unexpectedly${cause}. Check the local model client and retry.`));
      }
      case "response_limit":
        return withRef(tr(`模型响应或修改后的脚本超过 1 MiB${detail.outputBytes ? `（${detail.outputBytes} 字节）` : ""}，请分部件生成或精简脚本`,
          `The response or edited script exceeded 1 MiB${detail.outputBytes ? ` (${detail.outputBytes} bytes)` : ""}. Generate parts separately or shorten the script.`));
      case "empty_response":
        return withRef(tr("模型返回了空响应，请重试或切换模型", "The model returned an empty response. Retry or switch models."));
      case "secret_redaction_blocked":
        return withRef(tr("模型输出包含已保存的密钥，已停止执行。请检查模型服务配置和输入内容",
          "The output contained a stored secret. Execution stopped. Check the model configuration and input."));
      case "forbidden_tool_item":
        return withRef(tr("模型请求了隔离模式禁用的工具或权限，请改用仅输出脚本的模型或关闭工具",
          "The model requested a tool or permission blocked in isolation. Disable tools or use a text-only model."));
      case "route_pin_changed":
        return withRef(tr("任务期间模型或服务配置发生变化，请确认当前模型后重新生成",
          "The model or provider configuration changed during the job. Confirm the selected model and regenerate."));
      case "auth_or_rate_limit":
        if (detail.httpStatus === 429) return withRef(tr("模型服务限流（HTTP 429），请稍后重试或检查配额",
          "The model service rate limit was reached (HTTP 429). Retry later or check your quota."));
        if (detail.httpStatus === 401 || detail.httpStatus === 403) return withRef(tr(
          `模型服务拒绝授权${http}，请检查登录状态、密钥和模型权限`,
          `Model authorization failed${http}. Check sign-in, credentials and model access.`));
        return withRef(tr(`模型服务鉴权失败或配额受限${http}，请检查凭证和配额`,
          `Model authentication or quota check failed${http}. Check credentials and quota.`));
      case "invalid_isolated_request":
        return withRef(tr("隔离建模请求无效，请检查参考图和当前模型的输入能力后重试",
          "Invalid isolated modeling request. Check the reference image and supported model inputs, then retry."));
      case "model_timeout": {
        const duration = detail.timeoutMs ? ` (${detail.timeoutMs / 1000} s)` : "";
        return withRef(tr(`生成脚本期间请求或任务超时${duration}${http}，请重试或拆分建模任务`,
          `The request or job timed out during script generation${duration}${http}. Retry or split the modeling task.`));
      }
      case "provider_error":
        return withRef(tr(`模型服务未完成请求${http}，请重试。若持续失败，请提供诊断号`,
          `The model provider could not complete the request${http}. Retry and report the reference if it persists.`));
    }
    switch (detail.ruleId) {
      case "ast_forbidden_attr_link":
        return withRef(tr(
          "脚本安全校验拦截（集合挂接方式不受支持），请直接重试",
          "Blocked by script safety check (unsupported collection link call). Please retry.",
        ));
      case "ast_forbidden_import":
        return withRef(
          detail.blockedModule
            ? tr(
                `脚本安全校验拦截（禁止导入受限模块 ${detail.blockedModule}），请调整描述后重试`,
                `Blocked by script safety check (restricted module import: ${detail.blockedModule}). Adjust your prompt and retry.`,
              )
            : tr(
                "脚本安全校验拦截（包含受限模块导入），请直接重试",
                "Blocked by script safety check (restricted module import). Please retry.",
              ),
        );
      case "workshop_forbidden_import":
        return withRef(
          detail.blockedModule
            ? tr(
                `脚本导入了未开放模块 ${detail.blockedModule}，请直接重试或调整描述`,
                `Script imported an unavailable module (${detail.blockedModule}). Please retry or adjust your prompt.`,
              )
            : tr(
                "脚本安全校验拦截（包含受限模块导入），请直接重试",
                "Blocked by script safety check (restricted module import). Please retry.",
              ),
        );
      case "ast_forbidden_call":
      case "workshop_forbidden_builtin":
        return withRef(tr(
          "脚本安全校验拦截（包含受限内置调用），请直接重试",
          "Blocked by script safety check (restricted built-in call). Please retry.",
        ));
      case "ast_forbidden_dunder":
      case "workshop_forbidden_dunder":
        return withRef(tr(
          "脚本安全校验拦截（包含受限内部属性访问），请直接重试",
          "Blocked by script safety check (restricted internal attribute access). Please retry.",
        ));
      case "ast_forbidden_abs_path":
        return withRef(tr(
          "脚本安全校验拦截（包含本地绝对路径），请直接重试",
          "Blocked by script safety check (hardcoded local path). Please retry.",
        ));
      case "ast_forbidden_attr":
      case "ast_forbidden_workshop_operation":
      case "workshop_forbidden_attr":
      case "workshop_forbidden_ops":
      case "workshop_forbidden_host_var":
      case "workshop_forbidden_filepath":
        return withRef(tr(
          "脚本安全校验拦截（包含受限操作），请直接重试或调整描述",
          "Blocked by script safety check (restricted operation). Please retry or adjust your prompt.",
        ));
      case "script_sha256_mismatch":
        return withRef(tr(
          "脚本完整性校验未通过，请重试",
          "Script integrity verification failed. Please retry.",
        ));
      case "sandbox_os_permission_denied":
        return withRef(tr(
          "Blender 沙箱拦截了越权系统访问，请调整描述后重试",
          "Blender sandbox blocked an unauthorized system access attempt. Adjust your description and retry.",
        ));
      case "output_bytes_exceeded":
        return withRef(tr(
          "导出模型文件总量超过 64 MiB 上限，请简化细节后重试",
          "Exported model files exceeded the 64 MiB limit. Simplify details and retry.",
        ));
      case "output_files_exceeded":
        return withRef(tr(
          "导出文件数量超出安全上限，请简化描述后重试",
          "Exported file count exceeded the safety limit. Simplify your description and retry.",
        ));
      case "output_external_gltf_uri":
        return withRef(tr(
          "导出模型包含未允许的外部资源引用，已被安全拦截，请重试",
          "Exported model referenced external resources and was blocked for safety. Please retry.",
        ));
      case "output_symlink_escape":
      case "output_path_escape":
      case "output_non_regular_file":
        return withRef(tr(
          "导出产物路径未通过安全扫描，请重试",
          "Exported output failed path security checks. Please retry.",
        ));
      case "output_invalid_glb":
        return withRef(tr(
          "导出的 GLB 模型格式无效，请重试",
          "Exported GLB file is malformed. Please retry.",
        ));
      case "missing_raw_glb":
        return withRef(tr(
          "Blender 未产出可导出的模型文件，请补充结构描述后重试",
          "Blender did not produce an exportable model file. Add structural detail and retry.",
        ));
      case "missing_uv":
        return withRef(tr(
          "导出模型缺少 UV 坐标，无法完成贴图烘焙",
          "Exported model is missing UV coordinates for texture baking.",
        ));
      case "missing_preserved_node":
        return withRef(tr(
          "模型优化时丢失了必需部件节点，请重试",
          "Required part nodes were lost during model optimization. Please retry.",
        ));
      case "non_finite_bounds":
        return withRef(tr(
          "导出模型尺寸边界异常，请调整描述后重试",
          "Exported model bounds are invalid. Adjust your description and retry.",
        ));
      case "deprecated_use_auto_smooth":
      case "deprecated_calc_normals_split":
        return withRef(detail.lineNumber
          ? tr(
              `Blender 脚本第 ${detail.lineNumber} 行属性与当前版本不兼容，请重试或简化描述`,
              `Blender script line ${detail.lineNumber} used an incompatible attribute. Please retry or simplify the prompt.`,
            )
          : tr(
              "Blender 脚本使用了与当前版本不兼容的属性，请重试或简化描述",
              "Blender script used an attribute incompatible with the installed Blender version. Please retry or simplify the prompt.",
            ));
      case "operator_context_error":
        return withRef(detail.lineNumber
          ? tr(
              `Blender 脚本第 ${detail.lineNumber} 行执行失败（操作上下文异常），请重试`,
              `Blender script failed on line ${detail.lineNumber} (invalid operator context). Please retry.`,
            )
          : tr(
              "Blender 脚本执行失败（操作上下文异常），请重试",
              "Blender script failed (invalid operator context). Please retry.",
            ));
      case "gltf_export_failed":
        return withRef(tr(
          "Blender glTF 模型导出未完成，请重试或简化模型",
          "Blender glTF export did not complete. Please retry or simplify the model.",
        ));
      default:
        break;
    }

    if (detail.reasonCode === "MAX_OUTPUT_BYTES_EXCEEDED") {
      return withRef(tr(
        "导出模型文件总量超过 64 MiB 上限，请简化细节后重试",
        "Exported model files exceeded the 64 MiB limit. Simplify details and retry.",
      ));
    }
    if (detail.reasonCode === "MISSING_UV") {
      return withRef(tr(
        "导出模型缺少 UV 坐标，无法完成贴图烘焙",
        "Exported model is missing UV coordinates for texture baking.",
      ));
    }
    if (detail.reasonCode === "MISSING_PRESERVED_NODE") {
      return withRef(tr(
        "模型优化时丢失了必需部件节点，请重试",
        "Required part nodes were lost during model optimization. Please retry.",
      ));
    }
    if (detail.reasonCode === "MISSING_RAW_GLB") {
      return withRef(tr(
        "Blender 未产出可导出的模型文件，请补充结构描述后重试",
        "Blender did not produce an exportable model file. Add structural detail and retry.",
      ));
    }
    if (detail.exceptionType === "AttributeError") {
      return withRef(detail.lineNumber
        ? tr(
            `Blender 脚本第 ${detail.lineNumber} 行属性与当前版本不兼容，请重试或简化描述`,
            `Blender script line ${detail.lineNumber} used an incompatible attribute. Please retry or simplify the prompt.`,
          )
        : tr(
            "Blender 脚本使用了与当前版本不兼容的属性，请重试或简化描述",
            "Blender script used an attribute incompatible with the installed Blender version. Please retry or simplify the prompt.",
          ));
    }
    if (detail.exceptionType === "RuntimeError") {
      return withRef(detail.lineNumber
        ? tr(
            `Blender 脚本第 ${detail.lineNumber} 行执行失败（操作上下文异常），请重试`,
            `Blender script failed on line ${detail.lineNumber} (invalid operator context). Please retry.`,
          )
        : tr(
            "Blender 脚本执行失败（操作上下文异常），请重试",
            "Blender script failed (invalid operator context). Please retry.",
          ));
    }
    if (detail.exceptionType === "SyntaxError" || detail.exceptionType === "IndentationError") {
      return withRef(detail.lineNumber
        ? tr(
            `Blender 脚本第 ${detail.lineNumber} 行存在语法错误，请重试或换一种描述`,
            `Blender script has a syntax error on line ${detail.lineNumber}. Please retry or rephrase.`,
          )
        : tr(
            "Blender 脚本存在语法错误，请重试或换一种描述",
            "Blender script has a syntax error. Please retry or rephrase.",
          ));
    }
    if (detail.exceptionType === "MemoryError") {
      return withRef(tr(
        "Blender 建模时内存不足，请降低细节复杂度后重试",
        "Blender ran out of memory while building the model. Reduce complexity and retry.",
      ));
    }
    if (detail.exceptionType === "ModuleNotFoundError" || detail.exceptionType === "ImportError") {
      return withRef(
        detail.blockedModule
          ? tr(
              `脚本导入了未开放模块 ${detail.blockedModule}，请直接重试或调整描述`,
              `Script imported an unavailable module (${detail.blockedModule}). Please retry or adjust your prompt.`,
            )
          : detail.lineNumber
            ? tr(
                `Blender 脚本第 ${detail.lineNumber} 行导入了未开放模块，请重试或简化描述`,
                `Blender script line ${detail.lineNumber} imported an unavailable module. Please retry or simplify the prompt.`,
              )
            : tr(
                "Blender 脚本导入了未开放模块，请重试或简化描述",
                "Blender script imported an unavailable module. Please retry or simplify the prompt.",
              ),
      );
    }
    if (detail.exceptionType && detail.exceptionType !== "PermissionError") {
      return withRef(detail.lineNumber
        ? tr(
            `Blender 脚本第 ${detail.lineNumber} 行执行异常（${detail.exceptionType}），请重试或简化描述`,
            `Blender script failed on line ${detail.lineNumber} (${detail.exceptionType}). Please retry or simplify the prompt.`,
          )
        : tr(
            `Blender 脚本执行异常（${detail.exceptionType}），请重试或简化描述`,
            `Blender script failed (${detail.exceptionType}). Please retry or simplify the prompt.`,
          ));
    }
  }

  switch (code) {
    case "INVALID_LOCAL_3D_REQUEST":
      return withRef(tr("本地建模请求无效，请检查描述、参考图和当前项目后重试", "Invalid local 3D request. Check the prompt, reference and current project, then retry."));
    case "MODEL_TIMEOUT":
      return withRef(tr("对话模型生成脚本超时，请简化描述或换用更快的模型后重试", "The chat model timed out writing the script. Shorten the description or try a faster model."));
    case "LOCAL_3D_MODEL_FAILED":
      return withRef(tr("对话模型调用失败，请重试或切换模型", "Chat model request failed. Retry or switch models."));
    case "LOCAL_3D_CONNECTION_LOST":
      return withRef(tr("已失去与本地建模服务的连接，请重新打开项目后重试", "Lost connection to the local modeling service. Reopen the project and try again."));
    case "IMAGE_UNSUPPORTED":
      return withRef(tr("当前对话模型不支持图片输入，暂不可用参考图", "Active chat model does not support image input."));
    case "POLICY_BLOCKED":
      return withRef(tr("当前项目素材策略不允许此本地建模操作", "This local 3D action is restricted by the project's asset policy."));
    case "POLICY_CHANGED":
      return withRef(tr("项目素材策略已变更，本次本地建模任务已中止", "Project asset policy changed, so the local 3D job stopped."));
    case "SESSION_CHANGED":
      return withRef(tr("当前项目会话已切换，请在新会话中重新操作", "Project session changed. Retry in the active session."));
    case "CANDIDATE_EXPIRED":
      return withRef(tr("该预览模型已过期，请重新生成", "This preview has expired. Please generate a new one."));
    case "CANDIDATE_BUSY":
      return withRef(tr("当前预览正在处理中，请稍候再试", "This preview is currently busy. Please try again shortly."));
    case "CANDIDATE_HASH_MISMATCH":
    case "GLB_HASH_MISMATCH":
    case "LOCAL_3D_BUILD_MISMATCH":
      return withRef(tr("预览文件校验不一致，请重新生成后再保存", "Preview integrity check failed. Please regenerate before saving."));
    case "PATCH_BASE_CONFLICT":
      return withRef(tr("增量修改未能对齐原模型脚本，请重试或重新生成", "Incremental edit did not match the base model script. Retry or regenerate."));
    case "PARENT_CONFLICT":
    case "MISSING_RECIPE":
    case "UNTRUSTED_RECIPE":
    case "SOURCE_REF_EXPIRED":
      return withRef(tr("原模型配方已变更或不可追溯，请重新生成模型", "The base model recipe changed or is unavailable. Generate a new model."));
    case "INVALID_PARENT":
      return withRef(tr("增量微调需要与原模型保持相同类型且处于就绪状态", "Incremental refinement must match the original model's category and ready state."));
    case "PARAMS_ONLY_SOURCE":
      return withRef(tr("该模型仅支持参数微调，请通过参数面板调整或重新生成", "This model supports parameter adjustments only. Use the parameter controls or generate a new model."));
    case "NO_ORIGINAL_TARGET":
    case "ORIGINAL_HASH_MISMATCH":
      return withRef(tr("无法读取原版模型快照，原文件可能已变更", "Could not load the original model snapshot; the base file may have changed."));
    case "SLOT_PREVIEW_EXPIRED":
    case "INVALID_SLOT_PREVIEW_TOKEN":
      return withRef(tr("槽位替换校验已失效，请刷新预览或选择「保存为新模型」", "Slot replacement verification expired. Refresh the preview or Save as New Model."));
    case "SLOT_TARGET_CONFLICT":
      return withRef(tr("原槽位模型已被外部修改，已阻止覆盖，可选择「保存为新模型」", "The target slot model changed externally. Overwrite was blocked — you can Save as New Model."));
    case "UNDO_TOKEN_EXPIRED":
      return withRef(tr("该次替换的撤销记录已过期或已使用", "The undo record for this replacement has expired or was already used."));
    case "UNDO_TARGET_CONFLICT":
      return withRef(tr("当前模型在替换后又发生了改动，为避免覆盖最新修改已取消撤销", "The model was modified again after replacement. Undo was cancelled to avoid overwriting newer changes."));
    case "PREVIEW_NOT_ADOPTABLE":
      return withRef(tr("当前预览暂未通过可用性检查，请继续修改或放弃", "This preview did not pass readiness checks. Refine or discard it."));
    case "LOCAL_3D_BUSY":
      return withRef(tr("本地建模队列已满（最多 1 个构建 + 1 个排队），请稍候或先取消已有任务", "Local Blender queue is full (max 1 active + 1 queued). Wait or cancel a task first."));
    case "PROJECT_BUSY":
      return withRef(tr("项目正忙（正在保存或同步中），已保留当前预览，请稍后再点击保存", "Project is busy with another save or sync. Your preview is preserved — click Save again shortly."));
    case "LOCAL_3D_CAS_CONFLICT":
      return withRef(tr("项目版本已更新，已保留当前预览，可选择「保存为新模型」", "Project version changed. Your preview is preserved — you can Save as New Model."));
    case "IDEMPOTENCY_CONFLICT":
      return withRef(tr("重复提交冲突，请重试", "Duplicate submission conflict. Please retry."));
    case "INVALID_REFERENCE":
    case "REFERENCE_CONFLICT":
      return withRef(tr("参考图无法读取或已变更，请重新选择参考图", "Reference image could not be read or has changed. Pick the reference image again."));
    case "NO_BLENDER":
      return formatLocal3dReasonCode("no_blender");
    case "NO_GLTF_EXPORTER":
      return formatLocal3dReasonCode("no_gltf_exporter");
    case "SANDBOX_UNSUPPORTED":
      return formatLocal3dReasonCode("sandbox_unsupported");
    case "SANDBOX_UNVERIFIED":
      return formatLocal3dReasonCode("sandbox_unverified");
    case "NO_CHAT_MODEL":
      return formatLocal3dReasonCode("no_chat_model");
    case "PROBING":
      return formatLocal3dReasonCode("probing");
    case "INVALID_JSON":
      return withRef(tr("AI 输出格式异常（非有效 JSON），请重试或切换模型", "AI output format was invalid (not valid JSON). Please retry or switch models."));
    case "INVALID_RECIPE":
    case "INVALID_EDIT":
      return withRef(tr("AI 生成的模型配方不合法，请重试或调整描述", "AI produced an invalid model recipe. Please retry or adjust your description."));
    case "MISSING_EDITABLE_PARTS":
      return withRef(tr("AI 生成的脚本缺少必需的模型结构或参数定义，请重试", "AI script is missing required part functions or parameters. Please retry."));
    case "RESPONSE_LIMIT":
      return withRef(tr("模型响应或脚本超过 1 MiB，请分部件生成", "The response or script exceeded 1 MiB. Generate parts separately."));
    case "REPEATED_OUTPUT":
      return withRef(tr("对话模型连续返回重复脚本，请换一种描述后重试", "The chat model repeated the same script output. Rephrase your prompt and retry."));
    case "MODEL_FAILED":
      return withRef(tr("当前对话模型未能产出有效的 Blender 建模脚本，请换一种描述重试", "The active chat model could not produce a valid Blender script. Rephrase and retry."));
    case "SCRIPT_SECURITY_REJECTED":
      return withRef(tr("生成的脚本未通过安全沙箱检查，请调整描述后重试", "Generated script did not pass sandbox security checks. Adjust your description and retry."));
    case "SANDBOX_REJECTED":
    case "SANDBOX_VIOLATION":
    case "OUTPUT_SCAN_REJECTED":
      return withRef(tr("生成的脚本或导出产物被本地安全策略拦截，请调整描述后重试", "Generated script or output was blocked by local security policy. Adjust your description and retry."));
    case "MAX_OUTPUT_BYTES_EXCEEDED":
      return withRef(tr("导出模型文件总量超过 64 MiB 上限，请简化细节后重试", "Exported model files exceeded the 64 MiB limit. Simplify details and retry."));
    case "MISSING_RAW_GLB":
      return withRef(tr("Blender 未产出可导出的模型文件，请补充结构描述后重试", "Blender did not produce an exportable model file. Add structural detail and retry."));
    case "MISSING_UV":
      return withRef(tr("导出模型缺少 UV 坐标，无法完成贴图烘焙", "Exported model is missing UV coordinates for texture baking."));
    case "MISSING_PRESERVED_NODE":
      return withRef(tr("模型优化时丢失了必需部件节点，请重试", "Required part nodes were lost during model optimization. Please retry."));
    case "BLENDER_TIMEOUT":
    case "BLENDER_IN_PROGRESS_TIMEOUT":
      return withRef(tr("本地 Blender 执行构建超时，请简化模型细节后重试", "Local Blender execution timed out. Simplify model detail and retry."));
    case "TIMEOUT":
      return withRef(tr("本地建模总耗时超出限制，请简化描述后重试", "Local modeling exceeded the overall time budget. Simplify the description and retry."));
    case "BLENDER_SCRIPT_REPAIR_EXHAUSTED":
      return withRef(tr("Blender 脚本多次自动修复后仍执行失败，请简化描述或换用其他模型重试", "Blender script still failed after automatic repairs. Simplify the prompt or try another model."));
    case "EMPTY_GEOMETRY":
    case "INVALID_LOD":
    case "UNCHANGED_OUTPUT":
      return withRef(tr("本次构建未产出有效的模型变化，请补充细节后重试", "This build did not produce a valid geometry update. Add more detail and retry."));
    case "UNKNOWN_PARAMETER":
    case "INVALID_PARAMETER":
      return withRef(tr("参数值超出允许范围，请还原参数后重试", "Parameter value is out of range. Reset parameters and retry."));
    case "UNKNOWN_JOB":
    case "NOT_READY":
    case "MISSING_PROJECT":
      return withRef(tr("任务状态已失效，请重新生成", "Task state is no longer active. Please generate again."));
    case "BLENDER_FAILED":
    case "BLENDER_EXIT_NONZERO":
    case "BLENDER_RUNNER_ERROR":
    case "LOCAL_3D_FAILED":
    default: {
      if (detail?.stage) {
        const stageLabel = formatLocal3dFailureStage(detail.stage);
        if (detail.diagnosticId && DIAGNOSTIC_ID_RE.test(detail.diagnosticId)) {
          return tr(
            `本地 Blender 建模在${stageLabel}中断（诊断号 ${detail.diagnosticId}），请调整描述或稍后重试`,
            `Local Blender modeling stopped during ${stageLabel} (ref ${detail.diagnosticId}). Adjust your description or retry.`,
          );
        }
        return tr(
          `本地 Blender 建模在${stageLabel}中断，请调整描述或稍后重试`,
          `Local Blender modeling stopped during ${stageLabel}. Adjust your description or retry.`,
        );
      }
      if (code === "BLENDER_FAILED" || code === "BLENDER_EXIT_NONZERO" || code === "BLENDER_RUNNER_ERROR") {
        return withRef(tr(
          "Blender 本地构建执行失败，请调整描述或重试",
          "Local Blender execution failed. Adjust your description or retry.",
        ));
      }
      return withRef(tr(
        "本地 Blender 建模未完成，请调整描述或稍后重试",
        "Local Blender build could not complete. Adjust your prompt or try again.",
      ));
    }
  }
}

export function formatLocal3dUnadoptableReason(
  candidate: Pick<Local3dCandidate, "category" | "stats" | "adoptable">,
): string {
  if (candidate.adoptable) return "";
  if (candidate.category === "character" && candidate.stats?.pose && candidate.stats.pose !== "t-pose") {
    return tr(
      "未通过检查：角色姿态未满足标准站姿，请继续修改或放弃",
      "Not adoptable: character pose did not meet standard T-pose. Refine or discard.",
    );
  }
  const issues = candidate.stats?.intake?.issues ?? [];
  if (issues.length > 0) {
    const map: Record<string, readonly [string, string]> = {
      "not-self-contained": ["包含外部引用", "not self-contained"],
      "no-drawable-geometry": ["没有可渲染网格", "no drawable geometry"],
      "triangle-budget": ["三角面数超出预算", "triangle count over budget"],
      "byte-budget": ["文件体积超出预算", "file size over budget"],
      "texture-dimension-budget": ["贴图尺寸超出预算", "texture dimensions over budget"],
      "missing-humanoid-rig": ["缺少人形骨架结构", "missing humanoid structure"],
      "missing-independent-wheels": ["缺少独立车轮节点", "missing independent wheels"],
      "unverified-compressed-geometry": ["包含未验证的压缩网格", "unverified compressed mesh"],
      "invalid-skinning": ["骨骼权重异常", "invalid skinning weights"],
      "unsupported-skinning-influences": ["单顶点骨骼权重过多", "too many bone weights per vertex"],
    };
    const labels = issues.slice(0, 2).map((issue) => {
      const pair = map[issue];
      return pair ? tr(pair[0], pair[1]) : tr("模型规范检查未通过", "readiness check failed");
    });
    return tr(
      `暂不可保存：${labels.join("、")}，请继续修改或放弃`,
      `Not adoptable (${labels.join(", ")}). Refine or discard.`,
    );
  }
  const mesh = candidate.stats?.mesh;
  if (
    mesh &&
    (mesh.zeroAreaFaces > 0 ||
      mesh.invalidNormals > 0 ||
      mesh.mirroredPrimitives > 0 ||
      mesh.inconsistentEdges > 0 ||
      mesh.inwardClosedComponents > 0)
  ) {
    return tr(
      "网格质量检查未通过，请继续修改或放弃",
      "Mesh quality check failed. Refine or discard.",
    );
  }
  return tr(
    "当前预览暂不可保存，请继续修改或放弃",
    "Preview is not adoptable yet. Refine or discard.",
  );
}

export function formatLocal3dStatsSummary(
  stats: Local3dStats | undefined,
  before?: Local3dStats | undefined,
): string {
  if (!stats) return "";
  const locale = getActiveWorkbenchLocale();
  const tris = stats.intake.actual.triangles;
  const mats = stats.materials;
  if (before) {
    const prevTris = before.intake.actual.triangles;
    const delta = tris - prevTris;
    const deltaStr = delta === 0 ? "±0" : delta > 0 ? `+${delta.toLocaleString(locale)}` : delta.toLocaleString(locale);
    return tr(
      `${tris.toLocaleString("zh-CN")} 面（${deltaStr}） · ${mats} 材质`,
      `${tris.toLocaleString(locale)} tris (${deltaStr}) · ${mats} mats`,
    );
  }
  return tr(
    `${tris.toLocaleString("zh-CN")} 面 · ${mats} 材质`,
    `${tris.toLocaleString(locale)} tris · ${mats} mats`,
  );
}

export function formatLocal3dParamLabel(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function computeLocal3dSliderPct(value: number, min: number, max: number): string {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return "0%";
  }
  const clamped = Math.max(min, Math.min(max, value));
  const pct = ((clamped - min) / (max - min)) * 100;
  return `${pct.toFixed(1)}%`;
}

export function formatStudio3dIntentHint(intent: Resolved3dAssetIntent): string | null {
  if (!intent.needsUserNotice && !intent.isManualOverride) return null;
  if (intent.structure === "articulated-wheels") {
    return intent.isManualOverride
      ? tr("按载具生成（独立车轮 · 手动）", "Generating as Vehicle (separate wheels · Manual)")
      : tr("按载具生成（独立车轮）", "Generating as Vehicle (separate wheels)");
  }
  if (intent.structure === "humanoid-tpose") {
    return intent.isManualOverride
      ? tr("按角色生成（T-Pose · 手动）", "Generating as Character (T-Pose · Manual)")
      : tr("按角色生成（T-Pose）", "Generating as Character (T-Pose)");
  }
  return tr("按道具生成（手动）", "Generating as Prop (Manual)");
}

export function formatLocal3dSlotPreviewIssues(issues: readonly Local3dSlotPreviewIssue[]): string {
  if (issues.length === 0) return "";
  const map: Record<Local3dSlotPreviewIssue, readonly [string, string]> = {
    slot_not_found: ["未找到对应游戏槽位", "target slot not found"],
    slot_path_shared: ["该文件被多个槽位共用", "model file is shared by multiple slots"],
    root_target_mismatch: ["候选与原槽位目标不一致", "candidate does not match target slot"],
    root_hash_mismatch: ["原槽位文件已发生变更", "original slot file changed"],
    source_rev_mismatch: ["项目版本已更新", "project version changed"],
    candidate_not_ready: ["预览尚未就绪", "preview is not ready"],
    missing_independent_wheels: ["缺少独立车轮节点", "missing separate wheel nodes"],
    missing_humanoid_rig: ["缺少原槽位所需的人形骨骼", "missing required humanoid rig"],
    pose_not_t_pose: ["角色姿态未满足 T-Pose", "character pose is not T-Pose"],
    missing_required_animations: ["缺少原槽位所需的动画", "missing required slot animations"],
    bounds_aspect_mismatch: ["比例或边界与原槽位差异过大", "proportions differ too much from slot bounds"],
    grounding_mismatch: ["模型未正确接地", "model is not grounded"],
    triangle_budget: ["面数超出槽位预算", "triangle count exceeds slot budget"],
    byte_budget: ["体积超出槽位预算", "file size exceeds slot budget"],
    intake_not_eligible: ["未通过槽位准入检查", "failed slot readiness checks"],
    policy_blocked: ["项目素材策略禁止替换此槽位", "blocked by project asset policy"],
  };
  const labels = issues.slice(0, 2).map((issue) => {
    const pair = map[issue];
    return pair ? tr(pair[0], pair[1]) : tr("槽位适配未通过", "slot fit check failed");
  });
  return tr(
    `暂不可直接替换原槽位（${labels.join("、")}），可另存为新模型`,
    `Cannot replace the current slot (${labels.join(", ")}) — save as a new model instead`,
  );
}

export function formatLocal3dSlotPreviewSummary(preview: Local3dSlotPreviewResult): string {
  const parts: string[] = [];
  if (preview.metrics.scaleRatio) {
    const avgScale =
      (preview.metrics.scaleRatio[0] + preview.metrics.scaleRatio[1] + preview.metrics.scaleRatio[2]) / 3;
    if (Number.isFinite(avgScale) && avgScale > 0) {
      parts.push(tr(`比例 ${avgScale.toFixed(2)}×`, `Scale ${avgScale.toFixed(2)}×`));
    }
  }
  if (preview.metrics.afterGrounded) {
    parts.push(tr("已接地", "Grounded"));
  }
  if (typeof preview.metrics.wheelNodesAfter === "number" && preview.metrics.wheelNodesAfter > 0) {
    parts.push(tr(`${preview.metrics.wheelNodesAfter} 车轮`, `${preview.metrics.wheelNodesAfter} wheels`));
  }
  return parts.join(" · ");
}

export function formatLocal3dPreviewHeadSubtitle(
  _category: Ai3dCategoryPreset,
  compareMode: boolean | "none" | "original" | "previous" = false,
): string {
  const mode = compareMode === true ? "previous" : compareMode === false ? "none" : compareMode;
  if (mode === "original") {
    return tr("由 Blender 生成 · 正在对比原版", "Built with Blender · Viewing original");
  }
  if (mode === "previous") {
    return tr("由 Blender 生成 · 正在对比上一版", "Built with Blender · Viewing previous");
  }
  return tr("由 Blender 生成", "Built with Blender");
}

export function shouldAcceptLocal3dProgress(
  current: Local3dProgressKey,
  event: Local3dProgress,
): boolean {
  return (
    event.projectId === current.projectId &&
    event.sessionId === current.sessionId &&
    event.jobId === current.jobId &&
    event.candidateId === current.candidateId &&
    event.sequence > current.lastSequence
  );
}

export function collectChangedLocal3dParams(
  base: Local3dParams,
  draft: Readonly<Record<string, number | string | boolean>>,
): Record<string, number | string | boolean> | null {
  const overrides: Record<string, number | string | boolean> = {};
  for (const [key, spec] of Object.entries(base)) {
    const next = draft[key];
    if (next === undefined) continue;
    if (spec.type === "number") {
      if (typeof next !== "number" || !Number.isFinite(next)) continue;
      const clamped = Math.max(spec.min, Math.min(spec.max, next));
      if (Math.abs(clamped - spec.value) > 1e-6) {
        overrides[key] = clamped;
      }
    } else if (spec.type === "color") {
      if (typeof next !== "string") continue;
      const normalized = next.trim().toLowerCase();
      if (HEX_COLOR_RE.test(normalized) && normalized !== spec.value.toLowerCase()) {
        overrides[key] = normalized;
      }
    } else if (spec.type === "boolean") {
      if (typeof next === "boolean" && next !== spec.value) {
        overrides[key] = next;
      }
    }
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

export interface BuildLocal3dStartRequestParams {
  readonly projectId: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly category: Ai3dCategoryPreset;
  readonly prompt?: string;
  readonly editTarget?: Local3dEditTarget | null;
  readonly editInstruction?: string;
  readonly paramOverrides?: Record<string, number | string | boolean>;
  readonly referenceImage?: Ai3dReferenceImageSelection | null;
  readonly supportsInlineImages: boolean;
  readonly slotContext?: { readonly slotId: string } | null;
}

export type BuildLocal3dStartResult =
  | { readonly ok: true; readonly request: StartLocal3dRequest }
  | { readonly ok: false; readonly reasonCode: string; readonly message: string };

export function buildLocal3dStartRequest(
  params: BuildLocal3dStartRequestParams,
): BuildLocal3dStartResult {
  if (params.slotContext && !Local3dSlotIdSchema.safeParse(params.slotContext.slotId).success) {
    return { ok: false, reasonCode: "INVALID_LOCAL_3D_REQUEST",
      message: tr("槽位 ID 无效，请重新选择槽位", "Invalid slot ID. Select the slot again.") };
  }
  const hasParams = Boolean(params.paramOverrides && Object.keys(params.paramOverrides).length > 0);
  const trimmedEdit = (params.editInstruction ?? "").trim();
  const trimmedPrompt = (params.prompt ?? "").trim();
  const isEdit = Boolean(params.editTarget);

  if (isEdit && hasParams && trimmedEdit) {
    return {
      ok: false,
      reasonCode: "INVALID_EDIT_MODE",
      message: tr("不能同时提交文字微调与参数重跑", "Cannot submit both text refinement and parameter overrides together."),
    };
  }

  let referencePayload: StartLocal3dRequest["referenceImage"] | undefined;
  // Strictly NEVER send referenceImage on zero-model paramOverrides rebuilds.
  if (!hasParams && params.referenceImage) {
    if (!params.supportsInlineImages) {
      return {
        ok: false,
        reasonCode: "IMAGE_UNSUPPORTED",
        message: tr(
          "当前对话模型不支持图片输入，请先清除参考图或切换支持视觉的对话模型",
          "Active chat model does not support image input. Clear the reference image or switch to a vision-capable model.",
        ),
      };
    }
    if (params.referenceImage.workspaceRelPath) {
      const normalized = params.referenceImage.workspaceRelPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
      if (!SNAPSHOT_IMAGE_RE.test(normalized)) {
        return {
          ok: false,
          reasonCode: "INVALID_REFERENCE",
          message: formatLocal3dError("INVALID_REFERENCE"),
        };
      }
      referencePayload = { workspaceRelPath: normalized };
    } else if (params.referenceImage.sourceFilePath) {
      if (!LOCAL_IMAGE_EXT_RE.test(params.referenceImage.sourceFilePath)) {
        return {
          ok: false,
          reasonCode: "INVALID_REFERENCE",
          message: formatLocal3dError("INVALID_REFERENCE"),
        };
      }
      referencePayload = { sourceFilePath: params.referenceImage.sourceFilePath };
    } else if (params.referenceImage.dataUrl) {
      const trimmedDataUrl = params.referenceImage.dataUrl.trim();
      if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(trimmedDataUrl)) {
        return {
          ok: false,
          reasonCode: "INVALID_REFERENCE",
          message: formatLocal3dError("INVALID_REFERENCE"),
        };
      }
      referencePayload = { dataUrl: trimmedDataUrl };
    } else {
      return {
        ok: false,
        reasonCode: "INVALID_REFERENCE",
        message: tr(
          "本地建模需使用项目内图片或通过「本地选图」重新授权选择参考图",
          "Local Blender requires a project image or a newly selected local image file.",
        ),
      };
    }
  }

  if (isEdit && params.editTarget) {
    if (params.editTarget.kind === "source-ref" && params.editTarget.editKind === "params_only" && !hasParams) {
      return {
        ok: false,
        reasonCode: "PARAMS_ONLY_SOURCE",
        message: formatLocal3dError("PARAMS_ONLY_SOURCE"),
      };
    }
    if (!hasParams && !trimmedEdit) {
      return {
        ok: false,
        reasonCode: "EMPTY_EDIT",
        message: tr("请输入要修改的内容", "Enter what you would like to change first."),
      };
    }
    if (trimmedEdit.length > LOCAL_3D_EDIT_MAX_CHARS) {
      return {
        ok: false,
        reasonCode: "EDIT_TOO_LONG",
        message: tr(
          `修改说明不能超过 ${LOCAL_3D_EDIT_MAX_CHARS} 个字符`,
          `Refinement instruction cannot exceed ${LOCAL_3D_EDIT_MAX_CHARS} characters.`,
        ),
      };
    }
    const parentField =
      params.editTarget.kind === "candidate"
        ? { parentCandidateId: params.editTarget.candidateId }
        : params.editTarget.kind === "source-ref"
          ? { parentSourceRef: params.editTarget.sourceRef }
          : { parentAssetRelPath: params.editTarget.assetRelPath };
    const req: StartLocal3dRequest = {
      projectId: params.projectId,
      sessionId: params.sessionId,
      idempotencyKey: params.idempotencyKey,
      category:
        params.editTarget.kind === "candidate" || params.editTarget.kind === "source-ref"
          ? params.editTarget.category
          : (params.editTarget.category ?? params.category),
      prompt: "",
      ...parentField,
      ...(hasParams ? { paramOverrides: params.paramOverrides } : { editInstruction: trimmedEdit }),
      ...(referencePayload ? { referenceImage: referencePayload } : {}),
      ...(params.slotContext ? { slotContext: { slotId: params.slotContext.slotId } } : {}),
    };
    return { ok: true, request: req };
  }

  if (!trimmedPrompt && !referencePayload) {
    return {
      ok: false,
      reasonCode: "EMPTY_PROMPT",
      message: tr("请先输入 3D 模型描述，或选择一张参考图", "Describe the 3D model or pick a reference image first."),
    };
  }
  if (trimmedPrompt.length > LOCAL_3D_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      reasonCode: "PROMPT_TOO_LONG",
      message: tr(
        `模型描述不能超过 ${LOCAL_3D_PROMPT_MAX_CHARS} 个字符`,
        `Prompt cannot exceed ${LOCAL_3D_PROMPT_MAX_CHARS} characters.`,
      ),
    };
  }

  const req: StartLocal3dRequest = {
    projectId: params.projectId,
    sessionId: params.sessionId,
    idempotencyKey: params.idempotencyKey,
    category: params.category,
    prompt: trimmedPrompt,
    ...(referencePayload ? { referenceImage: referencePayload } : {}),
    ...(params.slotContext ? { slotContext: { slotId: params.slotContext.slotId } } : {}),
  };
  return { ok: true, request: req };
}

export function buildLocal3dAdoptRequest(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly candidate: Pick<Local3dCandidate, "candidateId" | "category" | "expectedRevision" | "expectedCasVersion">;
  readonly writeToken: string;
  readonly latestBaseline?: { readonly revision: number; readonly casVersion: number };
  readonly saveAsNew?: boolean;
  readonly saveAsStatic?: boolean;
  readonly disposition?: AdoptLocal3dDisposition;
  readonly slotId?: string;
  readonly previewToken?: string;
}): AdoptLocal3dRequest {
  const isReplace = params.disposition === "replace_slot";
  const expectedRevision = !isReplace && params.saveAsNew && params.latestBaseline
    ? params.latestBaseline.revision
    : params.candidate.expectedRevision;
  const expectedCasVersion = !isReplace && params.saveAsNew && params.latestBaseline
    ? params.latestBaseline.casVersion
    : params.candidate.expectedCasVersion;
  return {
    projectId: params.projectId,
    sessionId: params.sessionId,
    candidateId: params.candidate.candidateId,
    expectedRevision,
    expectedCasVersion,
    category: params.candidate.category,
    writeToken: params.writeToken,
    ...(isReplace
      ? {
          disposition: "replace_slot" as const,
          ...(params.slotId ? { slotId: params.slotId } : {}),
          ...(params.previewToken ? { previewToken: params.previewToken } : {}),
        }
      : {
          ...(params.disposition ? { disposition: params.disposition } : {}),
          ...(params.saveAsNew ? { saveAsNew: true } : {}),
          ...(params.saveAsStatic ? { saveAsStatic: true } : {}),
        }),
  };
}

export function createLocal3dBlobUrlManager(): Local3dBlobUrlManager {
  const activeUrls = new Set<string>();

  function revoke(url: string | null | undefined): void {
    if (!url || !url.startsWith("blob:")) return;
    activeUrls.delete(url);
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked URLs.
      }
    }
  }

  function createFromBase64(glbBase64: string): { readonly bytes: Uint8Array; readonly blobUrl: string } {
    const bytes = decodeBase64ToBytes(glbBase64);
    if (
      typeof Blob !== "undefined" &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      const exactBuffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(exactBuffer).set(bytes);
      const blob = new Blob([exactBuffer], { type: "model/gltf-binary" });
      const blobUrl = URL.createObjectURL(blob);
      activeUrls.add(blobUrl);
      return { bytes, blobUrl };
    }
    return { bytes, blobUrl: `data:model/gltf-binary;base64,${glbBase64}` };
  }

  function revokeAll(): void {
    for (const url of [...activeUrls]) {
      revoke(url);
    }
  }

  return {
    createFromBase64,
    revoke,
    revokeAll,
    activeCount: () => activeUrls.size,
  };
}

interface TrackedLocal3dJob {
  jobId: string;
  startedAt: number;
  reading?: boolean;
  candidateId: string;
  projectId: string;
  sessionId: string;
  category: Ai3dCategoryPreset;
  label: string;
  queued: boolean;
  stage: Local3dProgress["stage"];
  lastSequence: number;
  cancelling: boolean;
  slotContext?: { slotId: string; label: string } | null;
  launchedViewedKey: string | null;
  originWorkspaceRelPath: string | null;
  parentCandidateId: string | null;
  submittedPrompt: string;
}

interface ActivePreviewState {
  candidate: Local3dCandidate;
  title: string;
  blobUrl: string;
  bytes: Uint8Array;
  viewerLoaded: boolean;
  viewerError: string | null;
  adopting: boolean;
  adopted: boolean;
  workspaceSyncPending: boolean;
  adoptNotice: string | null;
  adoptConflict: {
    latestRevision: number;
    latestCasVersion: number;
    slotBlocked: boolean;
  } | null;
  slotContext: { slotId: string; label: string } | null;
  compareMode: "none" | "original" | "previous";
  beforeBlobUrl: string | null;
  beforeBytes: Uint8Array | null;
  beforeLoading: boolean;
  originalBlobUrl: string | null;
  originalBytes: Uint8Array | null;
  originalStats?: Local3dStats;
  originalLoading: boolean;
  slotPreview: Local3dSlotPreviewResult | null;
  slotPreviewLoading: boolean;
  slotPreviewError: string | null;
  paramDraft: Record<string, number | string | boolean>;
  originWorkspaceRelPath: string | null;
  supersedesCandidateId: string | null;
}

interface ActiveSlotUndoNotice {
  readonly undoToken: string;
  readonly slotId: string;
  readonly title: string;
  readonly relPath: string;
  readonly projectId: string;
  readonly sessionId: string;
  undoing: boolean;
}

function buildInitialParamDraft(params: Local3dParams | undefined): Record<string, number | string | boolean> {
  if (!params) return {};
  const draft: Record<string, number | string | boolean> = {};
  for (const [key, spec] of Object.entries(params)) {
    draft[key] = spec.value;
  }
  return draft;
}

function smartNumberStep(min: number, max: number): number {
  const span = Math.abs(max - min);
  if (span <= 0.1) return 0.001;
  if (span <= 2) return 0.01;
  if (span <= 20) return 0.1;
  if (span <= 200) return 1;
  return Math.max(1, Math.round(span / 100));
}

function isTerminalStage(stage: Local3dProgress["stage"]): boolean {
  return stage === "preview_ready" || stage === "failed" || stage === "cancelled";
}

function makeFreshLocal3dToken(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `l3d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function editTargetKey(target: Local3dEditTarget): string {
  if (target.kind === "candidate") return `cand:${target.candidateId}`;
  return `asset:${target.assetRelPath}`;
}

function buildMonochromeIconSvg(kind: "cube" | "cloud" | "alert"): SVGSVGElement | HTMLElement {
  const ns = "http://www.w3.org/2000/svg";
  if (typeof document.createElementNS !== "function") {
    const fallback = document.createElement("span");
    fallback.className = `studio3d-icon-glyph is-${kind}`;
    return fallback;
  }
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.35");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (kind === "cube") {
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M8 1.8 13.5 5v6L8 14.2 2.5 11V5L8 1.8Z");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M8 8.2V14M8 8.2 13.4 5M8 8.2 2.6 5");
    svg.append(p1, p2);
  } else if (kind === "cloud") {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", "M4.5 12.2h7.3a2.7 2.7 0 0 0 .4-5.37 3.7 3.7 0 0 0-7.14-.9A2.6 2.6 0 0 0 4.5 12.2Z");
    svg.append(p);
  } else {
    const tri = document.createElementNS(ns, "path");
    tri.setAttribute("d", "M8 2.2 14.2 13H1.8L8 2.2Z");
    const line = document.createElementNS(ns, "path");
    line.setAttribute("d", "M8 6.2v3.3");
    const mark = document.createElementNS(ns, "path");
    mark.setAttribute("d", "M8 11.4v.3");
    svg.append(tri, line, mark);
  }
  return svg;
}

export function createLocal3dWorkshopController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  hooks: Local3dWorkshopHooks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState } = state;

  const blobUrls = createLocal3dBlobUrlManager();
  const savedAssetCategories = new Map<string, Ai3dCategoryPreset>();
  const activeJobs = new Map<string, TrackedLocal3dJob>();
  const earlyEventBuffer: Local3dProgress[] = [];

  // ---- 4 Strictly Isolated State Slices ----
  // 1. viewedAsset: currently inspected model on the 3D stage
  let viewedAsset: ViewedStudio3dAsset | null = null;
  // 2. intentState: explicit Create vs Refine(target) intent
  let intentState: Studio3dIntentState = { mode: "create" };
  // 3. candidatesById: unsaved local previews keyed by candidateId (never clobbering siblings)
  const candidatesById = new Map<string, ActivePreviewState>();
  let activeCandidateId: string | null = null;
  // 4. preferredCreateEngine: personal Create-mode preference (never mutated by Refine lock)
  let preferredCreateEngine: Studio3dEngineId | null = readStudio3dEnginePreference(
    typeof window !== "undefined" ? window.localStorage : null,
  );

  // Never send an existing draft to a replacement engine without an explicit choice.
  let presentedEngine: string | null = null;
  let setupHintRequested = false;

  // Per-intent drafts & honest guardrails
  let createDraft = "";
  const refineDrafts = new Map<string, string>();
  let pendingSwitchOffer: Local3dEditTarget | null = null;
  let boundaryNoticeTarget: { readonly title: string; readonly relPath: string; readonly reasonCode?: ModelSourceReasonCode } | null = null;
  let pendingReferentialGuard: Studio3dReferentialGuardState | null = null;
  let confirmedReferentialBypass: { readonly prompt: string; readonly viewedKey: string } | null = null;
  let explicitFaultNotice: { readonly reasonCode: Local3dCapabilities["reasonCode"] } | null = null;
  let dismissedRemoteLocalityKey: string | null = null;

  // Wave 2: Auto-intent, resolveModelSource race guard, source-ref params, and slot-replace undo bar
  let localIntentOverride: Model3dIntentManualOverride = localState.ai3dIntentOverride ?? "auto";
  let cachedCreateIntent: Resolved3dAssetIntent | null = null;
  let intentDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let modelSourceResolveSeq = 0;
  let sourceParamDraft: Record<string, number | string | boolean> = {};
  let activeUndoNotice: ActiveSlotUndoNotice | null = null;

  let localCaps: Local3dCapabilities | null = null;
  let localProbing = false;
  let hasCompletedFirstProbe = false;
  let lastProbeAtMs = 0;
  let probeSeq = 0;
  let reprobeTimer: ReturnType<typeof setTimeout> | null = null;
  let reprobeRetries = 0;
  let sessionGeneration = 0;
  let pendingStart: { label: string } | null = null;
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeProgress: (() => void) | null = null;
  let lastRenderedParamCandidateId: string | null = null;
  let lastRenderedParamLocale: string | null = null;
  let eventsBound = false;

  const getById = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    typeof document !== "undefined" && typeof document.getElementById === "function"
      ? (document.getElementById(id) as T | null)
      : null;

  function getPreviewState(): ActivePreviewState | null {
    if (!activeCandidateId) return null;
    return candidatesById.get(activeCandidateId) ?? null;
  }

  function getEditTarget(): Local3dEditTarget | null {
    return intentState.mode === "refine" ? intentState.target : null;
  }

  function isSupported(): boolean {
    return (
      typeof desktop.getLocal3dCapabilities === "function" &&
      typeof desktop.startLocal3d === "function" &&
      typeof desktop.readLocal3d === "function"
    );
  }

  function loadSavedAssetCategories(): void {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem(LOCAL_3D_SAVED_CATEGORY_STORAGE_KEY) : null;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (v === "prop" || v === "character" || v === "vehicle") {
            savedAssetCategories.set(k, v);
          }
        }
      }
    } catch {
      // Ignore malformed cache entries.
    }
    try {
      const seen = typeof window !== "undefined" ? window.localStorage.getItem(LOCAL_3D_REMOTE_NOTICE_STORAGE_KEY) : null;
      if (seen) dismissedRemoteLocalityKey = seen;
    } catch {
      // Ignore restricted storage.
    }
  }

  function rememberSavedAssetCategory(projectId: string, relPath: string, category: Ai3dCategoryPreset): void {
    const key = `${projectId}:${relPath}`;
    savedAssetCategories.set(key, category);
    try {
      if (typeof window === "undefined") return;
      const entries = [...savedAssetCategories.entries()].slice(-48);
      window.localStorage.setItem(LOCAL_3D_SAVED_CATEGORY_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      // Ignore storage failures.
    }
  }

  function markRemoteLocalitySeen(modelKey: string): void {
    dismissedRemoteLocalityKey = modelKey;
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(LOCAL_3D_REMOTE_NOTICE_STORAGE_KEY, modelKey);
      }
    } catch {
      // Ignore storage failures.
    }
  }

  loadSavedAssetCategories();

  function getCreateRoute(): Studio3dEngineRouteResult {
    const cloudCaps = hooks.getCloudCapabilities();
    return resolveStudio3dEngineRoute({
      manualPreference: preferredCreateEngine,
      cloudAvailable: Boolean(cloudCaps.model3dAvailable),
      localSupported: isSupported(),
      localCaps,
      localProbing: localProbing || (!hasCompletedFirstProbe && isSupported()),
    });
  }

  function getRoute(): Studio3dEngineRouteResult {
    const createRoute = getCreateRoute();
    if (intentState.mode === "refine" && isSupported()) {
      return {
        ...createRoute,
        activeEngine: "local",
        showUnconfiguredGuide: false,
      };
    }
    return createRoute;
  }

  function engineKey(route: Studio3dEngineRouteResult): string {
    if (route.activeEngine === "local") return "local";
    const model = resolveDefaultTextured3dModel(hooks.getCloudCapabilities());
    return JSON.stringify(["cloud", model?.providerId, model?.modelId]);
  }

  function dockAction(route = getRoute()): Studio3dDockAction {
    if (intentState.mode === "refine" || pendingStart) return "generate";
    if (route.bothUnavailable) return "setup";
    if (route.activeEngine === "local" && route.isProbing) return "checking";
    if (presentedEngine && presentedEngine !== engineKey(route)) return "choose";
    return "generate";
  }

  function showBlockedSubmit(): void {
    setupHintRequested = true;
    render();
    hooks.syncAi3dPromptLimit();
  }

  function getActiveEngine(): Studio3dEngineId {
    return getRoute().activeEngine;
  }

  function isLocalEngineActive(): boolean {
    return isSupported() && getActiveEngine() === "local";
  }

  function resolveCloudProviderShortName(cloudCaps: MediaCapabilitiesStatus): string {
    const textured3d = resolveDefaultTextured3dModel(cloudCaps);
    if (textured3d) {
      if (textured3d.providerId === "voxa3d" || textured3d.protocol === "voxa-3d-mcp") {
        return "Voxa3D";
      }
      return formatCompact3dProviderLabel(textured3d.providerName, textured3d.displayName);
    }
    return "Voxa3D";
  }

  function hasUnsentDraft(): boolean {
    return dom.ai3dPromptInput.value.trim().length > 0 || hooks.getSelectedReferenceImage() !== null;
  }

  function stashCurrentDraft(): void {
    const val = dom.ai3dPromptInput.value;
    if (intentState.mode === "create") {
      createDraft = val;
    } else {
      refineDrafts.set(editTargetKey(intentState.target), val);
    }
  }

  function clearIntentDebounceTimer(): void {
    if (intentDebounceTimer !== null) {
      clearTimeout(intentDebounceTimer);
      intentDebounceTimer = null;
    }
  }

  function getActiveIntentOverride(): Model3dIntentManualOverride {
    return hooks.getIntentOverride?.() ?? localIntentOverride;
  }

  function resolveCurrentCreateIntent(promptOverride?: string): Resolved3dAssetIntent {
    if (hooks.getResolvedIntent) {
      const resolved = hooks.getResolvedIntent(promptOverride);
      cachedCreateIntent = resolved;
      return resolved;
    }
    const rawPrompt = (promptOverride ?? dom.ai3dPromptInput?.value ?? "").trim();
    const slot = hooks.getActiveSlotContext();
    const resolved = resolve3dAssetIntent({
      prompt: rawPrompt,
      hasReferenceImage: Boolean(hooks.getSelectedReferenceImage()),
      ...(slot ? { slotRole: slot.slotId } : {}),
      manualOverride: getActiveIntentOverride(),
    });
    cachedCreateIntent = resolved;
    localState.ai3dCategory = resolved.mappedCategory;
    return resolved;
  }

  function flushIntentInference(promptOverride?: string): Resolved3dAssetIntent {
    clearIntentDebounceTimer();
    const resolved = resolveCurrentCreateIntent(promptOverride);
    renderIntentHintAndMenu();
    return resolved;
  }

  function setIntentOverride(override: Model3dIntentManualOverride): Resolved3dAssetIntent {
    clearIntentDebounceTimer();
    localIntentOverride = override;
    localState.ai3dIntentOverride = override;
    const resolved = hooks.setIntentOverride
      ? hooks.setIntentOverride(override)
      : resolveCurrentCreateIntent();
    cachedCreateIntent = resolved;
    render();
    hooks.syncAi3dPromptLimit();
    return resolved;
  }

  function clearReprobeTimer(): void {
    if (reprobeTimer !== null) {
      clearTimeout(reprobeTimer);
      reprobeTimer = null;
    }
  }

  async function refreshCapabilities(force = false): Promise<Local3dCapabilities | null> {
    if (!isSupported() || typeof desktop.getLocal3dCapabilities !== "function") {
      localCaps = null;
      localProbing = false;
      hasCompletedFirstProbe = true;
      return null;
    }
    if (localProbing && !force) return localCaps;
    clearReprobeTimer();
    const seq = ++probeSeq;
    const projectId = projectState.snapshot?.project.projectId;
    const sessionId = projectState.snapshot?.projectSessionId ?? null;
    localProbing = true;
    lastProbeAtMs = Date.now();
    render();
    try {
      const caps = await desktop.getLocal3dCapabilities(projectId);
      if (seq !== probeSeq) return localCaps;
      if (sessionId && projectState.snapshot?.projectSessionId && projectState.snapshot.projectSessionId !== sessionId) {
        return localCaps;
      }
      localCaps = caps;
      localProbing = false;
      hasCompletedFirstProbe = true;
      if (caps.eligible) {
        explicitFaultNotice = null;
      }
      if (caps.reasonCode === "probing" && reprobeRetries < 6) {
        reprobeRetries++;
        reprobeTimer = setTimeout(() => {
          reprobeTimer = null;
          void refreshCapabilities(true);
        }, 1500);
      } else {
        reprobeRetries = 0;
      }
      render();
      hooks.syncAi3dPromptLimit();
      return caps;
    } catch {
      if (seq !== probeSeq) return localCaps;
      localProbing = false;
      hasCompletedFirstProbe = true;
      render();
      return null;
    }
  }

  function ensureProgressSubscribed(): void {
    if (unsubscribeProgress || typeof desktop.onLocal3dProgress !== "function") return;
    unsubscribeProgress = desktop.onLocal3dProgress((event) => {
      handleProgressEvent(event);
    });
  }

  function unsubscribeProgressIfNeeded(): void {
    if (unsubscribeProgress) {
      try {
        unsubscribeProgress();
      } catch {
        // Ignore teardown failures.
      }
      unsubscribeProgress = null;
    }
  }

  function currentRunningJob(): TrackedLocal3dJob | null {
    for (const job of activeJobs.values()) {
      if (!isTerminalStage(job.stage) && !job.queued) return job;
    }
    return [...activeJobs.values()].find((job) => !isTerminalStage(job.stage)) ?? null;
  }

  function queuedJobCount(): number {
    let count = 0;
    for (const job of activeJobs.values()) {
      if (!isTerminalStage(job.stage) && job.stage === "queued") count++;
    }
    return count;
  }

  function handleProgressEvent(event: Local3dProgress): void {
    const snap = projectState.snapshot;
    if (
      !snap ||
      projectState.projectSwitching ||
      event.projectId !== snap.project.projectId ||
      event.sessionId !== snap.projectSessionId
    ) {
      return;
    }
    const job = activeJobs.get(event.jobId);
    if (!job) {
      if (pendingStart) {
        earlyEventBuffer.push(event);
        if (earlyEventBuffer.length > 32) earlyEventBuffer.shift();
      }
      return;
    }
    if (!shouldAcceptLocal3dProgress(job, event)) return;
    applyStageTransition(job, event.stage, event.sequence, event.errorCode, event.failureDetail);
  }

  function applyStageTransition(
    job: TrackedLocal3dJob,
    nextStage: Local3dProgress["stage"],
    sequence: number,
    errorCode?: string,
    failureDetail?: Local3dFailureDetail,
  ): void {
    job.lastSequence = sequence;
    job.stage = nextStage;
    if (nextStage !== "queued") job.queued = false;

    if (isTerminalStage(nextStage)) {
      activeJobs.delete(job.jobId);
      if (nextStage === "failed") {
        showGenerationError(formatLocal3dError(errorCode ?? "LOCAL_3D_FAILED", failureDetail));
      }
      syncSubmissionUi();
      if (nextStage === "preview_ready") void loadReadyPreviewCandidate(job);
      return;
    }

    render();
    hooks.renderStudio3dShelf();
  }

  async function backfillJobState(job: TrackedLocal3dJob, gen: number): Promise<void> {
    if (job.reading || typeof desktop.readLocal3d !== "function") return;
    job.reading = true;
    try {
      const snapshot = await desktop.readLocal3d({
        projectId: job.projectId,
        sessionId: job.sessionId,
        candidateId: job.candidateId,
      });
      if (gen !== sessionGeneration || !activeJobs.has(job.jobId)) return;
      if (shouldAcceptLocal3dProgress(job, snapshot)) {
        applyStageTransition(job, snapshot.stage, snapshot.sequence, snapshot.errorCode, snapshot.failureDetail);
      }
    } catch (err) {
      if (gen === sessionGeneration && activeJobs.has(job.jobId)) {
        if (["CANDIDATE_EXPIRED", "UNKNOWN_JOB", "SESSION_CHANGED"].includes(extractLocal3dErrorCode(err) ?? "")) {
          activeJobs.delete(job.jobId);
          syncSubmissionUi();
        }
        showGenerationError(formatLocal3dError(err));
      }
    } finally {
      job.reading = false;
    }
  }

  function revokeCandidateChain(startCandidateId: string): void {
    const visited = new Set<string>();
    let currentId: string | null | undefined = startCandidateId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const entry = candidatesById.get(currentId);
      if (!entry) break;
      blobUrls.revoke(entry.blobUrl);
      blobUrls.revoke(entry.beforeBlobUrl);
      blobUrls.revoke(entry.originalBlobUrl);
      candidatesById.delete(currentId);
      currentId = entry.supersedesCandidateId;
    }
  }

  function evictExcessCandidatesIfNeeded(protectedId: string): void {
    while (candidatesById.size > MAX_STORED_CANDIDATES) {
      const oldestKey = [...candidatesById.keys()].find(
        (id) => id !== protectedId && id !== activeCandidateId,
      );
      if (!oldestKey) break;
      const old = candidatesById.get(oldestKey);
      if (old) {
        blobUrls.revoke(old.blobUrl);
        blobUrls.revoke(old.beforeBlobUrl);
        blobUrls.revoke(old.originalBlobUrl);
      }
      candidatesById.delete(oldestKey);
    }
  }

  async function prepareSlotPreviewForCandidate(entry: ActivePreviewState): Promise<void> {
    const rootTarget = entry.candidate.rootTarget;
    if (
      !rootTarget?.canReplaceSlot ||
      rootTarget.slotIds.length === 0 ||
      typeof desktop.prepareLocal3dSlotPreview !== "function"
    ) {
      return;
    }
    const gen = sessionGeneration;
    entry.slotPreviewLoading = true;
    entry.slotPreviewError = null;
    render();
    try {
      const res = await desktop.prepareLocal3dSlotPreview({
        projectId: entry.candidate.projectId,
        sessionId: entry.candidate.sessionId,
        candidateId: entry.candidate.candidateId,
        slotId: rootTarget.slotIds[0]!,
        expectedRootGlbSha256: rootTarget.glbSha256,
        sourceRev: rootTarget.sourceRev,
      });
      if (gen !== sessionGeneration || candidatesById.get(entry.candidate.candidateId) !== entry) return;
      entry.slotPreview = res;
      entry.slotPreviewError = null;
    } catch (err) {
      if (gen !== sessionGeneration || candidatesById.get(entry.candidate.candidateId) !== entry) return;
      entry.slotPreview = null;
      entry.slotPreviewError = formatLocal3dError(err);
    } finally {
      if (gen === sessionGeneration && candidatesById.get(entry.candidate.candidateId) === entry) {
        entry.slotPreviewLoading = false;
        render();
        hooks.syncStudio3dViewportControls();
      }
    }
  }

  function mountCandidatePreview(entry: ActivePreviewState, bindRefineIfIdle: boolean): void {
    const key = `local3d:${entry.candidate.candidateId}`;
    activeCandidateId = entry.candidate.candidateId;
    entry.compareMode = "none";
    entry.viewerLoaded = false;
    entry.viewerError = null;
    viewedAsset = {
      kind: "local-candidate",
      candidateId: entry.candidate.candidateId,
      title: entry.title,
    };
    boundaryNoticeTarget = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    pendingSwitchOffer = null;

    const candidateTarget: Local3dEditTarget = {
      kind: "candidate",
      candidateId: entry.candidate.candidateId,
      category: entry.candidate.category,
      title: entry.title,
      ...(entry.candidate.rootTarget?.editKind === "params_only" ? { editKind: "params_only" as const } : {}),
      ...(entry.candidate.params ? { params: entry.candidate.params } : {}),
    };
    if (bindRefineIfIdle) {
      if (!hasUnsentDraft()) {
        intentState = { mode: "refine", target: candidateTarget };
        dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(candidateTarget)) ?? "";
      } else if (
        intentState.mode !== "refine" ||
        intentState.target.kind !== "candidate" ||
        intentState.target.candidateId !== entry.candidate.candidateId
      ) {
        pendingSwitchOffer = candidateTarget;
      }
    }

    lastRenderedParamCandidateId = null;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    hooks.closeStudio3dPopovers("studio3d-preview-more-popover");

    hooks.loadModelIntoInlineViewport({
      key,
      title: entry.title,
      glbDataUrl: entry.blobUrl,
      glbBytes: entry.bytes,
      bytes: entry.bytes.byteLength,
      local3dCandidateId: entry.candidate.candidateId,
      isUnsavedLocalPreview: true,
      originLabel: tr("由 Blender 生成", "Built with Blender"),
      metaFallback: formatLocal3dPreviewHeadSubtitle(entry.candidate.category, "none"),
    });
    render();
    hooks.renderStudio3dShelf();
    hooks.syncStudio3dViewportControls();
    hooks.syncAi3dPromptLimit();
  }

  async function loadReadyPreviewCandidate(job: TrackedLocal3dJob): Promise<void> {
    if (typeof desktop.readLocal3d !== "function") return;
    const gen = sessionGeneration;
    try {
      const candidate = await desktop.readLocal3d({
        projectId: job.projectId,
        sessionId: job.sessionId,
        candidateId: job.candidateId,
        includeGlb: true,
      });
      if (gen !== sessionGeneration) return;
      const snap = projectState.snapshot;
      if (!snap || snap.project.projectId !== job.projectId || snap.projectSessionId !== job.sessionId) {
        return;
      }
      if (candidate.projectId !== job.projectId || candidate.sessionId !== job.sessionId ||
          candidate.jobId !== job.jobId || candidate.candidateId !== job.candidateId ||
          candidate.sequence < job.lastSequence || candidate.stage !== "preview_ready" || !candidate.glbBase64) {
        if (candidate.stage === "failed") {
          showGenerationError(formatLocal3dError(candidate.errorCode ?? "LOCAL_3D_FAILED", candidate.failureDetail));
          return;
        }
        throw new Error(candidate.errorCode ?? "NOT_READY");
      }
      const { bytes, blobUrl } = blobUrls.createFromBase64(candidate.glbBase64);
      const existing = candidatesById.get(candidate.candidateId);
      if (existing) {
        blobUrls.revoke(existing.blobUrl);
        blobUrls.revoke(existing.beforeBlobUrl);
        blobUrls.revoke(existing.originalBlobUrl);
      }
      const title = job.label || tr("本地 3D 预览", "Local 3D Preview");
      const entry: ActivePreviewState = {
        candidate,
        title,
        blobUrl,
        bytes,
        viewerLoaded: false,
        viewerError: null,
        adopting: false,
        adopted: false,
        workspaceSyncPending: false,
        adoptNotice: null,
        adoptConflict: null,
        slotContext: job.slotContext ?? null,
        compareMode: "none",
        beforeBlobUrl: null,
        beforeBytes: null,
        beforeLoading: false,
        originalBlobUrl: null,
        originalBytes: null,
        originalLoading: false,
        slotPreview: null,
        slotPreviewLoading: false,
        slotPreviewError: null,
        paramDraft: buildInitialParamDraft(candidate.params),
        originWorkspaceRelPath: job.originWorkspaceRelPath,
        supersedesCandidateId: job.parentCandidateId ?? candidate.parentCandidateId ?? null,
      };
      candidatesById.set(candidate.candidateId, entry);
      evictExcessCandidatesIfNeeded(candidate.candidateId);
      void prepareSlotPreviewForCandidate(entry);

      // Only hijack the stage if the user stayed on the same view (or has no active model).
      // If they navigated to another workspace model while waiting, keep their view undisturbed
      // and surface the new preview under "Unsaved" in the left shelf.
      const currentKey = localState.studio3dSelectedKey;
      const userNavigatedElsewhere = Boolean(
        currentKey &&
        currentKey !== "__new__" &&
        currentKey !== job.launchedViewedKey &&
        !currentKey.startsWith("local3d:"),
      );

      if (userNavigatedElsewhere) {
        shell.showToast(
          tr(`「${title}」预览已就绪，可在左侧「未保存」查看`, `Preview "${title}" is ready under Unsaved`),
          3400,
        );
        render();
        hooks.renderStudio3dShelf();
        hooks.syncStudio3dViewportControls();
        hooks.syncAi3dPromptLimit();
        return;
      }

      // Fresh build completed on the active view: enter preview & clear already-submitted prompt if unchanged.
      if (job.submittedPrompt && dom.ai3dPromptInput.value.trim() === job.submittedPrompt) {
        dom.ai3dPromptInput.value = "";
        if (intentState.mode === "create") createDraft = "";
        else refineDrafts.delete(editTargetKey(intentState.target));
      }
      const targetAfterReady: Local3dEditTarget = {
        kind: "candidate",
        candidateId: candidate.candidateId,
        category: candidate.category,
        title,
        ...(candidate.rootTarget?.editKind === "params_only" ? { editKind: "params_only" as const } : {}),
        ...(candidate.params ? { params: candidate.params } : {}),
      };
      intentState = { mode: "refine", target: targetAfterReady };
      mountCandidatePreview(entry, false);
    } catch (err) {
      if (gen !== sessionGeneration) return;
      showGenerationError(formatLocal3dError(err));
      render();
      hooks.syncAi3dPromptLimit();
    }
  }

  function handleSceneLoaded(model: Studio3dActiveModel): void {
    const prev = getPreviewState();
    if (!prev) return;
    if (model.local3dCandidateId !== prev.candidate.candidateId) return;
    if (prev.compareMode !== "none") return;
    prev.viewerLoaded = true;
    prev.viewerError = null;
    render();
    hooks.syncStudio3dViewportControls();
  }

  function handleSceneError(model: Studio3dActiveModel, error: Error): void {
    const prev = getPreviewState();
    if (!prev) return;
    if (model.local3dCandidateId !== prev.candidate.candidateId) return;
    if (prev.compareMode !== "none") return;
    prev.viewerLoaded = false;
    prev.viewerError = error.message || tr("3D 视口未能加载此预览", "3D viewport failed to load this preview");
    render();
    hooks.syncStudio3dViewportControls();
  }

  function buildSourceRefEditTarget(
    res: ResolveModelSourceResult,
    normalized: string,
    title: string,
    rememberedCat?: Ai3dCategoryPreset,
  ): Extract<Local3dEditTarget, { readonly kind: "source-ref" }> | null {
    if ((res.editKind !== "script_refine" && res.editKind !== "params_only") || !res.sourceRef) {
      return null;
    }
    return {
      kind: "source-ref",
      sourceRef: res.sourceRef,
      assetRelPath: normalized,
      category: res.category ?? rememberedCat ?? "prop",
      title,
      editKind: res.editKind,
      ...(res.params ? { params: res.params } : {}),
      ...(res.reasonCode ? { reasonCode: res.reasonCode } : {}),
      ...(res.editLimitBytes !== undefined ? { editLimitBytes: res.editLimitBytes } : {}),
      ...(res.recipeId ? { recipeId: res.recipeId } : {}),
      slotIds: [...res.slotIds],
      canReplaceSlot: res.canReplaceSlot,
    };
  }

  function applyResolvedWorkspaceModelSource(
    res: ResolveModelSourceResult,
    normalized: string,
    title: string,
    userInitiated: boolean,
    rememberedCat?: Ai3dCategoryPreset,
  ): void {
    const snap = projectState.snapshot;
    const honestOrigin = resolveStudio3dOriginLabel({
      relPath: normalized,
      resolvedSource: res,
      manifestSlots: snap?.assetsManifest?.slots,
    });
    if (localState.studio3dActiveModel?.relPath?.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "") === normalized) {
      localState.studio3dActiveModel.originLabel = honestOrigin;
    }
    if (hooks.setViewportOrigin) {
      hooks.setViewportOrigin(honestOrigin);
    } else {
      const originEl = getById("studio3d-origin");
      if (originEl) originEl.textContent = honestOrigin;
    }

    const sourceTarget = isSupported() ? buildSourceRefEditTarget(res, normalized, title, rememberedCat) : null;
    const editable = Boolean(sourceTarget);
    if (pendingReferentialGuard?.targetRelPath === normalized) {
      pendingReferentialGuard = { ...pendingReferentialGuard, targetEditable: editable };
    }
    viewedAsset = {
      kind: "workspace-file",
      relPath: normalized,
      title,
      editable,
      userSelected: userInitiated,
      resolvedSource: res,
    };

    const draftPresent = hasUnsentDraft();
    if (editable && sourceTarget) {
      boundaryNoticeTarget = null;
      if (userInitiated) {
        if (!draftPresent) {
          stashCurrentDraft();
          intentState = { mode: "refine", target: sourceTarget };
          sourceParamDraft = buildInitialParamDraft(sourceTarget.params);
          lastRenderedParamCandidateId = null;
          dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(sourceTarget)) ?? "";
        } else if (
          intentState.mode !== "refine" ||
          (intentState.target.kind !== "source-ref" && intentState.target.kind !== "saved-asset") ||
          intentState.target.assetRelPath !== normalized
        ) {
          pendingSwitchOffer = sourceTarget;
        } else if (intentState.target.assetRelPath === normalized) {
          intentState = { mode: "refine", target: sourceTarget };
          sourceParamDraft = buildInitialParamDraft(sourceTarget.params);
          lastRenderedParamCandidateId = null;
        }
      } else if (
        intentState.mode === "refine" &&
        (intentState.target.kind === "saved-asset" || intentState.target.kind === "source-ref") &&
        intentState.target.assetRelPath === normalized
      ) {
        intentState = { mode: "refine", target: sourceTarget };
        sourceParamDraft = buildInitialParamDraft(sourceTarget.params);
        lastRenderedParamCandidateId = null;
      }
    } else {
      pendingSwitchOffer = null;
      if (userInitiated) {
        if (!draftPresent && intentState.mode === "refine") {
          stashCurrentDraft();
          intentState = { mode: "create" };
          dom.ai3dPromptInput.value = createDraft;
        }
        boundaryNoticeTarget = {
          title,
          relPath: normalized,
          ...(res.reasonCode ? { reasonCode: res.reasonCode } : {}),
        };
      } else if (
        intentState.mode === "refine" &&
        (intentState.target.kind === "saved-asset" || intentState.target.kind === "source-ref") &&
        intentState.target.assetRelPath === normalized
      ) {
        intentState = { mode: "create" };
      }
    }

    render();
    hooks.syncAi3dPromptLimit();
  }

  function handleCloudPreviewSelected(title: string, operationId: string): void {
    modelSourceResolveSeq++;
    viewedAsset = { kind: "cloud-preview", title, operationId };
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    pendingSwitchOffer = null;
    boundaryNoticeTarget = null;
    if (intentState.mode === "refine" && !hasUnsentDraft()) exitEditMode();
    else render();
  }

  function handleWorkspaceModelSelected(
    relPath: string,
    options?: { readonly title?: string; readonly userInitiated?: boolean },
  ): void {
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
    const prev = getPreviewState();
    if (prev && prev.compareMode !== "none") {
      prev.compareMode = "none";
    }

    const normalized = relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
    const title = options?.title?.trim() || formatStudio3dDisplayName(normalized);
    const snap = projectState.snapshot;
    const hasResolveIpc = Boolean(snap && typeof desktop.resolveModelSource === "function");
    const fallbackEditable = !hasResolveIpc && isSupported() && isSavedLocal3dAssetPath(normalized);
    const userInitiated = options?.userInitiated ?? true;
    const resolveSeq = ++modelSourceResolveSeq;
    const gen = sessionGeneration;

    viewedAsset = {
      kind: "workspace-file",
      relPath: normalized,
      title,
      editable: fallbackEditable,
      userSelected: userInitiated,
    };
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    pendingSwitchOffer = null;
    boundaryNoticeTarget = null;

    const rememberedCat = snap
      ? savedAssetCategories.get(`${snap.project.projectId}:${normalized}`)
      : undefined;
    const draftPresent = hasUnsentDraft();

    if (!userInitiated) {
      // Automatic initial selection or background refresh NEVER auto-enters Refine mode.
      if (
        intentState.mode === "refine" &&
        !draftPresent &&
        ((intentState.target.kind !== "saved-asset" && intentState.target.kind !== "source-ref") ||
          intentState.target.assetRelPath !== normalized)
      ) {
        intentState = { mode: "create" };
      }
      render();
      hooks.syncAi3dPromptLimit();
    } else if (fallbackEditable) {
      const target: Local3dEditTarget = {
        kind: "saved-asset",
        assetRelPath: normalized,
        ...(rememberedCat ? { category: rememberedCat } : {}),
        title,
      };
      if (!draftPresent) {
        stashCurrentDraft();
        intentState = { mode: "refine", target };
        dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(target)) ?? "";
      } else if (
        intentState.mode !== "refine" ||
        intentState.target.kind !== "saved-asset" ||
        intentState.target.assetRelPath !== normalized
      ) {
        pendingSwitchOffer = target;
      }
      render();
      hooks.syncAi3dPromptLimit();
    } else if (!hasResolveIpc) {
      if (!draftPresent && intentState.mode === "refine") {
        stashCurrentDraft();
        intentState = { mode: "create" };
        dom.ai3dPromptInput.value = createDraft;
      }
      boundaryNoticeTarget = { title, relPath: normalized };
      render();
      hooks.syncAi3dPromptLimit();
    } else {
      // Optimistic clear of stale refine target while authoritative resolveModelSource runs.
      if (!draftPresent && intentState.mode === "refine") {
        stashCurrentDraft();
        intentState = { mode: "create" };
        dom.ai3dPromptInput.value = createDraft;
      }
      render();
      hooks.syncAi3dPromptLimit();
    }

    if (hasResolveIpc && snap && desktop.resolveModelSource) {
      const targetProjectId = snap.project.projectId;
      const targetSessionId = snap.projectSessionId;
      void desktop
        .resolveModelSource({
          projectId: targetProjectId,
          sessionId: targetSessionId,
          relPath: normalized,
        })
        .then((res) => {
          if (
            resolveSeq !== modelSourceResolveSeq ||
            gen !== sessionGeneration ||
            viewedAsset?.kind !== "workspace-file" ||
            viewedAsset.relPath !== normalized ||
            projectState.snapshot?.projectSessionId !== targetSessionId
          ) {
            return;
          }
          applyResolvedWorkspaceModelSource(res, normalized, title, viewedAsset.userSelected, rememberedCat);
        })
        .catch(() => {
          if (
            resolveSeq !== modelSourceResolveSeq ||
            gen !== sessionGeneration ||
            viewedAsset?.kind !== "workspace-file" ||
            viewedAsset.relPath !== normalized ||
            projectState.snapshot?.projectSessionId !== targetSessionId
          ) {
            return;
          }
          // A failed provenance check cannot grant edit access based on a filename.
          if (viewedAsset.userSelected) {
            boundaryNoticeTarget = { title, relPath: normalized };
            render();
            hooks.syncAi3dPromptLimit();
          }
        });
    }
  }

  function startSourceRefRefine(
    target: Extract<Local3dEditTarget, { readonly kind: "source-ref" }>,
    opts?: { readonly preserveDraft?: boolean },
  ): void {
    if (!isSupported()) return;
    if (!opts?.preserveDraft) {
      stashCurrentDraft();
      dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(target)) ?? "";
    }
    sourceParamDraft = buildInitialParamDraft(target.params);
    lastRenderedParamCandidateId = null;
    intentState = { mode: "refine", target };
    pendingSwitchOffer = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    boundaryNoticeTarget = null;
    render();
    hooks.syncAi3dPromptLimit();
    if (target.editKind !== "params_only") {
      dom.ai3dPromptInput.focus();
    }
  }

  function startSavedAssetRefine(relPath: string, title: string, opts?: { readonly preserveDraft?: boolean }): void {
    const normalized = relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
    if (!isSupported()) return;
    const snap = projectState.snapshot;
    if (!snap) return;
    const rememberedCat = savedAssetCategories.get(`${snap.project.projectId}:${normalized}`);
    if (
      viewedAsset?.kind === "workspace-file" &&
      viewedAsset.relPath === normalized &&
      viewedAsset.resolvedSource
    ) {
      const sourceTarget = buildSourceRefEditTarget(viewedAsset.resolvedSource, normalized, title, rememberedCat);
      if (sourceTarget && sourceTarget.kind === "source-ref") {
        startSourceRefRefine(sourceTarget, opts);
        return;
      }
    }
    if (typeof desktop.resolveModelSource === "function" || !isSavedLocal3dAssetPath(normalized)) return;
    const target: Local3dEditTarget = {
      kind: "saved-asset",
      assetRelPath: normalized,
      ...(rememberedCat ? { category: rememberedCat } : {}),
      title,
    };
    if (!opts?.preserveDraft) {
      stashCurrentDraft();
      dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(target)) ?? "";
    }
    // IMPORTANT: Never overwrite preferredCreateEngine! Refine lock is strictly temporary.
    intentState = { mode: "refine", target };
    pendingSwitchOffer = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    boundaryNoticeTarget = null;
    render();
    hooks.syncAi3dPromptLimit();
    dom.ai3dPromptInput.focus();
  }

  function enterPreviewRefineMode(opts?: { readonly preserveDraft?: boolean }): void {
    const prev = getPreviewState();
    if (!prev) return;
    const target: Local3dEditTarget = {
      kind: "candidate",
      candidateId: prev.candidate.candidateId,
      category: prev.candidate.category,
      title: prev.title,
    };
    if (!opts?.preserveDraft) {
      stashCurrentDraft();
      dom.ai3dPromptInput.value = refineDrafts.get(editTargetKey(target)) ?? "";
    }
    intentState = { mode: "refine", target };
    pendingSwitchOffer = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    boundaryNoticeTarget = null;
    render();
    hooks.syncAi3dPromptLimit();
    dom.ai3dPromptInput.focus();
  }

  function exitEditMode(): void {
    if (intentState.mode !== "refine") return;
    stashCurrentDraft();
    intentState = { mode: "create" };
    dom.ai3dPromptInput.value = createDraft;
    pendingSwitchOffer = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    boundaryNoticeTarget = null;
    hooks.clearActiveSlotContext();
    render();
    hooks.syncAi3dPromptLimit();
  }

  function setMenuItemLabel(btn: HTMLButtonElement | null, label: string): void {
    if (!btn) return;
    const labelEl = btn.querySelector<HTMLElement>(".studio3d-menu-label");
    if (labelEl) {
      labelEl.textContent = label;
    } else {
      btn.textContent = label;
    }
  }

  function handlePromptInputEdited(): void {
    if (intentState.mode === "create") {
      createDraft = dom.ai3dPromptInput.value;
      const route = getRoute();
      if (dockAction(route) === "generate") presentedEngine = engineKey(route);
      clearIntentDebounceTimer();
      const trimmed = createDraft.trim();
      if (!trimmed && getActiveIntentOverride() === "auto") {
        resolveCurrentCreateIntent("");
        renderIntentHintAndMenu();
      } else {
        intentDebounceTimer = setTimeout(() => {
          intentDebounceTimer = null;
          if (intentState.mode !== "create") return;
          resolveCurrentCreateIntent();
          renderIntentHintAndMenu();
        }, 90);
      }
    } else {
      refineDrafts.set(editTargetKey(intentState.target), dom.ai3dPromptInput.value);
    }
    if (pendingReferentialGuard || confirmedReferentialBypass) {
      pendingReferentialGuard = null;
      confirmedReferentialBypass = null;
      renderReferentialGuard();
    }
  }

  function checkReferentialGuardBeforeSubmit(): "proceed" | "blocked" {
    if (intentState.mode !== "create") return "proceed";
    if (!viewedAsset || viewedAsset.kind === "local-candidate") return "proceed";
    const prompt = dom.ai3dPromptInput.value.trim();
    if (!prompt) return "proceed";
    // Cloud Voxa3D image-only mode does not send text prompt.
    const isLocal = isLocalEngineActive();
    if (!isLocal && hooks.getSelectedReferenceImage()) {
      const textured = resolveDefaultTextured3dModel(hooks.getCloudCapabilities());
      if (textured?.protocol === "voxa-3d-mcp") return "proceed";
    }
    if (!isReferentialEditPrompt(prompt)) return "proceed";

    const viewedKey = viewedAsset.kind === "workspace-file"
      ? `file:${viewedAsset.relPath}`
      : `cloud:${viewedAsset.operationId}`;
    if (
      confirmedReferentialBypass &&
      confirmedReferentialBypass.prompt === prompt &&
      confirmedReferentialBypass.viewedKey === viewedKey
    ) {
      return "proceed";
    }

    const snap = projectState.snapshot;
    const targetCategory =
      viewedAsset.kind === "workspace-file" && viewedAsset.editable && snap
        ? savedAssetCategories.get(`${snap.project.projectId}:${viewedAsset.relPath}`)
        : undefined;
    pendingReferentialGuard = {
      prompt,
      viewedKey,
      targetTitle: viewedAsset.title,
      ...(viewedAsset.kind === "workspace-file" ? { targetRelPath: viewedAsset.relPath } : {}),
      targetEditable: viewedAsset.kind === "workspace-file" && viewedAsset.editable,
      ...(targetCategory ? { targetCategory } : {}),
    };
    render();
    return "blocked";
  }

  function confirmReferentialCreateAsNew(): void {
    const guard = pendingReferentialGuard;
    if (!guard) return;
    confirmedReferentialBypass = { prompt: guard.prompt, viewedKey: guard.viewedKey };
    pendingReferentialGuard = null;
    render();
    if (hooks.submitViaActiveCreateEngine) {
      hooks.submitViaActiveCreateEngine();
    } else if (isLocalEngineActive()) {
      void submitLocal3d();
    }
  }

  function confirmReferentialSendToChat(): void {
    const guard = pendingReferentialGuard;
    if (!guard) return;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    render();
    const targetRef = guard.targetRelPath
      ? tr(`「${guard.targetTitle}」（\`${guard.targetRelPath}\`）`, `"${guard.targetTitle}" (\`${guard.targetRelPath}\`)`)
      : tr(`「${guard.targetTitle}」`, `"${guard.targetTitle}"`);
    const instruction = tr(
      `请帮我修改项目里的 3D 模型 ${targetRef}：${guard.prompt}`,
      `Please refine the project 3D model ${targetRef}: ${guard.prompt}`,
    );
    if (hooks.insertInstructionIntoComposer) {
      hooks.insertInstructionIntoComposer(instruction, guard.targetRelPath ?? null);
    }
    shell.showToast(
      tr(`已将「${guard.targetTitle}」和修改要求带入对话栏`, `Sent "${guard.targetTitle}" and your request to chat`),
      3200,
    );
  }

  function confirmReferentialVisualRemake(): void {
    const guard = pendingReferentialGuard;
    if (!guard || guard.targetEditable) return;
    const dataUrl = hooks.captureStageReferenceFrame?.(guard.viewedKey) ?? null;
    if (!dataUrl) {
      shell.showToast(
        tr(
          "未能截取当前舞台模型外观参考帧，请稍后重试或直接按描述新建",
          "Could not capture a clean appearance frame from the stage. Retry or create from description.",
        ),
        3800,
      );
      return;
    }
    const refLabel = tr(`${guard.targetTitle} 外观参考`, `${guard.targetTitle} visual ref`);
    hooks.setSelectedReferenceImage?.({
      source: "local",
      dataUrl,
      previewUrl: dataUrl,
      label: refLabel,
    });
    confirmedReferentialBypass = { prompt: guard.prompt, viewedKey: guard.viewedKey };
    pendingReferentialGuard = null;
    render();
    hooks.syncAi3dPromptLimit();
    if (hooks.submitViaActiveCreateEngine) {
      hooks.submitViaActiveCreateEngine();
    } else if (isLocalEngineActive()) {
      void submitLocal3d();
    }
  }

  function confirmReferentialSwitchToRefine(): void {
    const guard = pendingReferentialGuard;
    if (!guard || !guard.targetEditable || !guard.targetRelPath) return;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    startSavedAssetRefine(guard.targetRelPath, guard.targetTitle, { preserveDraft: true });
    void submitLocal3d();
  }

  function dismissReferentialGuard(): void {
    if (!pendingReferentialGuard) return;
    pendingReferentialGuard = null;
    render();
    dom.ai3dPromptInput.focus();
  }

  function showGenerationError(message: string): void {
    const alert = getById("studio3d-local3d-error");
    if (alert) {
      alert.textContent = message;
      alert.classList.remove("hidden");
    }
    if (!alert?.offsetHeight) shell.showToast(message, 4600);
  }

  function syncSubmissionUi(): void {
    render();
    hooks.renderStudio3dShelf();
    hooks.syncAi3dPromptLimit();
  }

  async function submitLocal3d(overrides?: Record<string, number | string | boolean>): Promise<void> {
    if (pendingStart) return;
    if (!overrides && checkReferentialGuardBeforeSubmit() === "blocked") {
      return;
    }
    const gen = sessionGeneration;
    let focusPrompt = false;
    try {
      const snap = projectState.snapshot;
      if (!snap || projectState.projectSwitching) {
        showGenerationError(snap ? formatLocal3dError("SESSION_CHANGED") :
          tr("请先打开项目再生成 3D 模型", "Open a project before generating a 3D model."));
        return;
      }
      if (!isSupported() || !desktop.startLocal3d) {
        showGenerationError(tr("当前宿主不支持本地 Blender 建模", "Local Blender modeling is unavailable in this host."));
        return;
      }
      const activePrev = getPreviewState();
      if (activeJobs.size >= 2 || activePrev?.adopting) {
        showGenerationError(formatLocal3dError(activeJobs.size >= 2 ? "LOCAL_3D_BUSY" : "PROJECT_BUSY"));
        return;
      }

      const currentEditTarget = getEditTarget();
      const useActivePrevForOverrides = Boolean(
        overrides &&
        activePrev &&
        (localState.studio3dActiveModel?.isUnsavedLocalPreview ||
          localState.studio3dSelectedKey?.startsWith("local3d:") ||
          currentEditTarget?.kind !== "source-ref"),
      );
      const prev = useActivePrevForOverrides ? activePrev : null;
      if (overrides && !prev && currentEditTarget?.kind !== "source-ref") {
        throw new Error("CANDIDATE_EXPIRED");
      }
      const target: Local3dEditTarget | null = prev
        ? {
            kind: "candidate",
            candidateId: prev.candidate.candidateId,
            category: prev.candidate.category,
            title: prev.title,
            ...(prev.candidate.rootTarget?.editKind === "params_only" ? { editKind: "params_only" as const } : {}),
            ...(prev.candidate.params ? { params: prev.candidate.params } : {}),
          }
        : currentEditTarget;
      const input = dom.ai3dPromptInput.value.trim();
      const reference = overrides ? null : hooks.getSelectedReferenceImage();
      const slot = prev ? prev.slotContext : hooks.getActiveSlotContext();
      const resolvedCreateIntent = !target ? flushIntentInference(input) : null;
      const category =
        prev?.candidate.category ??
        (target?.kind === "candidate" || target?.kind === "source-ref"
          ? target.category
          : target?.kind === "saved-asset" && target.category
            ? target.category
            : resolvedCreateIntent?.mappedCategory ?? resolveCurrentCreateIntent(input).mappedCategory);
      const label = target?.title || input.slice(0, 26) ||
        (reference ? tr(`参考图 · ${reference.label}`, `Ref · ${reference.label}`) : tr("本地 3D 模型", "Local 3D Model"));

      const launchedViewedKey = localState.studio3dSelectedKey;
      const originWorkspaceRelPath =
        target?.kind === "source-ref" || target?.kind === "saved-asset"
          ? target.assetRelPath
          : viewedAsset?.kind === "workspace-file"
            ? viewedAsset.relPath
            : activePrev?.originWorkspaceRelPath ?? null;

      pendingStart = { label };
      getById("studio3d-local3d-error")?.classList.add("hidden");
      syncSubmissionUi();
      const shelf = getById("studio3d-shelf-list");
      if (shelf) shelf.scrollTop = 0;
      const caps = !localCaps || localCaps.reasonCode === "probing" ? await refreshCapabilities(true) : localCaps;
      if (gen !== sessionGeneration) return;
      if (projectState.projectSwitching || snap.projectSessionId !== projectState.snapshot?.projectSessionId ||
          snap.project.projectId !== projectState.snapshot?.project.projectId) throw new Error("SESSION_CHANGED");
      const allowParamOnlyWithoutChat = Boolean(overrides) && caps?.reasonCode === "no_chat_model";
      if (!caps || (!caps.eligible && !allowParamOnlyWithoutChat)) {
        showGenerationError(caps ? formatLocal3dReasonCode(caps.reasonCode) :
          tr("无法检测本地建模环境，请重新检测后重试", "Could not check the local modeling environment. Check again and retry."));
        return;
      }
      const built = buildLocal3dStartRequest({
        projectId: snap.project.projectId,
        sessionId: snap.projectSessionId,
        idempotencyKey: makeFreshLocal3dToken(),
        category,
        prompt: target ? "" : input,
        editTarget: target,
        ...(overrides ? { paramOverrides: overrides } : target ? { editInstruction: input } : {}),
        referenceImage: reference,
        supportsInlineImages: caps.supportsInlineImages,
        slotContext: slot,
      });
      if (!built.ok) {
        showGenerationError(built.message);
        focusPrompt = built.reasonCode === "EMPTY_PROMPT" || built.reasonCode === "EMPTY_EDIT";
        return;
      }

      if (caps.modelDataLocality === "remote" && caps.activeModelLabel) {
        markRemoteLocalitySeen(caps.activeModelLabel);
      }

      ensureProgressSubscribed();
      if (!unsubscribeProgress) throw new Error("LOCAL_3D_CONNECTION_LOST");
      const started: StartLocal3dResult = await desktop.startLocal3d(built.request);
      if (gen !== sessionGeneration) return;
      if (!started?.jobId || !started.candidateId) throw new Error("LOCAL_3D_CONNECTION_LOST");
      const job: TrackedLocal3dJob = {
        startedAt: Date.now(),
        jobId: started.jobId,
        candidateId: started.candidateId,
        projectId: built.request.projectId,
        sessionId: built.request.sessionId,
        category: built.request.category,
        label,
        queued: started.queued,
        stage: started.queued ? "queued" : "probing",
        lastSequence: 0,
        cancelling: false,
        slotContext: slot,
        launchedViewedKey,
        originWorkspaceRelPath,
        parentCandidateId: built.request.parentCandidateId ?? null,
        submittedPrompt: input,
      };
      pendingStart = null;
      confirmedReferentialBypass = null;
      activeJobs.set(job.jobId, job);
      for (const event of earlyEventBuffer.sort((a, b) => a.sequence - b.sequence)) {
        if (activeJobs.has(job.jobId) && shouldAcceptLocal3dProgress(job, event)) {
          applyStageTransition(job, event.stage, event.sequence, event.errorCode, event.failureDetail);
        }
      }
      if (activeJobs.has(job.jobId)) void backfillJobState(job, gen);
    } catch (err) {
      if (gen === sessionGeneration) showGenerationError(formatLocal3dError(err));
    } finally {
      if (gen === sessionGeneration) {
        pendingStart = null;
        earlyEventBuffer.length = 0;
        syncSubmissionUi();
        if (focusPrompt) dom.ai3dPromptInput.focus();
      }
    }
  }

  function handleGenerateSubmit(): Promise<void> {
    return submitLocal3d();
  }

  function getActiveParamSource(): {
    readonly key: string;
    readonly params: Local3dParams;
    readonly draft: Record<string, number | string | boolean>;
    readonly disabled: boolean;
    readonly reset: () => void;
  } | null {
    const prev = getPreviewState();
    const viewingActivePreview = Boolean(
      prev &&
      !prev.adopted &&
      (localState.studio3dActiveModel?.isUnsavedLocalPreview ||
        localState.studio3dSelectedKey?.startsWith("local3d:")),
    );
    if (prev && viewingActivePreview && prev.candidate.params) {
      return {
        key: `cand:${prev.candidate.candidateId}`,
        params: prev.candidate.params,
        draft: prev.paramDraft,
        disabled: prev.adopting,
        reset: () => {
          prev.paramDraft = buildInitialParamDraft(prev.candidate.params);
        },
      };
    }
    const target = getEditTarget();
    if (target?.kind === "source-ref" && target.params) {
      return {
        key: `src:${target.sourceRef}`,
        params: target.params,
        draft: sourceParamDraft,
        disabled: false,
        reset: () => {
          sourceParamDraft = buildInitialParamDraft(target.params);
        },
      };
    }
    if (prev?.candidate.params) {
      return {
        key: `cand:${prev.candidate.candidateId}`,
        params: prev.candidate.params,
        draft: prev.paramDraft,
        disabled: prev.adopting,
        reset: () => {
          prev.paramDraft = buildInitialParamDraft(prev.candidate.params);
        },
      };
    }
    return null;
  }

  async function handleApplyParamOverrides(): Promise<void> {
    const source = getActiveParamSource();
    if (!source) return;
    const overrides = collectChangedLocal3dParams(source.params, source.draft);
    if (!overrides) return;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    await submitLocal3d(overrides);
  }

  async function handleCancelActiveJob(): Promise<void> {
    const job = currentRunningJob();
    if (!job || job.cancelling || typeof desktop.cancelLocal3d !== "function") return;
    job.cancelling = true;
    render();
    try {
      const req: CancelLocal3dRequest = {
        projectId: job.projectId,
        sessionId: job.sessionId,
        jobId: job.jobId,
      };
      await desktop.cancelLocal3d(req);
      activeJobs.delete(job.jobId);
      shell.showToast(tr("已取消本地 3D 生成", "Cancelled local 3D build"), 2600);
    } catch (err) {
      const code = extractLocal3dErrorCode(err);
      if (code === "UNKNOWN_JOB") {
        activeJobs.delete(job.jobId);
      } else {
        job.cancelling = false;
        shell.showToast(formatLocal3dError(err), 3800);
      }
    } finally {
      render();
      hooks.renderStudio3dShelf();
      hooks.syncAi3dPromptLimit();
    }
  }

  async function handleDiscardPreview(): Promise<void> {
    const snap = projectState.snapshot;
    const prev = getPreviewState();
    if (!snap && !prev) return;
    const gen = sessionGeneration;

    // Cancel any active jobs BEFORE discarding preview!
    const jobsToCancel = [...activeJobs.values()].filter((j) => !isTerminalStage(j.stage));
    if (jobsToCancel.length > 0 && typeof desktop.cancelLocal3d === "function") {
      for (const j of jobsToCancel) j.cancelling = true;
      render();
      await Promise.allSettled(
        jobsToCancel.map((j) =>
          desktop.cancelLocal3d!({ projectId: j.projectId, sessionId: j.sessionId, jobId: j.jobId }),
        ),
      );
      if (gen !== sessionGeneration) return;
      for (const j of jobsToCancel) activeJobs.delete(j.jobId);
    }

    if (prev && !prev.adopted && typeof desktop.discardLocal3d === "function") {
      const req: DiscardLocal3dRequest = {
        projectId: prev.candidate.projectId,
        sessionId: prev.candidate.sessionId,
        candidateId: prev.candidate.candidateId,
      };
      await desktop.discardLocal3d(req).catch(() => {});
      if (gen !== sessionGeneration) return;
    }

    const restorePath = prev?.originWorkspaceRelPath ?? null;
    if (prev) {
      revokeCandidateChain(prev.candidate.candidateId);
      if (
        intentState.mode === "refine" &&
        intentState.target.kind === "candidate" &&
        intentState.target.candidateId === prev.candidate.candidateId
      ) {
        intentState = { mode: "create" };
        dom.ai3dPromptInput.value = createDraft;
      }
    }
    activeCandidateId = null;
    lastRenderedParamCandidateId = null;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    hooks.closeStudio3dPopovers("studio3d-preview-more-popover");

    if (localState.studio3dActiveModel?.isUnsavedLocalPreview) {
      if (restorePath && hooks.restoreWorkspaceModel) {
        await hooks.restoreWorkspaceModel(restorePath);
      } else {
        localState.studio3dSelectedKey = null;
        viewedAsset = null;
        hooks.clearInlineStudio3dViewport();
      }
    }
    render();
    hooks.renderStudio3dShelf();
    hooks.syncStudio3dViewportControls();
    hooks.syncAi3dPromptLimit();
  }

  function exitCompareMode(prev: ActivePreviewState): void {
    prev.compareMode = "none";
    prev.viewerLoaded = false;
    prev.viewerError = null;
    hooks.loadModelIntoInlineViewport({
      key: `local3d:${prev.candidate.candidateId}`,
      title: prev.title,
      glbDataUrl: prev.blobUrl,
      glbBytes: prev.bytes,
      bytes: prev.bytes.byteLength,
      local3dCandidateId: prev.candidate.candidateId,
      isUnsavedLocalPreview: true,
      originLabel: tr("由 Blender 生成", "Built with Blender"),
      metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, "none"),
    });
    render();
  }

  async function handleToggleCompareOriginal(): Promise<void> {
    const prev = getPreviewState();
    if (!prev || !prev.candidate.rootTarget) return;
    if (prev.originalLoading || prev.beforeLoading) return;

    if (prev.compareMode === "original") {
      exitCompareMode(prev);
      return;
    }

    if (!prev.originalBytes || !prev.originalBlobUrl) {
      if (typeof desktop.readLocal3dOriginal !== "function") return;
      prev.originalLoading = true;
      render();
      const gen = sessionGeneration;
      try {
        const orig = await desktop.readLocal3dOriginal({
          projectId: prev.candidate.projectId,
          sessionId: prev.candidate.sessionId,
          candidateId: prev.candidate.candidateId,
          includeGlb: true,
        });
        if (gen !== sessionGeneration || getPreviewState() !== prev || viewedAsset?.kind !== "local-candidate") return;
        if (!orig.glbBase64) {
          shell.showToast(
            tr("原版 GLB 暂不可读取", "Original model GLB is unavailable."),
            3600,
          );
          return;
        }
        const decoded = blobUrls.createFromBase64(orig.glbBase64);
        prev.originalBytes = decoded.bytes;
        prev.originalBlobUrl = decoded.blobUrl;
        if (orig.stats) prev.originalStats = orig.stats;
      } catch (err) {
        if (gen !== sessionGeneration || getPreviewState() !== prev) return;
        shell.showToast(formatLocal3dError(err), 4000);
        return;
      } finally {
        if (getPreviewState() === prev) {
          prev.originalLoading = false;
        }
      }
    }

    prev.compareMode = "original";
    hooks.loadModelIntoInlineViewport({
      key: `local3d:${prev.candidate.candidateId}:original`,
      title: tr(`${prev.title}（原版）`, `${prev.title} (Original)`),
      glbDataUrl: prev.originalBlobUrl!,
      glbBytes: prev.originalBytes!,
      bytes: prev.originalBytes!.byteLength,
      local3dCandidateId: prev.candidate.candidateId,
      isUnsavedLocalPreview: true,
      originLabel: tr("由 Blender 生成 · 原版", "Built with Blender · Original"),
      metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, "original"),
    });
    render();
  }

  async function handleToggleComparePrevious(): Promise<void> {
    const prev = getPreviewState();
    if (!prev || !prev.candidate.parentCandidateId) return;
    if (prev.beforeLoading || prev.originalLoading) return;

    if (prev.compareMode === "previous") {
      exitCompareMode(prev);
      return;
    }

    if (!prev.beforeBytes || !prev.beforeBlobUrl) {
      if (typeof desktop.readLocal3d !== "function") return;
      prev.beforeLoading = true;
      render();
      const gen = sessionGeneration;
      try {
        const parent = await desktop.readLocal3d({
          projectId: prev.candidate.projectId,
          sessionId: prev.candidate.sessionId,
          candidateId: prev.candidate.parentCandidateId,
          includeGlb: true,
        });
        if (gen !== sessionGeneration || getPreviewState() !== prev || viewedAsset?.kind !== "local-candidate") return;
        if (!parent.glbBase64) {
          shell.showToast(tr("上一版预览已不可读取，仅显示统计变化", "Previous preview GLB is unavailable; showing stats comparison only."), 3600);
          return;
        }
        const decoded = blobUrls.createFromBase64(parent.glbBase64);
        prev.beforeBytes = decoded.bytes;
        prev.beforeBlobUrl = decoded.blobUrl;
      } catch (err) {
        if (gen !== sessionGeneration || getPreviewState() !== prev) return;
        shell.showToast(formatLocal3dError(err), 4000);
        return;
      } finally {
        if (getPreviewState() === prev) {
          prev.beforeLoading = false;
        }
      }
    }

    prev.compareMode = "previous";
    hooks.loadModelIntoInlineViewport({
      key: `local3d:${prev.candidate.candidateId}:before`,
      title: tr(`${prev.title}（上一版）`, `${prev.title} (Previous)`),
      glbDataUrl: prev.beforeBlobUrl!,
      glbBytes: prev.beforeBytes!,
      bytes: prev.beforeBytes!.byteLength,
      local3dCandidateId: prev.candidate.parentCandidateId,
      isUnsavedLocalPreview: true,
      originLabel: tr("由 Blender 生成 · 上一版", "Built with Blender · Previous"),
      metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, "previous"),
    });
    render();
  }

  function canReplaceSlotPreview(prev: ActivePreviewState | null): boolean {
    return Boolean(
      prev &&
      prev.candidate.rootTarget?.canReplaceSlot &&
      prev.candidate.rootTarget.slotIds.length > 0 &&
      prev.slotPreview?.compatible &&
      prev.slotPreview.previewToken,
    );
  }

  function canAdoptCurrentPreview(
    staticCopy = false,
    disposition: AdoptLocal3dDisposition = "save_new",
  ): boolean {
    const snap = projectState.snapshot;
    const prev = getPreviewState();
    const isReplace = disposition === "replace_slot";
    return Boolean(
      snap &&
      prev &&
      prev.candidate.stage === "preview_ready" &&
      (staticCopy ? prev.candidate.staticAdoptable : prev.candidate.adoptable) === true &&
      (!isReplace || (canReplaceSlotPreview(prev) && !prev.slotPreviewLoading)) &&
      prev.viewerLoaded === true &&
      !prev.viewerError &&
      !prev.adopting &&
      !prev.adopted &&
      prev.compareMode === "none" &&
      !pendingStart && activeJobs.size === 0 &&
      !shell.isAnyWriteRunning() &&
      !shell.isSyncPendingSnapshot(snap) &&
      !stage.getAbState()?.active,
    );
  }

  function queueSlotPlaytest(sessionId: string, revision?: number): void {
    const snap = projectState.snapshot;
    if (!revision || snap?.projectSessionId !== sessionId || snap.pointers.previewRev !== revision ||
        stage.getAbState()?.active || projectState.projectSwitching) return;
    // The stage defers the mount until Play becomes visible. Keep the workshop and undo bar open.
    void context.preview.mountPreviewRevision({ projectSessionId: sessionId, revision }).catch(() => {
      if (projectState.snapshot?.projectSessionId === sessionId && projectState.snapshot.pointers.previewRev === revision) {
        shell.showToast(tr("版本已保存，试玩加载失败", "Version saved. Playtest failed to load."), 4000);
      }
    });
  }

  async function handleAdoptPreview(
    options: boolean | { readonly saveAsNew?: boolean; readonly disposition?: AdoptLocal3dDisposition } = false,
  ): Promise<void> {
    const snap = projectState.snapshot;
    const prev = getPreviewState();
    if (!snap || !prev || typeof desktop.adoptLocal3d !== "function") return;
    const saveAsNew = typeof options === "boolean" ? options : Boolean(options.saveAsNew);
    const disposition: AdoptLocal3dDisposition =
      typeof options === "object" && options.disposition ? options.disposition : "save_new";
    const isReplace = disposition === "replace_slot";
    const staticCopy = !isReplace && saveAsNew && !prev.candidate.adoptable && prev.candidate.staticAdoptable === true;
    if (!canAdoptCurrentPreview(staticCopy, disposition)) return;
    if (pendingStart || prev.adopting || prev.adopted) return;

    const gen = sessionGeneration;
    prev.adopting = true;
    prev.adoptNotice = null;
    render();

    const latestBaseline = !isReplace && saveAsNew && prev.adoptConflict
      ? { revision: prev.adoptConflict.latestRevision, casVersion: prev.adoptConflict.latestCasVersion }
      : undefined;
    const req = buildLocal3dAdoptRequest({
      projectId: prev.candidate.projectId,
      sessionId: prev.candidate.sessionId,
      candidate: prev.candidate,
      writeToken: makeFreshLocal3dToken().replaceAll("-", ""),
      ...(latestBaseline ? { latestBaseline } : {}),
      ...(isReplace
        ? {
            disposition: "replace_slot" as const,
            slotId: prev.slotPreview!.slotId,
            previewToken: prev.slotPreview!.previewToken!,
          }
        : {
            disposition: "save_new" as const,
            ...(saveAsNew ? { saveAsNew: true } : {}),
            ...(staticCopy ? { saveAsStatic: true } : {}),
          }),
    });

    try {
      const res: AdoptLocal3dResult = await desktop.adoptLocal3d(req);
      if (gen !== sessionGeneration || getPreviewState() !== prev) return;
      if (!res.committed) {
        prev.adoptNotice = tr("模型尚未保存，请稍后重试", "Model was not committed yet. Please retry.");
        shell.showToast(prev.adoptNotice, 3800);
        return;
      }

      prev.adopted = true;
      prev.adoptConflict = null;
      const latestSnap = await context.projects.refreshSnapshot(prev.candidate.sessionId).catch(() => null);
      if (gen !== sessionGeneration) return;
      context.revisions.renderVersionPopover();

      const syncPending = Boolean(res.workspaceSyncPending || (latestSnap && shell.isSyncPendingSnapshot(latestSnap)));
      if (syncPending) {
        projectState.workspaceSyncPending = true;
        prev.workspaceSyncPending = true;
        prev.adoptNotice = tr(
          "已提交保存，正在等待工作区同步，请勿重复提交",
          "Model committed — waiting for workspace sync. Do not resubmit.",
        );
        shell.showToast(prev.adoptNotice, 4600);
        render();
        return;
      }

      const targetRelPath = res.adoptedRelPath ?? res.assetRelPath;
      if (isReplace) queueSlotPlaytest(prev.candidate.sessionId, res.revision);
      if (targetRelPath) {
        rememberSavedAssetCategory(prev.candidate.projectId, targetRelPath, prev.candidate.category);
      }

      if (isReplace && res.undoToken && res.replacedSlotId && targetRelPath) {
        activeUndoNotice = {
          undoToken: res.undoToken,
          slotId: res.replacedSlotId,
          title: prev.title,
          relPath: targetRelPath,
          projectId: prev.candidate.projectId,
          sessionId: prev.candidate.sessionId,
          undoing: false,
        };
      } else if (isReplace) {
        activeUndoNotice = null;
      }

      revokeCandidateChain(prev.candidate.candidateId);
      activeCandidateId = null;
      intentState = { mode: "create" };
      dom.ai3dPromptInput.value = createDraft;
      lastRenderedParamCandidateId = null;
      hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      hooks.clearActiveSlotContext();

      if (targetRelPath) {
        localState.studio3dSelectedKey = `file:${targetRelPath}`;
        localState.studio3dActiveModel = null;
      }
      hooks.resetWorkspaceMedia();
      await hooks.refreshWorkspaceMediaSection();
      if (gen !== sessionGeneration) return;

      if (targetRelPath) {
        const list = getById("studio3d-shelf-list");
        const savedCard = list?.querySelector<HTMLElement>(`[data-rel-path="${targetRelPath}"]`);
        savedCard?.scrollIntoView?.({ block: "nearest" });
      }

      if (isReplace && (!activeUndoNotice || !getById("studio3d-local3d-undo-bar"))) {
        shell.showToast(
          res.revision !== undefined
            ? tr(`已替换「${prev.title}」（v${res.revision}）`, `Replaced "${prev.title}" (v${res.revision})`)
            : tr(`已替换「${prev.title}」`, `Replaced "${prev.title}"`),
          3400,
        );
      } else if (!isReplace) {
        shell.showToast(
          res.revision !== undefined
            ? tr(`已保存为新模型（v${res.revision}）`, `Saved as new model (v${res.revision})`)
            : tr("已保存为新模型", "Saved as new model"),
          3400,
        );
      }
    } catch (err) {
      if (gen !== sessionGeneration || getPreviewState() !== prev) return;
      const code = extractLocal3dErrorCode(err);
      if (code === "PROJECT_BUSY") {
        prev.adoptNotice = formatLocal3dError("PROJECT_BUSY");
        shell.showToast(prev.adoptNotice, 4200);
        return;
      }
      if (
        isReplace &&
        (code === "SLOT_PREVIEW_EXPIRED" || code === "INVALID_SLOT_PREVIEW_TOKEN" || code === "SLOT_TARGET_CONFLICT")
      ) {
        prev.slotPreview = null;
        prev.adoptNotice = formatLocal3dError(err);
        shell.showToast(prev.adoptNotice, 4600);
        return;
      }
      if (code === "LOCAL_3D_CAS_CONFLICT") {
        const latestSnap = await context.projects.refreshSnapshot(prev.candidate.sessionId).catch(() => null);
        if (gen !== sessionGeneration || getPreviewState() !== prev) return;
        const slotBlocked = Boolean(prev.slotContext) || saveAsNew || isReplace;
        prev.adoptConflict = {
          latestRevision: latestSnap?.pointers.previewRev ?? snap.pointers.previewRev ?? 0,
          latestCasVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
          slotBlocked: Boolean(prev.slotContext) || isReplace,
        };
        prev.adoptNotice = prev.slotContext || isReplace
          ? tr(
              "项目版本已更新，该预览关联了特定槽位，请另存为新模型或在最新版本重新生成",
              "Project version changed. This slot-linked preview cannot replace the slot — save as a new model or regenerate on the latest version.",
            )
          : saveAsNew
            ? tr(
                "保存为新模型被拒绝或项目再次更新，已保留当前预览，请重试",
                "Could not save as new model (project updated again or slot-restricted). Preview preserved — retry if ready.",
              )
            : tr(
                "项目版本已更新，已保留当前预览，可重新保存为新模型：",
                "Project version changed. Preview preserved — save as a new model:",
              );
        if (!slotBlocked) {
          shell.showToast(formatLocal3dError("LOCAL_3D_CAS_CONFLICT"), 4200);
        } else {
          shell.showToast(prev.adoptNotice, 4600);
        }
        return;
      }
      prev.adoptNotice = formatLocal3dError(err);
      shell.showToast(prev.adoptNotice, 4600);
    } finally {
      if (getPreviewState() === prev) {
        prev.adopting = false;
      }
      render();
      hooks.syncStudio3dViewportControls();
    }
  }

  async function handleUndoSlotReplace(): Promise<void> {
    const notice = activeUndoNotice;
    const snap = projectState.snapshot;
    if (!notice || notice.undoing || typeof desktop.undoLocal3dSlotReplace !== "function") return;
    if (!snap || snap.project.projectId !== notice.projectId || snap.projectSessionId !== notice.sessionId) {
      activeUndoNotice = null;
      renderUndoBar();
      shell.showToast(formatLocal3dError("SESSION_CHANGED"), 3800);
      return;
    }
    const gen = sessionGeneration;
    notice.undoing = true;
    renderUndoBar();
    try {
      const res = await desktop.undoLocal3dSlotReplace({
        projectId: notice.projectId,
        sessionId: notice.sessionId,
        undoToken: notice.undoToken,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        writeToken: makeFreshLocal3dToken().replaceAll("-", ""),
      });
      if (gen !== sessionGeneration) return;
      if (!res.committed) {
        notice.undoing = false;
        shell.showToast(tr("未能撤销替换，请稍后重试", "Could not undo replacement yet. Please retry."), 3800);
        return;
      }
      activeUndoNotice = null;
      const latestSnap = await context.projects.refreshSnapshot(notice.sessionId).catch(() => null);
      if (gen !== sessionGeneration) return;
      context.revisions.renderVersionPopover();
      if (res.workspaceSyncPending || (latestSnap && shell.isSyncPendingSnapshot(latestSnap))) {
        projectState.workspaceSyncPending = true;
        shell.showToast(tr("撤销已提交，正在等待工作区同步", "Undo committed. Workspace sync pending."), 4600);
        return;
      }
      const restoredPath = res.restoredRelPath ?? notice.relPath;
      queueSlotPlaytest(notice.sessionId, res.revision);
      localState.studio3dSelectedKey = `file:${restoredPath}`;
      localState.studio3dActiveModel = null;
      hooks.resetWorkspaceMedia();
      await hooks.refreshWorkspaceMediaSection();
      if (gen !== sessionGeneration) return;
      shell.showToast(
        tr(`已撤销替换，恢复「${notice.title}」`, `Undid replacement and restored "${notice.title}"`),
        3400,
      );
    } catch (err) {
      if (gen !== sessionGeneration) return;
      const code = extractLocal3dErrorCode(err);
      if (code === "UNDO_TOKEN_EXPIRED" || code === "UNDO_TARGET_CONFLICT") {
        activeUndoNotice = null;
      } else if (activeUndoNotice === notice) {
        notice.undoing = false;
      }
      shell.showToast(formatLocal3dError(err), 4400);
    } finally {
      if (gen === sessionGeneration) {
        render();
        hooks.syncStudio3dViewportControls();
      }
    }
  }

  function dismissUndoNotice(): void {
    if (!activeUndoNotice) return;
    activeUndoNotice = null;
    renderUndoBar();
  }

  function renderUndoBar(): void {
    const bar = getById("studio3d-local3d-undo-bar");
    const textEl = getById("studio3d-local3d-undo-text");
    const undoBtn = getById<HTMLButtonElement>("btn-local3d-undo-replace");
    const dismissBtn = getById<HTMLButtonElement>("btn-local3d-undo-dismiss");
    if (!bar) return;

    const notice = activeUndoNotice;
    if (!notice) {
      bar.classList.add("hidden");
      return;
    }

    bar.classList.remove("hidden");
    if (textEl) {
      textEl.textContent = tr(`已替换「${notice.title}」`, `Replaced "${notice.title}"`);
    }
    if (undoBtn) {
      undoBtn.disabled = notice.undoing || shell.isAnyWriteRunning();
      undoBtn.textContent = notice.undoing ? tr("撤销中…", "Undoing…") : tr("撤销替换", "Undo Replace");
    }
    if (dismissBtn) {
      dismissBtn.disabled = notice.undoing;
    }
  }

  function renderIntentHintAndMenu(): void {
    const hintEl = getById("studio3d-intent-hint");
    const hintTextEl = getById("studio3d-intent-hint-text");
    const changeBtn = getById<HTMLButtonElement>("btn-studio3d-intent-change");
    const propBtn = getById<HTMLButtonElement>("btn-studio3d-intent-prop");
    const charBtn = getById<HTMLButtonElement>("btn-studio3d-intent-character");
    const vehicleBtn = getById<HTMLButtonElement>("btn-studio3d-intent-vehicle");
    const resetSep = getById("studio3d-intent-reset-sep");
    const resetBtn = getById<HTMLButtonElement>("btn-studio3d-intent-auto");

    if (intentState.mode !== "create") {
      hintEl?.classList.add("hidden");
      hooks.closeStudio3dPopovers("studio3d-intent-popover");
      return;
    }

    const intent = intentDebounceTimer === null
      ? resolveCurrentCreateIntent()
      : (cachedCreateIntent ?? resolveCurrentCreateIntent());
    const hintText = formatStudio3dIntentHint(intent);

    if (hintEl) {
      hintEl.classList.toggle("hidden", !hintText);
    }
    if (hintTextEl) {
      hintTextEl.textContent = hintText ?? "";
    }
    if (changeBtn) {
      changeBtn.textContent = tr("更改", "Change");
    }

    const syncIntentRadio = (btn: HTMLButtonElement | null, targetCategory: Ai3dCategoryPreset, label: string) => {
      if (!btn) return;
      const checked = intent.mappedCategory === targetCategory;
      btn.setAttribute("aria-checked", String(checked));
      const chk = btn.querySelector<HTMLElement>(".studio3d-menu-check");
      if (chk) chk.textContent = checked ? "✓" : "";
      setMenuItemLabel(btn, label);
    };
    syncIntentRadio(propBtn, "prop", tr("道具", "Prop"));
    syncIntentRadio(charBtn, "character", tr("角色", "Character"));
    syncIntentRadio(vehicleBtn, "vehicle", tr("载具", "Vehicle"));

    const showReset = intent.isManualOverride;
    resetSep?.classList.toggle("hidden", !showReset);
    if (resetBtn) {
      resetBtn.classList.toggle("hidden", !showReset);
      setMenuItemLabel(resetBtn, tr("恢复自动识别", "Reset to Auto"));
    }
  }

  function isReferenceImageBlocked(): { readonly blocked: boolean; readonly reason?: string } {
    if (!isLocalEngineActive()) return { blocked: false };
    if (localCaps && !localCaps.supportsInlineImages) {
      return { blocked: true, reason: getLocal3dEngineCopy().imageUnsupportedNote };
    }
    return { blocked: false };
  }

  function renderEngineIcon(kind: "cube" | "cloud" | "alert" | "spinner"): void {
    const iconSlot = getById("ai-3d-engine-icon");
    if (!iconSlot) return;
    iconSlot.replaceChildren();
    if (kind === "spinner") {
      const spin = document.createElement("span");
      spin.className = "studio3d-inline-spinner";
      spin.setAttribute("aria-hidden", "true");
      iconSlot.appendChild(spin);
      return;
    }
    iconSlot.appendChild(buildMonochromeIconSvg(kind) as unknown as Node);
  }

  function renderEngineHeaderAndGuide(route: Studio3dEngineRouteResult): void {
    const cloudCaps = hooks.getCloudCapabilities();
    const copy = getLocal3dEngineCopy();
    const isRefineLocked = intentState.mode === "refine" && isSupported();
    const cloudLabel = resolveCloudProviderShortName(cloudCaps);
    const badgeTextEl =
      getById("ai-3d-cap-badge-text") ??
      dom.ai3dCapBadge.querySelector<HTMLElement>(".studio3d-engine-text") ??
      dom.ai3dCapBadge;
    const chevronEl = getById("ai-3d-engine-chevron");

    // Clean semantic state — ZERO colored status dot classes!
    dom.ai3dCapBadge.classList.remove("saved", "warn", "probing");
    dom.ai3dCapBadge.classList.toggle("is-static", isRefineLocked);
    dom.ai3dCapBadge.dataset.engine = route.activeEngine;

    if (isRefineLocked) {
      dom.ai3dCapBadge.setAttribute("aria-disabled", "true");
      dom.ai3dCapBadge.removeAttribute("aria-haspopup");
      dom.ai3dCapBadge.tabIndex = -1;
      chevronEl?.classList.add("hidden");
      if (route.localReady) {
        dom.ai3dCapBadge.dataset.engineState = "locked";
        renderEngineIcon("cube");
        badgeTextEl.textContent = copy.localLockedLabel;
        dom.ai3dCapBadge.title = tr("优化已有模型时使用本机建模", "Refining an existing model uses Local Modeling");
      } else if (route.isProbing) {
        dom.ai3dCapBadge.dataset.engineState = "probing";
        renderEngineIcon("spinner");
        badgeTextEl.textContent = copy.localLockedLabel;
        dom.ai3dCapBadge.title = tr("正在检测本机 Blender 环境", "Checking local Blender environment");
      } else {
        dom.ai3dCapBadge.dataset.engineState = "fault";
        renderEngineIcon("alert");
        badgeTextEl.textContent = copy.localLockedLabel;
        dom.ai3dCapBadge.title = localCaps
          ? formatLocal3dReasonCode(localCaps.reasonCode)
          : tr("本机建模暂不可用", "Local modeling is currently unavailable");
      }
      return;
    }

    dom.ai3dCapBadge.removeAttribute("aria-disabled");
    dom.ai3dCapBadge.setAttribute("aria-haspopup", "menu");
    dom.ai3dCapBadge.tabIndex = 0;
    chevronEl?.classList.remove("hidden");

    if (route.bothUnavailable || dockAction(route) === "choose") {
      dom.ai3dCapBadge.dataset.engineState = "unconfigured";
      renderEngineIcon("cube");
      badgeTextEl.textContent = tt("studio3d.configService");
      dom.ai3dCapBadge.title = tt("studio3d.configServiceTitle");
    } else if (route.activeEngine === "local" && isSupported()) {
      if (route.localReady) {
        dom.ai3dCapBadge.dataset.engineState = "ready";
        renderEngineIcon("cube");
        badgeTextEl.textContent = copy.localTitle;
        dom.ai3dCapBadge.title = tr("当前引擎：Blender（点击切换）", "Active engine: Blender (click to switch)");
      } else if (route.isProbing) {
        dom.ai3dCapBadge.dataset.engineState = "probing";
        renderEngineIcon("spinner");
        badgeTextEl.textContent = copy.localTitle;
        dom.ai3dCapBadge.title = tr("正在检测本机 Blender 环境", "Checking local Blender environment");
      } else {
        dom.ai3dCapBadge.dataset.engineState = "fault";
        renderEngineIcon("alert");
        badgeTextEl.textContent = copy.localTitle;
        dom.ai3dCapBadge.title = localCaps
          ? formatLocal3dReasonCode(localCaps.reasonCode)
          : tr("本机建模暂不可用（点击查看选项）", "Local modeling unavailable (click for options)");
      }
    } else {
      dom.ai3dCapBadge.dataset.engineState = "ready";
      renderEngineIcon("cloud");
      badgeTextEl.textContent = cloudLabel;
      dom.ai3dCapBadge.title = tr(`当前引擎：${cloudLabel}（点击切换）`, `Active engine: ${cloudLabel} (click to switch)`);
    }
  }

  function createNativeMenuItem(params: {
    readonly role: "menuitemradio" | "menuitem";
    readonly label: string;
    readonly checked?: boolean;
    readonly disabled?: boolean;
    readonly engineOption?: Studio3dEngineId;
    readonly onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "studio3d-menu-item";
    btn.setAttribute("role", params.role);
    if (params.role === "menuitemradio") {
      btn.setAttribute("aria-checked", String(Boolean(params.checked)));
    }
    if (params.engineOption) {
      btn.dataset.engineOption = params.engineOption;
    }
    if (params.disabled) {
      btn.disabled = true;
    }
    const chk = document.createElement("span");
    chk.className = "studio3d-menu-check";
    chk.setAttribute("aria-hidden", "true");
    chk.textContent = params.checked ? "✓" : "";

    const text = document.createElement("span");
    text.className = "studio3d-menu-label";
    text.textContent = params.label;

    btn.append(chk, text);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (btn.disabled) return;
      params.onClick();
    });
    return btn;
  }

  function renderEnginePopover(route: Studio3dEngineRouteResult): void {
    const optionsEl = getById("studio3d-engine-options");
    if (!optionsEl) return;
    optionsEl.replaceChildren();

    const cloudCaps = hooks.getCloudCapabilities();
    const cloudConnected = Boolean(cloudCaps.model3dAvailable);
    const choosing = dockAction(route) === "choose";
    const cloudLabel = resolveCloudProviderShortName(cloudCaps);

    // Row 1: Cloud 3D provider (shows real provider name; never pretends connected if unconfigured)
    const cloudRowLabel = cloudConnected
      ? tr(`${cloudLabel}（云端）`, `${cloudLabel} (Cloud)`)
      : tr(`${cloudLabel}（未配置）`, `${cloudLabel} (Not Configured)`);
    optionsEl.appendChild(
      createNativeMenuItem({
        role: "menuitemradio",
        engineOption: "cloud",
        disabled: !cloudConnected,
        checked: !choosing && route.activeEngine === "cloud" && cloudConnected,
        label: cloudRowLabel,
        onClick: () => {
          presentedEngine = null;
          preferredCreateEngine = "cloud";
          explicitFaultNotice = null;
          getById("studio3d-local3d-error")?.classList.add("hidden");
          writeStudio3dEnginePreference(typeof window !== "undefined" ? window.localStorage : null, "cloud");
          hooks.closeStudio3dPopovers("studio3d-engine-popover", { restoreFocus: true });
          render();
          hooks.syncAi3dPromptLimit();
        },
      }),
    );

    // Row 2: Local Blender (when desktop supports local3d)
    if (isSupported()) {
      const localRowLabel = route.localReady
        ? tr("Blender（本机建模）", "Blender (Local)")
        : route.isProbing
          ? tr("Blender（检测中…）", "Blender (Checking…)")
          : tr("Blender（不可用）", "Blender (Unavailable)");
      optionsEl.appendChild(
        createNativeMenuItem({
          role: "menuitemradio",
          engineOption: "local",
          checked: !choosing && route.activeEngine === "local" && (route.localReady || route.isProbing),
          label: localRowLabel,
          onClick: () => {
            if (!route.localReady && !route.isProbing) {
              explicitFaultNotice = { reasonCode: localCaps?.reasonCode ?? "no_blender" };
              hooks.closeStudio3dPopovers("studio3d-engine-popover", { restoreFocus: true });
              render();
              return;
            }
            presentedEngine = null;
            preferredCreateEngine = "local";
            explicitFaultNotice = null;
            writeStudio3dEnginePreference(typeof window !== "undefined" ? window.localStorage : null, "local");
            hooks.closeStudio3dPopovers("studio3d-engine-popover", { restoreFocus: true });
            if (!localCaps || localCaps.reasonCode === "probing") {
              void refreshCapabilities(true);
            }
            render();
            hooks.syncAi3dPromptLimit();
          },
        }),
      );
    }

    // Hairline separator
    const sep = document.createElement("div");
    sep.className = "studio3d-menu-sep";
    sep.setAttribute("role", "separator");
    optionsEl.appendChild(sep);

    // Dynamic single-line recovery actions ONLY when local probe failed / fault
    if (isSupported() && localCaps && !localCaps.eligible && localCaps.reasonCode !== "probing") {
      if (localCaps.reasonCode === "no_chat_model") {
        optionsEl.appendChild(
          createNativeMenuItem({
            role: "menuitem",
            label: tr("设置对话模型…", "Configure Chat Model…"),
            onClick: () => {
              hooks.closeStudio3dPopovers("studio3d-engine-popover");
              void context.settings.openAiSettingsModal("agent");
            },
          }),
        );
      } else if (localCaps.reasonCode === "no_blender" || localCaps.reasonCode === "no_gltf_exporter") {
        optionsEl.appendChild(
          createNativeMenuItem({
            role: "menuitem",
            label: tr("下载 Blender…", "Download Blender…"),
            onClick: () => {
              hooks.closeStudio3dPopovers("studio3d-engine-popover", { restoreFocus: true });
              void desktop.openExternalUrl?.({ url: BLENDER_DOWNLOAD_URL });
            },
          }),
        );
      }
      optionsEl.appendChild(
        createNativeMenuItem({
          role: "menuitem",
          label: tr("重新检测", "Recheck"),
          disabled: localProbing,
          onClick: () => {
            hooks.closeStudio3dPopovers("studio3d-engine-popover", { restoreFocus: true });
            void refreshCapabilities(true);
          },
        }),
      );
    }

    // Row 3: 3D Service Settings…
    optionsEl.appendChild(
      createNativeMenuItem({
        role: "menuitem",
        label: tr("3D 服务设置…", "3D Service Settings…"),
        onClick: () => {
          hooks.closeStudio3dPopovers("studio3d-engine-popover");
          void context.settings.openAiSettingsModal("providers", undefined, {
            providerFilter: "model3d",
          });
        },
      }),
    );
  }

  function renderElapsedTime(): void {
    const elapsed = getById("studio3d-local3d-elapsed");
    if (!elapsed) return;
    const job = currentRunningJob();
    const seconds = job ? Math.floor((Date.now() - job.startedAt) / 1000) : 0;
    elapsed.textContent = seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
  }

  function renderProgressCapsule(): void {
    const bar = getById("studio3d-local3d-progress");
    const stageEl = getById("studio3d-local3d-stage");
    const queuePill = getById("studio3d-local3d-queue-pill");
    const cancelBtn = getById<HTMLButtonElement>("btn-local3d-cancel");
    if (!bar) return;

    const job = currentRunningJob();
    if (!job) {
      clearInterval(progressTimer);
      progressTimer = undefined;
    } else if (!progressTimer) {
      let ticks = 0;
      progressTimer = setInterval(() => {
        renderElapsedTime();
        if (++ticks % 10 === 0) {
          for (const active of activeJobs.values()) void backfillJobState(active, sessionGeneration);
        }
      }, 1000);
    }
    renderElapsedTime();
    if (!job && !pendingStart) {
      bar.classList.add("hidden");
      return;
    }

    bar.classList.remove("hidden");
    const stageText = job ? formatLocal3dStage(job.stage) : tr("正在提交…", "Submitting…");
    const label = job?.label ?? pendingStart?.label;
    if (stageEl) {
      stageEl.textContent = label ? `${stageText} · ${label}` : stageText;
    }
    const extraQueued = Math.max(0, activeJobs.size - 1);
    if (queuePill) {
      if (extraQueued > 0) {
        queuePill.textContent = tr(`+${extraQueued} 排队中`, `+${extraQueued} queued`);
        queuePill.classList.remove("hidden");
      } else if (queuedJobCount() > 0 && job?.stage === "queued") {
        queuePill.textContent = tr("队列中", "Queued");
        queuePill.classList.remove("hidden");
      } else {
        queuePill.classList.add("hidden");
      }
    }
    if (cancelBtn) {
      cancelBtn.disabled = !job || job.cancelling;
      cancelBtn.textContent = job?.cancelling ? tr("取消中…", "Cancelling…") : tr("取消", "Cancel");
    }
  }

  function renderPreviewBar(): void {
    const bar = getById("studio3d-local3d-preview");
    const badgeEl = getById("studio3d-local3d-badge");
    const statsEl = getById("studio3d-local3d-stats");
    const discardBtn = getById<HTMLButtonElement>("btn-local3d-discard");
    const compareBtn = getById<HTMLButtonElement>("btn-local3d-compare");
    const comparePrevBtn = getById<HTMLButtonElement>("btn-local3d-compare-prev");
    const paramsBtn = getById<HTMLButtonElement>("btn-local3d-params");
    const refineBtn = getById<HTMLButtonElement>("btn-local3d-refine");
    const menuSaveNewBtn = getById<HTMLButtonElement>("btn-local3d-menu-save-new");
    const adoptBtn = getById<HTMLButtonElement>("btn-local3d-adopt");
    const moreBtn = getById<HTMLButtonElement>("btn-local3d-preview-more");
    const noticeRow = getById("studio3d-local3d-preview-notice");
    const noticeText = getById("studio3d-local3d-preview-notice-text");
    const saveAsNewBtn = getById<HTMLButtonElement>("btn-local3d-save-as-new");
    if (!bar) return;

    const prev = getPreviewState();
    const viewingThisPreview = Boolean(
      prev &&
      (localState.studio3dActiveModel?.isUnsavedLocalPreview ||
        localState.studio3dSelectedKey?.startsWith("local3d:")),
    );
    if (!prev || !viewingThisPreview) {
      bar.classList.add("hidden");
      return;
    }

    bar.classList.remove("hidden");

    // Plain bold text status — ZERO colored pills!
    if (badgeEl) {
      badgeEl.className = "studio3d-local3d-badge";
      if (prev.workspaceSyncPending) {
        badgeEl.textContent = tr("已提交 · 等待同步", "Committed · Sync Pending");
      } else if (prev.compareMode === "original") {
        badgeEl.textContent = tr("正在对比原版", "Viewing Original");
      } else if (prev.compareMode === "previous") {
        badgeEl.textContent = tr("正在对比上一版", "Viewing Previous");
      } else if (!prev.candidate.adoptable) {
        badgeEl.textContent = tr("待修改", "Needs Refinement");
      } else {
        badgeEl.textContent = tr("未保存", "Unsaved");
      }
    }

    if (statsEl) {
      const parts: string[] = [];
      if (prev.compareMode === "original") {
        const origSummary = formatLocal3dStatsSummary(prev.originalStats ?? prev.candidate.before);
        if (origSummary) parts.push(origSummary);
        parts.push(formatBytes((prev.originalBytes ?? prev.bytes).byteLength));
      } else if (prev.compareMode === "previous") {
        const beforeSummary = formatLocal3dStatsSummary(prev.candidate.before);
        if (beforeSummary) parts.push(beforeSummary);
        parts.push(formatBytes((prev.beforeBytes ?? prev.bytes).byteLength));
      } else {
        const summary = formatLocal3dStatsSummary(prev.candidate.stats, prev.candidate.before);
        if (summary) parts.push(summary);
        if (prev.slotPreview?.compatible) {
          const fitSummary = formatLocal3dSlotPreviewSummary(prev.slotPreview);
          if (fitSummary) parts.push(fitSummary);
        }
        parts.push(formatBytes(prev.bytes.byteLength));
      }
      statsEl.textContent = parts.join(" · ");
    }

    if (localState.studio3dActiveModel?.isUnsavedLocalPreview) {
      const headSub = formatLocal3dPreviewHeadSubtitle(prev.candidate.category, prev.compareMode);
      localState.studio3dActiveModel.metaFallback = headSub;
      if (hooks.setViewportOrigin && !prev.viewerError) {
        hooks.setViewportOrigin(headSub);
      } else {
        const originEl = getById("studio3d-origin");
        if (originEl && !prev.viewerError) originEl.textContent = headSub;
      }
    }

    const hasParams = Boolean(prev.candidate.params && Object.keys(prev.candidate.params).length > 0);
    const hasOriginalCompare = Boolean(prev.candidate.rootTarget && typeof desktop.readLocal3dOriginal === "function");
    const hasParent = Boolean(prev.candidate.parentCandidateId);
    const showCompareBtn = hasOriginalCompare || hasParent;
    const hasSlotTarget = Boolean(
      prev.candidate.rootTarget?.canReplaceSlot &&
      prev.candidate.rootTarget.slotIds.length > 0 &&
      typeof desktop.prepareLocal3dSlotPreview === "function",
    );
    const slotReplaceReady = canReplaceSlotPreview(prev);

    if (compareBtn) {
      compareBtn.classList.toggle("hidden", !showCompareBtn);
      compareBtn.disabled = prev.beforeLoading || prev.originalLoading || prev.adopting;
      compareBtn.textContent = prev.originalLoading || prev.beforeLoading
        ? tr("加载原版…", "Loading…")
        : prev.compareMode !== "none"
          ? tr("返回当前版", "Back to Latest")
          : hasOriginalCompare
            ? tr("对比原版", "Compare Original")
            : tr("对比上一版", "Compare Previous");
    }

    if (comparePrevBtn) {
      const showComparePrevMenu = hasOriginalCompare && hasParent && !prev.adopted;
      comparePrevBtn.classList.toggle("hidden", !showComparePrevMenu);
      comparePrevBtn.disabled = prev.beforeLoading || prev.originalLoading || prev.adopting;
      setMenuItemLabel(
        comparePrevBtn,
        prev.compareMode === "previous"
          ? tr("返回当前版", "Back to Latest")
          : tr("对比上一版", "Compare Previous"),
      );
    }

    if (paramsBtn) {
      paramsBtn.classList.toggle("hidden", !hasParams || prev.adopted);
      paramsBtn.disabled = prev.adopting || activeJobs.size >= 2;
      setMenuItemLabel(paramsBtn, tr("调整参数…", "Adjust Params…"));
    }

    if (refineBtn) {
      const isRefiningThisPreview = Boolean(
        intentState.mode === "refine" &&
        intentState.target.kind === "candidate" &&
        intentState.target.candidateId === prev.candidate.candidateId,
      );
      refineBtn.classList.toggle("hidden", prev.adopted || isRefiningThisPreview);
      refineBtn.classList.toggle("is-active", isRefiningThisPreview);
      refineBtn.setAttribute("aria-pressed", String(isRefiningThisPreview));
      refineBtn.disabled = prev.adopting || activeJobs.size >= 2;
      setMenuItemLabel(refineBtn, tr("继续修改", "Refine"));
    }

    if (menuSaveNewBtn) {
      menuSaveNewBtn.classList.toggle("hidden", prev.adopted || !slotReplaceReady);
      menuSaveNewBtn.disabled = !canAdoptCurrentPreview(false, "save_new");
      setMenuItemLabel(menuSaveNewBtn, tr("保存为新模型", "Save as New Model"));
    }

    if (discardBtn) {
      discardBtn.classList.toggle("hidden", prev.adopted);
      discardBtn.disabled = Boolean(pendingStart) || prev.adopting;
      setMenuItemLabel(discardBtn, tr("丢弃", "Discard"));
    }

    if (moreBtn) {
      moreBtn.classList.toggle("hidden", prev.adopted);
      moreBtn.disabled = prev.adopting;
    }

    if (adoptBtn) {
      const primaryDisposition: AdoptLocal3dDisposition = slotReplaceReady ? "replace_slot" : "save_new";
      const saveReady =
        !(hasSlotTarget && prev.slotPreviewLoading) &&
        canAdoptCurrentPreview(false, primaryDisposition);
      adoptBtn.disabled = !saveReady;
      if (prev.workspaceSyncPending) {
        adoptBtn.textContent = tr("等待同步", "Sync Pending");
        adoptBtn.title = tr("模型已提交，正在等待工作区同步，请勿重复提交", "Committed and waiting for workspace sync. Do not resubmit.");
      } else if (prev.adopting) {
        adoptBtn.textContent = slotReplaceReady ? tr("替换中…", "Replacing…") : tr("保存中…", "Saving…");
        adoptBtn.title = "";
      } else if (hasSlotTarget && prev.slotPreviewLoading) {
        adoptBtn.textContent = tr("适配校验中…", "Checking Slot…");
        adoptBtn.title = tr("正在校验该预览与目标槽位的适配性", "Checking slot compatibility for this preview");
      } else if (slotReplaceReady) {
        adoptBtn.textContent = tr("替换当前模型", "Replace Current Model");
        if (!prev.viewerLoaded && !prev.viewerError) {
          adoptBtn.title = tr("等待 3D 视口加载完成后可替换", "Wait for the 3D viewport to finish loading before replacing");
        } else if (prev.viewerError) {
          adoptBtn.title = tr("3D 预览加载失败，请继续修改或丢弃", "3D preview failed to load. Refine or discard.");
        } else if (prev.compareMode !== "none") {
          adoptBtn.title = tr("请先返回当前版再替换", "Return to the latest version before replacing");
        } else if (activeJobs.size > 0) {
          adoptBtn.title = tr("正在重新构建新版本，请等待完成或取消后再替换", "Wait for the active rebuild to finish or cancel before replacing");
        } else {
          adoptBtn.title = tr("替换当前游戏槽位模型（支持一键撤销替换）", "Replace the current slot model (supports one-click undo)");
        }
      } else {
        adoptBtn.textContent = prev.candidate.staticAdoptable && !prev.slotContext && !prev.candidate.rootTarget?.slotIds.length
          ? tr("保存静态模型", "Save Static Model") : tr("保存为新模型", "Save as New Model");
        if (!prev.viewerLoaded && !prev.viewerError) {
          adoptBtn.title = tr("等待 3D 视口加载完成后可保存", "Wait for the 3D viewport to finish loading before saving");
        } else if (prev.viewerError) {
          adoptBtn.title = tr("3D 预览加载失败，请继续修改或丢弃", "3D preview failed to load. Refine or discard.");
        } else if (!prev.candidate.adoptable) {
          adoptBtn.title = formatLocal3dUnadoptableReason(prev.candidate);
        } else if (prev.compareMode !== "none") {
          adoptBtn.title = tr("请先返回当前版再保存", "Return to the latest version before saving");
        } else if (activeJobs.size > 0) {
          adoptBtn.title = tr("正在重新构建新版本，请等待完成或取消后再保存", "Wait for the active rebuild to finish or cancel before saving");
        } else {
          adoptBtn.title = tr("将此预览保存为项目中的新模型文件", "Save this preview as a new model file in the project");
        }
      }
    }

    const staticCopy = !prev.candidate.adoptable && prev.candidate.staticAdoptable === true;
    const unadoptableMsg = staticCopy
      ? tr("当前模型不满足槽位动作要求，可另存静态模型，原槽位保持不变", "This model lacks the required movement. Saving a static copy leaves the slot unchanged.")
      : !prev.candidate.adoptable ? formatLocal3dUnadoptableReason(prev.candidate) : "";
    const slotIncompatibleMsg =
      prev.slotPreview && !prev.slotPreview.compatible
        ? formatLocal3dSlotPreviewIssues(prev.slotPreview.issues)
        : "";
    const effectiveNotice =
      prev.adoptNotice || prev.viewerError || unadoptableMsg || slotIncompatibleMsg || prev.slotPreviewError || null;
    const showSaveAsNew = !prev.adopted && (prev.adoptConflict ? !prev.adoptConflict.slotBlocked : staticCopy);

    if (noticeRow && noticeText) {
      noticeRow.classList.toggle("hidden", !effectiveNotice);
      if (effectiveNotice) {
        noticeText.textContent = effectiveNotice;
      }
    }
    if (saveAsNewBtn) {
      saveAsNewBtn.classList.toggle("hidden", !showSaveAsNew);
      saveAsNewBtn.disabled = !canAdoptCurrentPreview(staticCopy, "save_new");
      saveAsNewBtn.textContent = prev.adopting
        ? tr("保存中…", "Saving…")
        : staticCopy ? tr("另存静态模型", "Save Static Copy") : tr("保存为新模型", "Save as New Model");
    }
  }

  function renderParamsPopover(): void {
    const listEl = getById("studio3d-local3d-params-list");
    const applyBtn = getById<HTMLButtonElement>("btn-local3d-params-apply");
    const resetBtn = getById<HTMLButtonElement>("btn-local3d-params-reset");
    if (!listEl) return;

    const source = getActiveParamSource();
    if (!source) {
      listEl.replaceChildren();
      lastRenderedParamCandidateId = null;
      if (applyBtn) applyBtn.disabled = true;
      return;
    }

    const { params, draft } = source;
    const locale = getActiveWorkbenchLocale();
    const needsRebuild =
      lastRenderedParamCandidateId !== source.key ||
      lastRenderedParamLocale !== locale;

    const syncButtons = () => {
      const changed = collectChangedLocal3dParams(params, draft);
      if (applyBtn) {
        applyBtn.disabled = !changed || Boolean(pendingStart) || activeJobs.size >= 2 || source.disabled;
      }
      if (resetBtn) {
        resetBtn.disabled = !changed || source.disabled;
      }
    };

    if (!needsRebuild) {
      syncButtons();
      return;
    }

    lastRenderedParamCandidateId = source.key;
    lastRenderedParamLocale = locale;
    listEl.replaceChildren();

    for (const [key, spec] of Object.entries(params)) {
      const row = document.createElement("div");
      row.className = "studio3d-param-row";
      row.dataset.paramKey = key;

      const labelEl = document.createElement("label");
      labelEl.className = "studio3d-param-label";
      labelEl.textContent = formatLocal3dParamLabel(key);

      if (spec.type === "number") {
        const header = document.createElement("div");
        header.className = "studio3d-param-head";
        const valEl = document.createElement("span");
        valEl.className = "studio3d-param-val";
        const currentVal = typeof draft[key] === "number" ? (draft[key] as number) : spec.value;
        const step = smartNumberStep(spec.min, spec.max);
        const decimals = step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
        valEl.textContent = currentVal.toFixed(decimals);
        header.append(labelEl, valEl);

        const slider = document.createElement("input");
        slider.type = "range";
        slider.className = "studio3d-param-range";
        slider.min = String(spec.min);
        slider.max = String(spec.max);
        slider.step = String(step);
        slider.value = String(currentVal);
        slider.style.setProperty?.("--slider-pct", computeLocal3dSliderPct(currentVal, spec.min, spec.max));
        slider.addEventListener("input", () => {
          const parsed = Number(slider.value);
          if (!Number.isFinite(parsed)) return;
          draft[key] = parsed;
          valEl.textContent = parsed.toFixed(decimals);
          slider.style.setProperty?.("--slider-pct", computeLocal3dSliderPct(parsed, spec.min, spec.max));
          syncButtons();
        });
        row.append(header, slider);
      } else if (spec.type === "color") {
        row.classList.add("is-inline");
        const colorWrap = document.createElement("div");
        colorWrap.className = "studio3d-param-color-wrap";
        const currentHex = typeof draft[key] === "string" ? (draft[key] as string) : spec.value;
        const hexLabel = document.createElement("span");
        hexLabel.className = "studio3d-param-hex";
        hexLabel.textContent = currentHex.toUpperCase();

        const picker = document.createElement("input");
        picker.type = "color";
        picker.className = "studio3d-param-color";
        picker.value = HEX_COLOR_RE.test(currentHex) ? currentHex : spec.value;
        picker.addEventListener("input", () => {
          const next = picker.value.toLowerCase();
          draft[key] = next;
          hexLabel.textContent = next.toUpperCase();
          syncButtons();
        });
        colorWrap.append(hexLabel, picker);
        row.append(labelEl, colorWrap);
      } else if (spec.type === "boolean") {
        row.classList.add("is-inline");
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.className = "studio3d-param-check";
        toggle.checked = typeof draft[key] === "boolean" ? (draft[key] as boolean) : spec.value;
        toggle.addEventListener("change", () => {
          draft[key] = toggle.checked;
          syncButtons();
        });
        row.append(labelEl, toggle);
      }

      listEl.appendChild(row);
    }

    syncButtons();
  }

  function renderReferentialGuard(): void {
    const guardEl = getById("studio3d-referential-guard");
    const msgEl = getById("studio3d-ref-guard-text");
    const refineBtn = getById<HTMLButtonElement>("btn-studio3d-ref-guard-refine");
    const visualRemakeBtn = getById<HTMLButtonElement>("btn-studio3d-ref-guard-visual-remake");
    const newBtn = getById<HTMLButtonElement>("btn-studio3d-ref-guard-new");
    const chatBtn = getById<HTMLButtonElement>("btn-studio3d-ref-guard-chat");
    const cancelBtn = getById<HTMLButtonElement>("btn-studio3d-ref-guard-cancel");
    if (!guardEl || !msgEl) return;

    const guard = pendingReferentialGuard;
    if (!guard) {
      guardEl.classList.add("hidden");
      return;
    }

    guardEl.classList.remove("hidden");
    if (guard.targetEditable) {
      msgEl.textContent = tr(
        `当前在新建模式，描述提到了「${guard.targetTitle}」。要基于它优化还是新建？`,
        `You are in Create mode, and your prompt refers to "${guard.targetTitle}". Refine it or create a new model?`,
      );
      if (refineBtn) {
        refineBtn.classList.remove("hidden");
        refineBtn.textContent = tr(`优化 ${guard.targetTitle}`, `Refine ${guard.targetTitle}`);
      }
      visualRemakeBtn?.classList.add("hidden");
      chatBtn?.classList.add("hidden");
      if (newBtn) {
        newBtn.textContent = tr("仍按新模型生成", "Generate as New Model");
      }
    } else {
      msgEl.textContent = guard.targetRelPath ? tr(
        `「${guard.targetTitle}」暂无可编辑源码，无法原地修改。可按外观参考新建一版，或带入对话由 AI 协同修改。`,
        `"${guard.targetTitle}" has no editable source and cannot be modified in place. Create a new model using its appearance as reference, or send it to chat.`,
      ) : tr(
        `「${guard.targetTitle}」是云端预览，无法原地修改。可按外观参考或描述新建模型。`,
        `"${guard.targetTitle}" is a cloud preview. Create a new model from its appearance or your description.`,
      );
      refineBtn?.classList.add("hidden");
      if (visualRemakeBtn) {
        visualRemakeBtn.classList.remove("hidden");
        visualRemakeBtn.textContent = tr("按外观参考新建", "Create Using Appearance Reference");
      }
      if (chatBtn) {
        chatBtn.classList.toggle("hidden", !guard.targetRelPath);
        chatBtn.textContent = tr("带入对话修改", "Send to Chat");
      }
      if (newBtn) {
        newBtn.textContent = tr("直接按描述新建", "Create from Description");
      }
    }
    if (cancelBtn) {
      cancelBtn.textContent = tr("取消", "Cancel");
    }
  }

  function configureDockNote(params: {
    readonly show: boolean;
    readonly isAlert?: boolean | undefined;
    readonly text?: string | undefined;
    readonly actionLabel?: string | undefined;
    readonly onAction?: (() => void) | undefined;
  }): void {
    const noteBar = getById("studio3d-local3d-dock-note");
    const noteIcon = getById("studio3d-local3d-dock-note-icon");
    const noteText = getById("studio3d-local3d-dock-note-text");
    const noteAction = getById<HTMLButtonElement>("btn-local3d-dock-note-action");
    if (!noteBar || !noteText) return;

    if (!params.show || !params.text) {
      noteText.textContent = "";
      noteBar.classList.add("hidden");
      noteBar.classList.remove("is-warn");
      noteIcon?.classList.add("hidden");
      noteAction?.classList.add("hidden");
      return;
    }

    noteBar.classList.remove("hidden");
    noteBar.classList.toggle("is-warn", Boolean(params.isAlert));
    if (noteIcon) {
      noteIcon.replaceChildren();
      if (params.isAlert) {
        noteIcon.appendChild(buildMonochromeIconSvg("alert") as unknown as Node);
        noteIcon.classList.remove("hidden");
      } else {
        noteIcon.classList.add("hidden");
      }
    }
    noteText.textContent = params.text;
    if (noteAction) {
      if (params.actionLabel && params.onAction) {
        noteAction.classList.remove("hidden");
        noteAction.textContent = params.actionLabel;
        noteAction.onclick = params.onAction;
      } else {
        noteAction.classList.add("hidden");
        noteAction.onclick = null;
      }
    }
  }

  function resolveLocalFaultAction(reasonCode: Local3dCapabilities["reasonCode"]): {
    readonly label: string;
    readonly run: () => void;
  } {
    if (reasonCode === "no_chat_model") {
      return {
        label: tr("设置对话模型…", "Configure Chat Model…"),
        run: () => void context.settings.openAiSettingsModal("agent"),
      };
    }
    if (reasonCode === "no_blender" || reasonCode === "no_gltf_exporter") {
      return {
        label: tr("下载 Blender ↗", "Download Blender ↗"),
        run: () => void desktop.openExternalUrl?.({ url: BLENDER_DOWNLOAD_URL }),
      };
    }
    return {
      label: tr("重新检测", "Recheck"),
      run: () => void refreshCapabilities(true),
    };
  }

  function renderDockLocalState(route: Studio3dEngineRouteResult): void {
    const isLocal = route.activeEngine === "local" && isSupported();
    const copy = getLocal3dEngineCopy();
    const editTarget = getEditTarget();
    const action = dockAction(route);
    const activePrev = getPreviewState();
    const viewingActivePreview = Boolean(
      activePrev &&
      !activePrev.adopted &&
      (localState.studio3dActiveModel?.isUnsavedLocalPreview ||
        localState.studio3dSelectedKey?.startsWith("local3d:")),
    );

    // 1. Target header row — ONLY visible in Refine mode!
    const editBar = getById("studio3d-local3d-edit-bar");
    const editText = getById("studio3d-local3d-edit-text");
    const editParamsBtn = getById<HTMLButtonElement>("btn-local3d-edit-params");
    const editExitBtn = getById<HTMLButtonElement>("btn-local3d-edit-exit");
    const sourceRefTarget = editTarget?.kind === "source-ref" ? editTarget : null;
    const sourceHasParams = Boolean(sourceRefTarget?.params && Object.keys(sourceRefTarget.params).length > 0);
    const isParamsOnlyTarget = sourceRefTarget?.editKind === "params_only";
    if (editBar && editText) {
      const showEdit = Boolean(editTarget);
      editBar.classList.toggle("hidden", !showEdit);
      if (showEdit && editTarget) {
        editText.textContent = tr(`优化 ${editTarget.title}`, `Refine ${editTarget.title}`);
      }
    }
    if (editParamsBtn) {
      editParamsBtn.classList.toggle("hidden", !sourceHasParams || viewingActivePreview);
      editParamsBtn.disabled = Boolean(pendingStart) || activeJobs.size >= 2;
      editParamsBtn.textContent = tr("调整参数…", "Adjust Params…");
    }
    if (editExitBtn) {
      editExitBtn.textContent = tr("新建 3D", "New 3D");
    }

    // 2. Conditional auto-intent hint & 3-item override menu (replaces permanent 3-way segmented control)
    renderIntentHintAndMenu();

    // 3. Referential confirmation guard
    renderReferentialGuard();

    // 4. Single restrained Dock note (strictly priority-ordered; silent when healthy!)
    const refImage = hooks.getSelectedReferenceImage();
    const refBlocked = isReferenceImageBlocked();
    const effectiveCategory =
      editTarget?.kind === "candidate" || editTarget?.kind === "source-ref"
        ? editTarget.category
        : editTarget?.kind === "saved-asset" && editTarget.category
          ? editTarget.category
          : (cachedCreateIntent?.mappedCategory ?? hooks.getSelectedCategory());

    if (action === "choose") {
      configureDockNote({ show: true, text: tt("studio3d.engineChanged") });
    } else if (action === "setup" && (setupHintRequested || presentedEngine)) {
      configureDockNote({ show: true, text: tt("studio3d.unavailable") });
    } else if (action === "checking" && setupHintRequested) {
      configureDockNote({ show: true, text: tt("studio3d.localProbing") });
    } else if (pendingReferentialGuard) {
      configureDockNote({ show: false });
    } else if (pendingSwitchOffer) {
      const offer = pendingSwitchOffer;
      configureDockNote({
        show: true,
        text: tr("当前草稿已保留", "Current draft preserved"),
        actionLabel: tr(`改为优化 ${offer.title}`, `Refine ${offer.title}`),
        onAction: () => {
          pendingSwitchOffer = null;
          if (offer.kind === "source-ref") {
            startSourceRefRefine(offer, { preserveDraft: true });
          } else if (offer.kind === "saved-asset") {
            startSavedAssetRefine(offer.assetRelPath, offer.title, { preserveDraft: true });
          } else {
            enterPreviewRefineMode({ preserveDraft: true });
          }
        },
      });
    } else if (explicitFaultNotice && isSupported() && (!localCaps || !localCaps.eligible)) {
      const reasonCode = localCaps?.reasonCode ?? explicitFaultNotice.reasonCode;
      const act = resolveLocalFaultAction(reasonCode);
      configureDockNote({
        show: true,
        isAlert: true,
        text: formatLocal3dReasonCode(reasonCode),
        actionLabel: act.label,
        onAction: act.run,
      });
    } else if (isParamsOnlyTarget && sourceRefTarget) {
      const isTooLarge = sourceRefTarget.reasonCode === "script_too_large_for_text_edit";
      configureDockNote({
        show: true,
        text: isTooLarge
          ? tr(
              "该模型源码超过文本编辑上限，仅支持参数微调重建",
              "The source exceeds the text-edit limit. Only parameter adjustments are supported.",
            )
          : tr(
              "该模型为参数化配方，点击「调整参数…」可直接微调并重建",
              "Parametric recipe model — click \"Adjust Params…\" to tweak and rebuild",
            ),
        ...(sourceHasParams
          ? {
              actionLabel: tr("调整参数…", "Adjust Params…"),
              onAction: () => {
                if (hooks.openStudio3dPopover) {
                  hooks.openStudio3dPopover("studio3d-local3d-params-popover");
                } else {
                  hooks.toggleStudio3dPopover("studio3d-local3d-params-popover");
                }
              },
            }
          : {}),
      });
    } else if (editTarget && isSupported() && !route.localReady && !route.isProbing) {
      const reasonCode = localCaps?.reasonCode ?? "no_blender";
      const act = resolveLocalFaultAction(reasonCode);
      configureDockNote({
        show: true,
        isAlert: true,
        text: formatLocal3dReasonCode(reasonCode),
        actionLabel: act.label,
        onAction: act.run,
      });
    } else if (action === "setup") {
      configureDockNote({ show: true, text: tt("studio3d.importHint") });
    } else if (!editTarget && isLocal && !route.localReady && !route.isProbing) {
      const reasonCode = localCaps?.reasonCode ?? "no_blender";
      const act = resolveLocalFaultAction(reasonCode);
      configureDockNote({
        show: true,
        isAlert: true,
        text: formatLocal3dReasonCode(reasonCode),
        actionLabel: act.label,
        onAction: act.run,
      });
    } else if (isLocal && refBlocked.blocked && refImage) {
      configureDockNote({
        show: true,
        isAlert: true,
        text: tr(
          "当前对话模型不支持图片输入，请先移除参考图后再生成",
          "Active chat model does not support image input. Remove the reference image first.",
        ),
        actionLabel: tr("移除参考图", "Remove Reference"),
        onAction: () => hooks.clearSelectedReferenceImage(),
      });
    } else if (pendingReferentialGuard) {
      configureDockNote({ show: false });
    } else if (boundaryNoticeTarget && intentState.mode === "create") {
      const target = boundaryNoticeTarget;
      configureDockNote({
        show: true,
        text: tr(
          `「${target.title}」暂无可编辑源码，无法原地修改`,
          `"${target.title}" has no editable source and cannot be modified in place`,
        ),
        actionLabel: hooks.insertInstructionIntoComposer ? tr("带入对话", "Send to Chat") : undefined,
        onAction: hooks.insertInstructionIntoComposer
          ? () => {
              const instruction = tr(
                `请帮我修改项目里的 3D 模型「${target.title}」（\`${target.relPath}\`）：`,
                `Please modify the project 3D model "${target.title}" (\`${target.relPath}\`): `,
              );
              hooks.insertInstructionIntoComposer!(instruction, target.relPath);
            }
          : undefined,
      });
    } else if (
      intentState.mode === "create" &&
      viewedAsset?.kind === "workspace-file" &&
      viewedAsset.editable &&
      !viewedAsset.userSelected
    ) {
      const v = viewedAsset;
      configureDockNote({
        show: true,
        text: tr(`当前展示「${v.title}」`, `Viewing "${v.title}"`),
        actionLabel: tr("优化此模型", "Refine Model"),
        onAction: () => startSavedAssetRefine(v.relPath, v.title),
      });
    } else if (isLocal && effectiveCategory === "character") {
      configureDockNote({
        show: true,
        text: copy.characterStaticNote,
      });
    } else if (
      isLocal &&
      route.localReady &&
      localCaps?.modelDataLocality === "remote" &&
      localCaps.activeModelLabel &&
      dismissedRemoteLocalityKey !== localCaps.activeModelLabel
    ) {
      const modelKey = localCaps.activeModelLabel;
      configureDockNote({
        show: true,
        text: formatLocal3dLocalityNote(localCaps, Boolean(refImage)),
        actionLabel: tr("知道了", "Got it"),
        onAction: () => {
          markRemoteLocalitySeen(modelKey);
          render();
        },
      });
    } else {
      configureDockNote({ show: false });
    }

    // 5. Reference image trigger guard
    const refToggleBtn = getById<HTMLButtonElement>("btn-ai-3d-ref-toggle");
    const refProjectBtn = getById<HTMLButtonElement>("btn-ai-3d-ref-project");
    const refLocalBtn = getById<HTMLButtonElement>("btn-ai-3d-ref-local");
    if (refToggleBtn) {
      if (isLocal && refBlocked.blocked) {
        refToggleBtn.disabled = true;
        refToggleBtn.title = copy.imageUnsupportedNote;
        refToggleBtn.classList.add("is-unsupported");
      } else {
        refToggleBtn.classList.remove("is-unsupported");
        refToggleBtn.title = "";
        refToggleBtn.disabled = localState.ai3dBusy || activeJobs.size >= 2;
      }
    }
    if (isLocal && refBlocked.blocked) {
      if (refProjectBtn) refProjectBtn.disabled = true;
      if (refLocalBtn) refLocalBtn.disabled = true;
    }

    // 6. Prompt placeholder & honest single-primary CTA copy
    if (dom.ai3dPromptInput) {
      if (isParamsOnlyTarget) {
        dom.ai3dPromptInput.placeholder = tr(
          "此模型仅支持通过「调整参数…」微调重建",
          "This model only supports rebuilding via \"Adjust Params…\"",
        );
      } else if (editTarget?.kind === "candidate") {
        dom.ai3dPromptInput.placeholder = tr(
          "继续补充修改要求，例如：轮毂换成拉丝金属…",
          "Describe follow-up changes, e.g. brushed metal rims…",
        );
      } else if (editTarget) {
        dom.ai3dPromptInput.placeholder = tr("想改哪里？", "What would you like to change?");
      } else {
        dom.ai3dPromptInput.placeholder = tr(
          "描述你想新建的 3D 模型（外观、材质、配色等）…",
          "Describe a new 3D model (silhouette, materials, colors)…",
        );
      }
    }

    dom.btnAi3dGenerate.dataset.action = action;
    if (action !== "generate") {
      dom.btnAi3dGenerate.textContent = tt(action === "setup" ? "studio3d.setup"
        : action === "choose" ? "studio3d.chooseEngine" : "studio3d.localProbing");
      dom.btnAi3dGenerate.disabled = action === "checking" || localState.ai3dBusy;
    } else if (isLocal) {
      if (pendingStart) {
        dom.btnAi3dGenerate.textContent = tr("提交中…", "Submitting…");
      } else if (editTarget) {
        dom.btnAi3dGenerate.textContent = tr("预览修改", "Preview Changes");
      } else if (activeJobs.size === 1) {
        dom.btnAi3dGenerate.textContent = tr("加入排队", "Queue 3D");
      } else {
        dom.btnAi3dGenerate.textContent = tr("生成 3D", "Generate 3D");
      }
      if (isParamsOnlyTarget) {
        dom.btnAi3dGenerate.disabled = true;
      }
    } else {
      const imageOnly = resolveDefaultTextured3dModel(hooks.getCloudCapabilities())?.protocol === "voxa-3d-mcp";
      dom.btnAi3dGenerate.textContent = tt(!refImage ? "studio3d.generateBtn"
        : imageOnly ? "studio3d.imageOnly" : "studio3d.generateFromRef");
    }

    // Single primary CTA per screen: ONLY soften dock CTA when preview strip's Save CTA is visible!
    dom.btnAi3dGenerate.classList.toggle("is-secondary-cta", viewingActivePreview);
  }

  function render(): void {
    const route = getRoute();
    if (intentState.mode === "create" && dockAction(route) === "generate" && !pendingStart) {
      setupHintRequested = false;
      if (hasUnsentDraft() || (state.shell?.activeTab === "assets" && localState.assetsCategory === "model3d")) {
        presentedEngine = engineKey(route);
      }
    }
    renderEngineHeaderAndGuide(route);
    renderEnginePopover(route);
    renderUndoBar();
    renderProgressCapsule();
    renderPreviewBar();
    renderParamsPopover();
    renderDockLocalState(route);
  }

  function getShelfEntries(): Local3dShelfEntry[] {
    const entries: Local3dShelfEntry[] = [];
    const running = currentRunningJob();
    if (pendingStart && !running) {
      entries.push({
        key: "local3d-start",
        title: pendingStart.label,
        subtitle: tr("正在提交…", "Submitting…"),
        tooltip: pendingStart.label,
        active: false,
        variant: "pending",
        group: "in-progress",
        onClick: () => {},
      });
    }
    for (const job of activeJobs.values()) {
      if (isTerminalStage(job.stage)) continue;
      entries.push({
        key: `local3d-job:${job.jobId}`,
        title: job.label || tr("本地 3D 模型", "Local 3D Model"),
        subtitle: formatLocal3dStage(job.stage),
        tooltip: `${job.label} · ${formatLocal3dStage(job.stage)}`,
        active: false,
        variant: "pending",
        group: "in-progress",
        onClick: () => {},
      });
    }
    const supersededIds = new Set<string>();
    for (const prev of candidatesById.values()) {
      if (!prev.adopted && prev.supersedesCandidateId) {
        supersededIds.add(prev.supersedesCandidateId);
      }
    }
    for (const prev of [...candidatesById.values()].reverse()) {
      if (prev.adopted) continue;
      const key = `local3d:${prev.candidate.candidateId}`;
      const isSelected =
        localState.studio3dSelectedKey === key ||
        localState.studio3dSelectedKey === `${key}:before` ||
        localState.studio3dSelectedKey === `${key}:original`;
      if (supersededIds.has(prev.candidate.candidateId) && !isSelected) continue;
      entries.push({
        key,
        title: prev.title,
        subtitle: tr("未保存", "Unsaved"),
        tooltip: `${prev.title} (${formatBytes(prev.bytes.byteLength)})`,
        active: isSelected,
        variant: prev.candidate.adoptable ? "ready" : "mesh",
        group: "unsaved",
        onClick: () => {
          mountCandidatePreview(prev, true);
        },
      });
    }
    return entries;
  }

  function getShelfEntry(): Local3dShelfEntry | null {
    return getShelfEntries()[0] ?? null;
  }

  function bindEvents(): void {
    if (eventsBound) return;
    eventsBound = true;

    getById("btn-local3d-cancel")?.addEventListener("click", () => {
      void handleCancelActiveJob();
    });
    getById("btn-local3d-undo-replace")?.addEventListener("click", () => {
      void handleUndoSlotReplace();
    });
    getById("btn-local3d-undo-dismiss")?.addEventListener("click", () => {
      dismissUndoNotice();
    });
    getById("btn-local3d-discard")?.addEventListener("click", () => {
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      void handleDiscardPreview();
    });
    getById("btn-local3d-compare")?.addEventListener("click", () => {
      const prev = getPreviewState();
      if (!prev) return;
      if (prev.compareMode !== "none") {
        exitCompareMode(prev);
        return;
      }
      if (prev.candidate.rootTarget && typeof desktop.readLocal3dOriginal === "function") {
        void handleToggleCompareOriginal();
      } else {
        void handleToggleComparePrevious();
      }
    });
    getById("btn-local3d-compare-prev")?.addEventListener("click", () => {
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      void handleToggleComparePrevious();
    });
    getById("btn-local3d-params")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      if (hooks.openStudio3dPopover) {
        hooks.openStudio3dPopover("studio3d-local3d-params-popover");
      } else {
        hooks.toggleStudio3dPopover("studio3d-local3d-params-popover");
      }
    });
    getById("btn-local3d-edit-params")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (hooks.openStudio3dPopover) {
        hooks.openStudio3dPopover("studio3d-local3d-params-popover");
      } else {
        hooks.toggleStudio3dPopover("studio3d-local3d-params-popover");
      }
    });
    getById("btn-local3d-refine")?.addEventListener("click", () => {
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      enterPreviewRefineMode();
    });
    getById("btn-local3d-menu-save-new")?.addEventListener("click", () => {
      hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
      void handleAdoptPreview({ disposition: "save_new", saveAsNew: true });
    });
    getById("btn-local3d-adopt")?.addEventListener("click", () => {
      const prev = getPreviewState();
      if (canReplaceSlotPreview(prev)) {
        void handleAdoptPreview({ disposition: "replace_slot" });
      } else {
        void handleAdoptPreview({ disposition: "save_new", saveAsNew: false });
      }
    });
    getById("btn-local3d-save-as-new")?.addEventListener("click", () => {
      void handleAdoptPreview({ disposition: "save_new", saveAsNew: true });
    });
    getById("btn-local3d-edit-exit")?.addEventListener("click", () => {
      exitEditMode();
    });
    getById("btn-local3d-params-reset")?.addEventListener("click", () => {
      const source = getActiveParamSource();
      if (!source) return;
      source.reset();
      lastRenderedParamCandidateId = null;
      renderParamsPopover();
    });
    getById("btn-local3d-params-apply")?.addEventListener("click", () => {
      void handleApplyParamOverrides();
    });
    getById("btn-studio3d-ref-guard-visual-remake")?.addEventListener("click", () => {
      confirmReferentialVisualRemake();
    });
    getById("btn-studio3d-ref-guard-new")?.addEventListener("click", () => {
      confirmReferentialCreateAsNew();
    });
    getById("btn-studio3d-ref-guard-chat")?.addEventListener("click", () => {
      confirmReferentialSendToChat();
    });
    getById("btn-studio3d-ref-guard-refine")?.addEventListener("click", () => {
      confirmReferentialSwitchToRefine();
    });
    getById("btn-studio3d-ref-guard-cancel")?.addEventListener("click", () => {
      dismissReferentialGuard();
    });
    const bindIntentOption = (id: string, override: Model3dIntentManualOverride) => {
      getById(id)?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setIntentOverride(override);
        hooks.closeStudio3dPopovers("studio3d-intent-popover", { restoreFocus: true });
      });
    };
    bindIntentOption("btn-studio3d-intent-prop", "preserve_shape");
    bindIntentOption("btn-studio3d-intent-character", "humanoid_tpose");
    bindIntentOption("btn-studio3d-intent-vehicle", "articulated_wheels");
    bindIntentOption("btn-studio3d-intent-auto", "auto");

    if (isSupported()) {
      try { ensureProgressSubscribed(); }
      catch { showGenerationError(formatLocal3dError("LOCAL_3D_CONNECTION_LOST")); }
      void refreshCapabilities();
    }
  }

  function resetForProjectSwitch(): void {
    sessionGeneration++;
    presentedEngine = null;
    setupHintRequested = false;
    modelSourceResolveSeq++;
    clearIntentDebounceTimer();
    pendingStart = null;
    localCaps = null;
    explicitFaultNotice = null;
    activeUndoNotice = null;
    localIntentOverride = "auto";
    localState.ai3dIntentOverride = "auto";
    cachedCreateIntent = null;
    sourceParamDraft = {};
    hooks.resetIntentOverride?.();
    getById("studio3d-local3d-error")?.classList.add("hidden");
    clearReprobeTimer();
    reprobeRetries = 0;
    earlyEventBuffer.length = 0;
    activeJobs.clear();
    blobUrls.revokeAll();
    candidatesById.clear();
    activeCandidateId = null;
    viewedAsset = null;
    intentState = { mode: "create" };
    createDraft = "";
    refineDrafts.clear();
    pendingSwitchOffer = null;
    boundaryNoticeTarget = null;
    pendingReferentialGuard = null;
    confirmedReferentialBypass = null;
    lastRenderedParamCandidateId = null;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    hooks.closeStudio3dPopovers("studio3d-preview-more-popover");
    hooks.closeStudio3dPopovers("studio3d-engine-popover");
    hooks.closeStudio3dPopovers("studio3d-intent-popover");
    render();
    if (isSupported()) {
      void refreshCapabilities(true);
    }
  }

  function dispose(): void {
    sessionGeneration++;
    modelSourceResolveSeq++;
    clearIntentDebounceTimer();
    clearInterval(progressTimer);
    pendingStart = null;
    activeUndoNotice = null;
    clearReprobeTimer();
    unsubscribeProgressIfNeeded();
    earlyEventBuffer.length = 0;
    activeJobs.clear();
    blobUrls.revokeAll();
    candidatesById.clear();
    activeCandidateId = null;
    viewedAsset = null;
    intentState = { mode: "create" };
  }

  return {
    isSupported,
    getActiveEngine,
    dockAction,
    showBlockedSubmit,
    getPreferredCreateEngine: () => preferredCreateEngine,
    getViewedAsset: () => viewedAsset,
    getIntentState: () => intentState,
    getCandidateIds: () => [...candidatesById.keys()],
    getPendingReferentialGuard: () => pendingReferentialGuard,
    getActiveUndoNotice: () => activeUndoNotice,
    getActiveSlotPreview: () => getPreviewState()?.slotPreview ?? null,
    getCreateIntent: () => cachedCreateIntent ?? resolveCurrentCreateIntent(),
    flushIntentInference,
    setIntentOverride,
    isLocalEngineActive,
    getCapabilities: () => localCaps,
    refreshCapabilities,
    isBusy: () => Boolean(pendingStart) || activeJobs.size >= 2 || Boolean(getPreviewState()?.adopting),
    hasActiveJobs: () => activeJobs.size > 0,
    hasUnsavedPreview: () => Boolean(getPreviewState() && !getPreviewState()!.adopted),
    isEditing: () => intentState.mode === "refine",
    isParamsOnlyRefine: () =>
      intentState.mode === "refine" &&
      intentState.target.kind === "source-ref" &&
      intentState.target.editKind === "params_only",
    getPromptMaxChars: () => (intentState.mode === "refine" ? LOCAL_3D_EDIT_MAX_CHARS : LOCAL_3D_PROMPT_MAX_CHARS),
    isReferenceImageBlocked,
    getShelfEntry,
    getShelfEntries,
    checkReferentialGuardBeforeSubmit,
    confirmReferentialCreateAsNew,
    confirmReferentialVisualRemake,
    confirmReferentialSendToChat,
    confirmReferentialSwitchToRefine,
    dismissReferentialGuard,
    handlePromptInputEdited,
    handleGenerateSubmit,
    handleApplyParamOverrides,
    handleCancelActiveJob,
    handleDiscardPreview,
    handleToggleCompareOriginal,
    handleToggleComparePrevious,
    handleAdoptPreview,
    handleUndoSlotReplace,
    dismissUndoNotice,
    startSourceRefRefine,
    startSavedAssetRefine,
    enterPreviewRefineMode,
    exitEditMode,
    handleSceneLoaded,
    handleSceneError,
    handleWorkspaceModelSelected,
    handleCloudPreviewSelected,
    handleCategoryChanged: () => {
      render();
      hooks.syncAi3dPromptLimit();
    },
    handleNew3dClicked: () => {
      if (viewedAsset?.kind === "workspace-file") viewedAsset = { ...viewedAsset, userSelected: false };
      getById("studio3d-local3d-error")?.classList.add("hidden");
      boundaryNoticeTarget = null;
      pendingSwitchOffer = null;
      pendingReferentialGuard = null;
      confirmedReferentialBypass = null;
      hooks.clearActiveSlotContext();
      if (intentState.mode === "refine") exitEditMode();
      else {
        render();
        hooks.syncAi3dPromptLimit();
      }
    },
    render,
    syncFromSettingsUpdate: () => {
      render();
      if (eventsBound && isSupported() && !localProbing && Date.now() - lastProbeAtMs > 250) {
        void refreshCapabilities(true);
      }
    },
    bindEvents,
    resetForProjectSwitch,
    dispose,
  };
}
