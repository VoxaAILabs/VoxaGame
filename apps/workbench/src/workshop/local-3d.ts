import type {
  AdoptLocal3dRequest,
  AdoptLocal3dResult,
  CancelLocal3dRequest,
  DiscardLocal3dRequest,
  Local3dCapabilities,
  Local3dCandidate,
  Local3dModel,
  Local3dParams,
  Local3dProgress,
  Local3dStats,
  MediaCapabilitiesStatus,
  ReadLocal3dRequest,
  StartLocal3dRequest,
  StartLocal3dResult,
} from "@pressmake/protocol";
import { decodeBase64ToBytes } from "../glb-viewer.js";
import { getActiveWorkbenchLocale, tr } from "../i18n/runtime-locale.js";
import { formatBytes } from "../state.js";
import type { Ai3dCategoryPreset, Ai3dReferenceImageSelection } from "./media-tasks-and-ai-gen.js";
import {
  formatCompact3dProviderLabel,
  resolveDefaultTextured3dModel,
  resolveStudio3dVoxaPromoState,
} from "./studio3d-models.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState, Studio3dActiveModel } from "./types.js";
import type { Studio3dPopoverId } from "./workshop-popovers.js";

export const LOCAL_3D_ENGINE_STORAGE_KEY = "pressmake.studio3d.engine";
export const LOCAL_3D_SAVED_CATEGORY_STORAGE_KEY = "pressmake.studio3d.local-categories";
export const LOCAL_3D_SAVED_ASSET_RE = /^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/;
export const LOCAL_3D_PROMPT_MAX_CHARS = 8000;
export const LOCAL_3D_EDIT_MAX_CHARS = 4000;
export const BLENDER_DOWNLOAD_URL = "https://www.blender.org/download/";

const SNAPSHOT_IMAGE_RE = /^assets\/.+\.(?:png|jpe?g|webp)$/i;
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const HEX_COLOR_RE = /^#[a-fA-F0-9]{6}$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{2,80}$/;

export type Studio3dEngineId = "cloud" | "local";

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
    }
  | {
      readonly kind: "saved-asset";
      readonly assetRelPath: string;
      readonly category?: Ai3dCategoryPreset;
      readonly title: string;
    };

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
  readonly onClick: () => void;
}

export interface Local3dWorkshopHooks {
  getCloudCapabilities(): MediaCapabilitiesStatus;
  getSelectedCategory(): Ai3dCategoryPreset;
  setSelectedCategory(category: Ai3dCategoryPreset): void;
  getSelectedReferenceImage(): Ai3dReferenceImageSelection | null;
  clearSelectedReferenceImage(): void;
  getActiveSlotContext(): { slotId: string; label: string } | null;
  clearActiveSlotContext(): void;
  loadModelIntoInlineViewport(model: Studio3dActiveModel): void;
  clearInlineStudio3dViewport(): void;
  renderStudio3dShelf(): void;
  syncStudio3dViewportControls(): void;
  closeStudio3dPopovers(id?: Studio3dPopoverId): void;
  toggleStudio3dPopover(id: Studio3dPopoverId): boolean;
  isStudio3dPopoverOpen(id: Studio3dPopoverId): boolean;
  refreshWorkspaceMediaSection(): Promise<void>;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  syncAi3dPromptLimit(): void;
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

  const showCloudUpsellInPopover = !input.cloudAvailable && localUsable;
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
    localTitle: tr("本地 Blender", "Local Blender"),
    localSubtitle: tr(
      "使用本机 Blender 与当前对话模型生成",
      "Built locally in Blender with your active chat model",
    ),
    cloudTitle: "Voxa3D",
    cloudSubtitle: tr(
      "云端 3D 生成 · 精细材质与角色推荐",
      "Cloud 3D generation · Best for detailed textures & characters",
    ),
    cloudUpsell: tr(
      "想要更精细的贴图与角色？连接云端 3D 服务（Voxa3D）↗",
      "Want finer textures & characters? Connect cloud 3D (Voxa3D) ↗",
    ),
    characterStaticNote: tr(
      "静态角色造型，不含自动绑骨",
      "Static character mesh (no auto-rigging)",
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
      return tr("本机环境已就绪", "Local environment ready");
    case "probing":
      return tr("正在检测本机 Blender 与隔离环境…", "Checking local Blender and sandbox environment…");
    case "no_blender":
      return tr("未检测到本机 Blender 4.0+，安装后即可本地建模", "Blender 4.0+ not detected. Install Blender to build locally.");
    case "no_gltf_exporter":
      return tr("当前 Blender 缺少 glTF 2.0 导出器，请升级或启用插件", "Installed Blender is missing the glTF 2.0 exporter add-on.");
    case "sandbox_unsupported":
      return tr("当前系统不支持本地 Blender 安全沙箱", "Local Blender sandbox is not supported on this system.");
    case "sandbox_unverified":
      return tr("本地 Blender 沙箱校验未通过，可点击重新检测", "Local Blender sandbox check did not pass. Try rechecking.");
    case "no_chat_model":
      return tr("请先在设置中配置可用的对话模型", "Configure an active chat model in Settings first.");
    case "policy_blocked":
      return tr("当前项目素材策略限制使用本地建模", "Local 3D generation is restricted by this project's asset policy.");
  }
}

export function formatLocal3dLocalityNote(
  caps: Pick<Local3dModel, "activeModelLabel" | "modelDataLocality">,
): string {
  if (caps.modelDataLocality === "remote") {
    return tr(
      "使用当前已配置的对话模型（按该模型自身计费规则）",
      "Uses your active chat model (billed under that model's plan)",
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

export function extractLocal3dErrorCode(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ERROR_CODE_RE.test(trimmed)) return trimmed;
  // Unwrap Electron IPC error messages such as:
  // "Error invoking remote method 'pressmake:adoptLocal3d': Error: PROJECT_BUSY"
  const ipcMatch = /(?:Error invoking remote method [^:]+:\s*)?(?:Error:\s*)?([A-Z0-9_]{2,80})\s*$/.exec(trimmed);
  if (ipcMatch?.[1] && ERROR_CODE_RE.test(ipcMatch[1])) return ipcMatch[1];
  const tokenMatch = /\b(IMAGE_UNSUPPORTED|POLICY_BLOCKED|POLICY_CHANGED|SESSION_CHANGED|CANDIDATE_EXPIRED|CANDIDATE_BUSY|CANDIDATE_HASH_MISMATCH|GLB_HASH_MISMATCH|LOCAL_3D_BUILD_MISMATCH|PATCH_BASE_CONFLICT|PARENT_CONFLICT|MISSING_RECIPE|UNTRUSTED_RECIPE|INVALID_PARENT|PREVIEW_NOT_ADOPTABLE|LOCAL_3D_BUSY|PROJECT_BUSY|LOCAL_3D_CAS_CONFLICT|IDEMPOTENCY_CONFLICT|INVALID_REFERENCE|REFERENCE_CONFLICT|NO_BLENDER|NO_GLTF_EXPORTER|SANDBOX_UNSUPPORTED|SANDBOX_UNVERIFIED|NO_CHAT_MODEL|MODEL_FAILED|REPEATED_OUTPUT|INVALID_JSON|INVALID_RECIPE|INVALID_EDIT|RESPONSE_LIMIT|MISSING_EDITABLE_PARTS|SCRIPT_SECURITY_REJECTED|BLENDER_TIMEOUT|TIMEOUT|EMPTY_GEOMETRY|MISSING_PRESERVED_NODE|INVALID_LOD|UNCHANGED_OUTPUT|UNKNOWN_PARAMETER|INVALID_PARAMETER|UNKNOWN_JOB|NOT_READY|MISSING_PROJECT|LOCAL_3D_FAILED)\b/.exec(trimmed);
  return tokenMatch?.[1] ?? null;
}

export function formatLocal3dError(codeOrErr: unknown): string {
  const message = codeOrErr instanceof Error ? codeOrErr.message : String(codeOrErr);
  const code = /Project session has changed|Project handle mismatch|project is closing|Missing required projectSessionId/i.test(message)
    ? "SESSION_CHANGED" : extractLocal3dErrorCode(codeOrErr);
  if (/No handler registered|Studio UtilityProcess|Studio worker RPC.*timed out/i.test(message)) {
    return tr("本地建模服务未响应，请重新打开项目后重试", "The local modeling service did not respond. Reopen the project and retry.");
  }
  switch (code) {
    case "INVALID_LOCAL_3D_REQUEST":
      return tr("本地建模请求无效，请检查描述、参考图和当前项目后重试", "Invalid local 3D request. Check the prompt, reference and current project, then retry.");
    case "MODEL_TIMEOUT":
      return tr("对话模型生成脚本超时，请简化描述或换用更快的模型后重试", "The chat model timed out writing the script. Shorten the description or try a faster model.");
    case "LOCAL_3D_MODEL_FAILED":
      return tr("对话模型调用失败，请检查模型连接和登录状态后重试", "Chat model request failed. Check the connection and sign-in status, then retry.");
    case "LOCAL_3D_CONNECTION_LOST":
      return tr("已失去与本地建模服务的连接，请重新打开项目后重试", "Lost connection to the local modeling service. Reopen the project and try again.");
    case "IMAGE_UNSUPPORTED":
      return tr("当前对话模型不支持图片输入，暂不可用参考图", "Active chat model does not support image input.");
    case "POLICY_BLOCKED":
      return tr("当前项目素材策略不允许此本地建模操作", "This local 3D action is restricted by the project's asset policy.");
    case "POLICY_CHANGED":
      return tr("项目素材策略已变更，本次本地建模任务已中止", "Project asset policy changed, so the local 3D job stopped.");
    case "SESSION_CHANGED":
      return tr("当前项目会话已切换，请在新会话中重新操作", "Project session changed. Retry in the active session.");
    case "CANDIDATE_EXPIRED":
      return tr("该预览模型已过期，请重新生成", "This preview has expired. Please generate a new one.");
    case "CANDIDATE_BUSY":
      return tr("当前预览正在处理中，请稍候再试", "This preview is currently busy. Please try again shortly.");
    case "CANDIDATE_HASH_MISMATCH":
    case "GLB_HASH_MISMATCH":
    case "LOCAL_3D_BUILD_MISMATCH":
      return tr("预览文件校验不一致，请重新生成后再保存", "Preview integrity check failed. Please regenerate before saving.");
    case "PATCH_BASE_CONFLICT":
      return tr("增量修改未能对齐原模型脚本，请重试或重新生成", "Incremental edit did not match the base model script. Retry or regenerate.");
    case "PARENT_CONFLICT":
    case "MISSING_RECIPE":
    case "UNTRUSTED_RECIPE":
      return tr("原模型配方已变更或不可追溯，请重新生成模型", "The base model recipe changed or is unavailable. Generate a new model.");
    case "INVALID_PARENT":
      return tr("增量微调需要与原模型保持相同类型且处于就绪状态", "Incremental refinement must match the original model's category and ready state.");
    case "PREVIEW_NOT_ADOPTABLE":
      return tr("当前预览暂未通过可用性检查，请继续修改或放弃", "This preview did not pass readiness checks. Refine or discard it.");
    case "LOCAL_3D_BUSY":
      return tr("本地建模队列已满（最多 1 个构建 + 1 个排队），请稍候或先取消已有任务", "Local Blender queue is full (max 1 active + 1 queued). Wait or cancel a task first.");
    case "PROJECT_BUSY":
      return tr("项目正忙（正在保存或同步中），已保留当前预览，请稍后再点击保存", "Project is busy with another save or sync. Your preview is preserved — click Save again shortly.");
    case "LOCAL_3D_CAS_CONFLICT":
      return tr("项目版本已更新，已保留当前预览，可选择「另存为新模型」", "Project version changed. Your preview is preserved — you can Save as New Model.");
    case "IDEMPOTENCY_CONFLICT":
      return tr("重复提交冲突，请重试", "Duplicate submission conflict. Please retry.");
    case "INVALID_REFERENCE":
    case "REFERENCE_CONFLICT":
      return tr("参考图无法读取或已变更，请重新选择参考图", "Reference image could not be read or has changed. Pick the reference image again.");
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
    case "MODEL_FAILED":
    case "REPEATED_OUTPUT":
    case "INVALID_JSON":
    case "INVALID_RECIPE":
    case "INVALID_EDIT":
    case "RESPONSE_LIMIT":
    case "MISSING_EDITABLE_PARTS":
      return tr("当前对话模型未能产出有效的 Blender 建模脚本，请换一种描述重试", "The active chat model could not produce a valid Blender script. Rephrase and retry.");
    case "SCRIPT_SECURITY_REJECTED":
      return tr("生成的脚本未通过安全沙箱检查，请调整描述后重试", "Generated script did not pass sandbox security checks. Adjust your description and retry.");
    case "BLENDER_TIMEOUT":
    case "TIMEOUT":
      return tr("本地 Blender 构建超时，请简化模型描述后重试", "Local Blender build timed out. Simplify the description and retry.");
    case "EMPTY_GEOMETRY":
    case "MISSING_PRESERVED_NODE":
    case "INVALID_LOD":
    case "UNCHANGED_OUTPUT":
      return tr("本次构建未产出有效的模型变化，请补充细节后重试", "This build did not produce a valid geometry update. Add more detail and retry.");
    case "UNKNOWN_PARAMETER":
    case "INVALID_PARAMETER":
      return tr("参数值超出允许范围，请还原参数后重试", "Parameter value is out of range. Reset parameters and retry.");
    case "UNKNOWN_JOB":
    case "NOT_READY":
    case "MISSING_PROJECT":
      return tr("任务状态已失效，请重新生成", "Task state is no longer active. Please generate again.");
    default:
      return tr("本地 Blender 建模未完成，请调整描述或稍后重试", "Local Blender build could not complete. Adjust your prompt or try again.");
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
      `${tris.toLocaleString("zh-CN")} 面（较上一版 ${deltaStr}） · ${mats} 材质`,
      `${tris.toLocaleString(locale)} tris (${deltaStr} vs prev) · ${mats} mats`,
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

export function formatLocal3dPreviewHeadSubtitle(
  category: Ai3dCategoryPreset,
  showingBefore = false,
): string {
  if (showingBefore) {
    return tr("本地 Blender · 正在对比上一版预览", "Local Blender · Comparing previous preview");
  }
  if (category === "character") {
    return tr("本地 Blender · 静态角色预览（未保存）", "Local Blender · Static character preview (unsaved)");
  }
  if (category === "vehicle") {
    return tr("本地 Blender · 载具预览（未保存）", "Local Blender · Vehicle preview (unsaved)");
  }
  return tr("本地 Blender · 道具预览（未保存）", "Local Blender · Prop preview (unsaved)");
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
    if (!hasParams && !trimmedEdit) {
      return {
        ok: false,
        reasonCode: "EMPTY_EDIT",
        message: tr("请输入要微调的内容", "Enter a refinement instruction first."),
      };
    }
    if (trimmedEdit.length > LOCAL_3D_EDIT_MAX_CHARS) {
      return {
        ok: false,
        reasonCode: "EDIT_TOO_LONG",
        message: tr(
          `微调说明不能超过 ${LOCAL_3D_EDIT_MAX_CHARS} 个字符`,
          `Refinement instruction cannot exceed ${LOCAL_3D_EDIT_MAX_CHARS} characters.`,
        ),
      };
    }
    const parentField =
      params.editTarget.kind === "candidate"
        ? { parentCandidateId: params.editTarget.candidateId }
        : { parentAssetRelPath: params.editTarget.assetRelPath };
    const req: StartLocal3dRequest = {
      projectId: params.projectId,
      sessionId: params.sessionId,
      idempotencyKey: params.idempotencyKey,
      category: params.editTarget.kind === "candidate" ? params.editTarget.category : params.category,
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
}): AdoptLocal3dRequest {
  const expectedRevision = params.saveAsNew && params.latestBaseline
    ? params.latestBaseline.revision
    : params.candidate.expectedRevision;
  const expectedCasVersion = params.saveAsNew && params.latestBaseline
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
    ...(params.saveAsNew ? { saveAsNew: true } : {}),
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
  showingBefore: boolean;
  beforeBlobUrl: string | null;
  beforeBytes: Uint8Array | null;
  beforeLoading: boolean;
  paramDraft: Record<string, number | string | boolean>;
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

  let manualPreference: Studio3dEngineId | null = readStudio3dEnginePreference(
    typeof window !== "undefined" ? window.localStorage : null,
  );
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
  let previewState: ActivePreviewState | null = null;
  let editTarget: Local3dEditTarget | null = null;
  let lastRenderedParamCandidateId: string | null = null;
  let lastRenderedParamLocale: string | null = null;
  let eventsBound = false;

  const getById = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    typeof document !== "undefined" && typeof document.getElementById === "function"
      ? (document.getElementById(id) as T | null)
      : null;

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
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (v === "prop" || v === "character" || v === "vehicle") {
          savedAssetCategories.set(k, v);
        }
      }
    } catch {
      // Ignore malformed cache entries.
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

  loadSavedAssetCategories();

  function getRoute(): Studio3dEngineRouteResult {
    const cloudCaps = hooks.getCloudCapabilities();
    return resolveStudio3dEngineRoute({
      manualPreference,
      cloudAvailable: Boolean(cloudCaps.model3dAvailable),
      localSupported: isSupported(),
      localCaps,
      localProbing: localProbing || (!hasCompletedFirstProbe && isSupported()),
    });
  }

  function getActiveEngine(): Studio3dEngineId {
    return getRoute().activeEngine;
  }

  function isLocalEngineActive(): boolean {
    return isSupported() && getActiveEngine() === "local";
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
    applyStageTransition(job, event.stage, event.sequence, event.errorCode);
  }

  function applyStageTransition(
    job: TrackedLocal3dJob,
    nextStage: Local3dProgress["stage"],
    sequence: number,
    errorCode?: string,
  ): void {
    job.lastSequence = sequence;
    job.stage = nextStage;
    if (nextStage !== "queued") job.queued = false;

    if (isTerminalStage(nextStage)) {
      activeJobs.delete(job.jobId);
      if (nextStage === "failed") showGenerationError(formatLocal3dError(errorCode ?? "LOCAL_3D_FAILED"));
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
        applyStageTransition(job, snapshot.stage, snapshot.sequence, snapshot.errorCode);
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
        throw new Error(candidate.errorCode ?? "NOT_READY");
      }
      const { bytes, blobUrl } = blobUrls.createFromBase64(candidate.glbBase64);
      const prev = previewState;
      if (prev) {
        blobUrls.revoke(prev.blobUrl);
        blobUrls.revoke(prev.beforeBlobUrl);
      }
      const title = job.label || tr("本地 3D 预览", "Local 3D Preview");
      previewState = {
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
        showingBefore: false,
        beforeBlobUrl: null,
        beforeBytes: null,
        beforeLoading: false,
        paramDraft: buildInitialParamDraft(candidate.params),
      };
      // Completed an edit or new build — clear edit bar so user can inspect first.
      editTarget = null;
      lastRenderedParamCandidateId = null;
      hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");

      hooks.loadModelIntoInlineViewport({
        key: `local3d:${candidate.candidateId}`,
        title,
        glbDataUrl: blobUrl,
        glbBytes: bytes,
        bytes: bytes.byteLength,
        local3dCandidateId: candidate.candidateId,
        isUnsavedLocalPreview: true,
        metaFallback: formatLocal3dPreviewHeadSubtitle(candidate.category, false),
      });
      render();
      hooks.renderStudio3dShelf();
      hooks.syncStudio3dViewportControls();
      hooks.syncAi3dPromptLimit();
    } catch (err) {
      if (gen !== sessionGeneration) return;
      showGenerationError(formatLocal3dError(err));
      render();
      hooks.syncAi3dPromptLimit();
    }
  }

  function handleSceneLoaded(model: Studio3dActiveModel): void {
    if (!previewState) return;
    if (model.local3dCandidateId !== previewState.candidate.candidateId) return;
    if (previewState.showingBefore) return;
    previewState.viewerLoaded = true;
    previewState.viewerError = null;
    render();
    hooks.syncStudio3dViewportControls();
  }

  function handleSceneError(model: Studio3dActiveModel, error: Error): void {
    if (!previewState) return;
    if (model.local3dCandidateId !== previewState.candidate.candidateId) return;
    if (previewState.showingBefore) return;
    previewState.viewerLoaded = false;
    previewState.viewerError = error.message || tr("3D 视口未能加载此预览", "3D viewport failed to load this preview");
    render();
    hooks.syncStudio3dViewportControls();
  }

  function handleWorkspaceModelSelected(relPath: string): void {
    // Switching to view a saved project model does not destroy an unsaved local preview —
    // the user can click it back from the shelf — but closes the params popover cleanly.
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    if (previewState && previewState.showingBefore) {
      previewState.showingBefore = false;
    }
    if (editTarget && (editTarget.kind !== "saved-asset" || editTarget.assetRelPath !== relPath)) {
      editTarget = null;
      hooks.syncAi3dPromptLimit();
    }
    render();
  }

  function startSavedAssetRefine(relPath: string, title: string): void {
    const normalized = relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
    if (!isSavedLocal3dAssetPath(normalized) || !isSupported()) return;
    const snap = projectState.snapshot;
    if (!snap) return;
    manualPreference = "local";
    writeStudio3dEnginePreference(typeof window !== "undefined" ? window.localStorage : null, "local");
    const rememberedCat = savedAssetCategories.get(`${snap.project.projectId}:${normalized}`);
    if (rememberedCat) {
      hooks.setSelectedCategory(rememberedCat);
    }
    editTarget = {
      kind: "saved-asset",
      assetRelPath: normalized,
      ...(rememberedCat ? { category: rememberedCat } : {}),
      title,
    };
    dom.ai3dPromptInput.value = "";
    render();
    hooks.syncAi3dPromptLimit();
    dom.ai3dPromptInput.focus();
  }

  function enterPreviewRefineMode(): void {
    if (!previewState) return;
    hooks.setSelectedCategory(previewState.candidate.category);
    editTarget = {
      kind: "candidate",
      candidateId: previewState.candidate.candidateId,
      category: previewState.candidate.category,
      title: previewState.title,
    };
    dom.ai3dPromptInput.value = "";
    render();
    hooks.syncAi3dPromptLimit();
    dom.ai3dPromptInput.focus();
  }

  function exitEditMode(): void {
    if (!editTarget) return;
    editTarget = null;
    render();
    hooks.syncAi3dPromptLimit();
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
      if (activeJobs.size >= 2 || previewState?.adopting) {
        showGenerationError(formatLocal3dError(activeJobs.size >= 2 ? "LOCAL_3D_BUSY" : "PROJECT_BUSY"));
        return;
      }

      // Capture the user's choice before an asynchronous probe can change the selection.
      const prev = overrides ? previewState : null;
      if (overrides && !prev) throw new Error("CANDIDATE_EXPIRED");
      const target: Local3dEditTarget | null = prev ? {
        kind: "candidate", candidateId: prev.candidate.candidateId, category: prev.candidate.category, title: prev.title,
      } : editTarget;
      const input = dom.ai3dPromptInput.value.trim();
      const reference = overrides ? null : hooks.getSelectedReferenceImage();
      const slot = prev ? prev.slotContext : hooks.getActiveSlotContext();
      const category = prev?.candidate.category ?? hooks.getSelectedCategory();
      const label = target?.title || input.slice(0, 26) ||
        (reference ? tr(`参考图 · ${reference.label}`, `Ref · ${reference.label}`) : tr("本地 3D 模型", "Local 3D Model"));

      pendingStart = { label };
      getById("studio3d-local3d-error")?.classList.add("hidden");
      syncSubmissionUi();
      const shelf = getById("studio3d-shelf-list");
      if (shelf) shelf.scrollTop = 0;
      const caps = !localCaps || localCaps.reasonCode === "probing" ? await refreshCapabilities(true) : localCaps;
      if (gen !== sessionGeneration) return;
      if (projectState.projectSwitching || snap.projectSessionId !== projectState.snapshot?.projectSessionId ||
          snap.project.projectId !== projectState.snapshot?.project.projectId) throw new Error("SESSION_CHANGED");
      if (!caps?.eligible) {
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

      ensureProgressSubscribed();
      if (!unsubscribeProgress) throw new Error("LOCAL_3D_CONNECTION_LOST");
      const started: StartLocal3dResult = await desktop.startLocal3d(built.request);
      if (gen !== sessionGeneration) return;
      if (!started?.jobId || !started.candidateId) throw new Error("LOCAL_3D_CONNECTION_LOST");
      const job: TrackedLocal3dJob = {
        startedAt: Date.now(),
        jobId: started.jobId, candidateId: started.candidateId,
        projectId: built.request.projectId, sessionId: built.request.sessionId,
        category: built.request.category, label, queued: started.queued,
        stage: started.queued ? "queued" : "probing",
        lastSequence: 0, cancelling: false, slotContext: slot,
      };
      pendingStart = null;
      activeJobs.set(job.jobId, job);
      // The host emits probing before replying to start. Replay it only for this receipt.
      for (const event of earlyEventBuffer.sort((a, b) => a.sequence - b.sequence)) {
        if (activeJobs.has(job.jobId) && shouldAcceptLocal3dProgress(job, event)) {
          applyStageTransition(job, event.stage, event.sequence, event.errorCode);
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

  async function handleApplyParamOverrides(): Promise<void> {
    if (!previewState?.candidate.params) return;
    const overrides = collectChangedLocal3dParams(previewState.candidate.params, previewState.paramDraft);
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
    const prev = previewState;
    if (!snap && !prev) return;
    const gen = sessionGeneration;

    // If any active jobs are running/queued for this session, cancel them and wait to settle BEFORE discarding!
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

    if (prev) {
      blobUrls.revoke(prev.blobUrl);
      blobUrls.revoke(prev.beforeBlobUrl);
      if (editTarget?.kind === "candidate" && editTarget.candidateId === prev.candidate.candidateId) {
        editTarget = null;
      }
    }
    previewState = null;
    lastRenderedParamCandidateId = null;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");

    if (localState.studio3dActiveModel?.isUnsavedLocalPreview) {
      localState.studio3dSelectedKey = null;
      hooks.clearInlineStudio3dViewport();
    }
    render();
    hooks.renderStudio3dShelf();
    hooks.syncStudio3dViewportControls();
    hooks.syncAi3dPromptLimit();
  }

  async function handleToggleComparePrevious(): Promise<void> {
    const prev = previewState;
    if (!prev || !prev.candidate.parentCandidateId) return;
    if (prev.beforeLoading) return;

    if (prev.showingBefore) {
      prev.showingBefore = false;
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
        metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, false),
      });
      render();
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
        if (gen !== sessionGeneration || previewState !== prev) return;
        if (!parent.glbBase64) {
          shell.showToast(tr("上一版预览已不可读取，仅显示统计变化", "Previous preview GLB is unavailable; showing stats comparison only."), 3600);
          return;
        }
        const decoded = blobUrls.createFromBase64(parent.glbBase64);
        prev.beforeBytes = decoded.bytes;
        prev.beforeBlobUrl = decoded.blobUrl;
      } catch (err) {
        if (gen !== sessionGeneration || previewState !== prev) return;
        shell.showToast(formatLocal3dError(err), 4000);
        return;
      } finally {
        if (previewState === prev) {
          prev.beforeLoading = false;
        }
      }
    }

    prev.showingBefore = true;
    hooks.loadModelIntoInlineViewport({
      key: `local3d:${prev.candidate.candidateId}:before`,
      title: tr(`${prev.title}（上一版）`, `${prev.title} (Previous)`),
      glbDataUrl: prev.beforeBlobUrl!,
      glbBytes: prev.beforeBytes!,
      bytes: prev.beforeBytes!.byteLength,
      local3dCandidateId: prev.candidate.parentCandidateId,
      isUnsavedLocalPreview: true,
      metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, true),
    });
    render();
  }

  function canAdoptCurrentPreview(): boolean {
    const snap = projectState.snapshot;
    const prev = previewState;
    return Boolean(
      snap &&
      prev &&
      prev.candidate.stage === "preview_ready" &&
      prev.candidate.adoptable === true &&
      prev.viewerLoaded === true &&
      !prev.viewerError &&
      !prev.adopting &&
      !prev.adopted &&
      !prev.showingBefore &&
      !pendingStart && activeJobs.size === 0 &&
      !shell.isAnyWriteRunning() &&
      !shell.isSyncPendingSnapshot(snap) &&
      !stage.getAbState()?.active,
    );
  }

  async function handleAdoptPreview(saveAsNew = false): Promise<void> {
    const snap = projectState.snapshot;
    const prev = previewState;
    if (!snap || !prev || typeof desktop.adoptLocal3d !== "function") return;
    if (!saveAsNew && !canAdoptCurrentPreview()) return;
    if (pendingStart || prev.adopting || prev.adopted) return;

    const gen = sessionGeneration;
    prev.adopting = true;
    prev.adoptNotice = null;
    render();

    const latestBaseline = saveAsNew && prev.adoptConflict
      ? { revision: prev.adoptConflict.latestRevision, casVersion: prev.adoptConflict.latestCasVersion }
      : undefined;
    const req = buildLocal3dAdoptRequest({
      projectId: prev.candidate.projectId,
      sessionId: prev.candidate.sessionId,
      candidate: prev.candidate,
      writeToken: makeFreshLocal3dToken().replaceAll("-", ""),
      ...(latestBaseline ? { latestBaseline } : {}),
      ...(saveAsNew ? { saveAsNew: true } : {}),
    });

    try {
      const res: AdoptLocal3dResult = await desktop.adoptLocal3d(req);
      if (gen !== sessionGeneration || previewState !== prev) return;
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

      if (res.assetRelPath) {
        rememberSavedAssetCategory(prev.candidate.projectId, res.assetRelPath, prev.candidate.category);
      }

      // Cleanly revoke preview Blob URLs and switch selection to the newly saved workspace model.
      blobUrls.revoke(prev.blobUrl);
      blobUrls.revoke(prev.beforeBlobUrl);
      previewState = null;
      editTarget = null;
      lastRenderedParamCandidateId = null;
      hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
      hooks.clearActiveSlotContext();

      if (res.assetRelPath) {
        localState.studio3dSelectedKey = `file:${res.assetRelPath}`;
        localState.studio3dActiveModel = null;
      }
      hooks.resetWorkspaceMedia();
      await hooks.refreshWorkspaceMediaSection();
      if (gen !== sessionGeneration) return;

      // Scroll newly saved model card into view in the left shelf.
      if (res.assetRelPath) {
        const list = getById("studio3d-shelf-list");
        const savedCard = list?.querySelector<HTMLElement>(`[data-rel-path="${res.assetRelPath}"]`);
        savedCard?.scrollIntoView?.({ block: "nearest" });
      }

      shell.showToast(
        res.revision !== undefined
          ? tr(`已保存到项目（v${res.revision}）`, `Saved to project (v${res.revision})`)
          : tr("已保存 3D 模型到项目", "Saved 3D model to project"),
        3400,
      );
    } catch (err) {
      if (gen !== sessionGeneration || previewState !== prev) return;
      const code = extractLocal3dErrorCode(err);
      if (code === "PROJECT_BUSY") {
        // Keep current preview & 3D stage intact; offer gentle retry hint.
        prev.adoptNotice = formatLocal3dError("PROJECT_BUSY");
        shell.showToast(prev.adoptNotice, 4200);
        return;
      }
      if (code === "LOCAL_3D_CAS_CONFLICT") {
        // Keep current preview intact; refresh baseline and offer explicit "Save as New Model" recovery.
        const latestSnap = await context.projects.refreshSnapshot(prev.candidate.sessionId).catch(() => null);
        if (gen !== sessionGeneration || previewState !== prev) return;
        const slotBlocked = Boolean(prev.slotContext) || saveAsNew;
        prev.adoptConflict = {
          latestRevision: latestSnap?.pointers.previewRev ?? snap.pointers.previewRev ?? 0,
          latestCasVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
          slotBlocked: Boolean(prev.slotContext),
        };
        prev.adoptNotice = prev.slotContext
          ? tr(
              "项目版本已更新，该预览关联了特定槽位，无法直接另存为新模型，请在最新版本重新生成",
              "Project version changed. This slot-linked preview cannot be saved as a new model — regenerate on the latest version.",
            )
          : saveAsNew
            ? tr(
                "另存为新模型被拒绝或项目再次更新，已保留当前预览，请重试",
                "Could not save as new model (project updated again or slot-restricted). Preview preserved — retry if ready.",
              )
            : tr(
                "项目版本已更新，已保留当前预览。你可以另存为新模型：",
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
      if (previewState === prev) {
        prev.adopting = false;
      }
      render();
      hooks.syncStudio3dViewportControls();
    }
  }

  function isReferenceImageBlocked(): { readonly blocked: boolean; readonly reason?: string } {
    if (!isLocalEngineActive()) return { blocked: false };
    if (localCaps && !localCaps.supportsInlineImages) {
      return { blocked: true, reason: getLocal3dEngineCopy().imageUnsupportedNote };
    }
    return { blocked: false };
  }

  function renderEngineHeaderAndGuide(route: Studio3dEngineRouteResult): void {
    const cloudCaps = hooks.getCloudCapabilities();
    const textured3d = resolveDefaultTextured3dModel(cloudCaps);
    const voxaPromoState = resolveStudio3dVoxaPromoState(cloudCaps);
    const voxaConfigured = voxaPromoState === "configured";
    const isActiveVoxa = Boolean(
      textured3d && (textured3d.providerId === "voxa3d" || textured3d.protocol === "voxa-3d-mcp"),
    );
    const badgeTextEl =
      dom.ai3dCapBadge.querySelector<HTMLElement>(".studio3d-engine-text") ?? dom.ai3dCapBadge;

    if (route.activeEngine === "local" && isSupported()) {
      if (route.localReady) {
        badgeTextEl.textContent = tr("本地 Blender", "Local Blender");
        dom.ai3dCapBadge.title = tr(
          "当前使用本地 Blender（点击切换 3D 引擎或查看环境状态）",
          "Using Local Blender (click to switch 3D engine or check environment)",
        );
        dom.ai3dCapBadge.classList.add("saved");
        dom.ai3dCapBadge.classList.remove("warn", "probing");
      } else if (route.isProbing) {
        badgeTextEl.textContent = tr("本地 Blender · 检测中", "Local Blender · Checking");
        dom.ai3dCapBadge.title = tr(
          "正在检测本机 Blender 与对话模型环境",
          "Checking local Blender and chat model environment",
        );
        dom.ai3dCapBadge.classList.remove("saved", "warn");
        dom.ai3dCapBadge.classList.add("probing");
      } else {
        badgeTextEl.textContent = tr("本地 Blender", "Local Blender");
        dom.ai3dCapBadge.title = localCaps
          ? formatLocal3dReasonCode(localCaps.reasonCode)
          : tr("点击查看本地 Blender 状态或切换云端 3D", "Click to check Local Blender status or switch to cloud 3D");
        dom.ai3dCapBadge.classList.remove("saved", "probing");
        dom.ai3dCapBadge.classList.add("warn");
      }
    } else if (cloudCaps.model3dAvailable && textured3d) {
      if (voxaConfigured && isActiveVoxa) {
        badgeTextEl.textContent = isSupported() ? "Voxa3D" : tr("3D 已连接", "3D Connected");
      } else {
        const providerShort = formatCompact3dProviderLabel(textured3d.providerName, textured3d.displayName);
        badgeTextEl.textContent = isSupported()
          ? providerShort
          : tr(`${providerShort} 已连接`, `${providerShort} Connected`);
      }
      dom.ai3dCapBadge.title = isSupported()
        ? tr(
            `当前 3D 引擎：${textured3d.providerName}（点击切换引擎或配置服务）`,
            `Active 3D engine: ${textured3d.providerName} (click to switch engine or configure)`,
          )
        : tr(
            `当前 3D 服务：${textured3d.providerName}（默认带贴图 PBR，点击切换或配置）`,
            `Active 3D provider: ${textured3d.providerName} (Textured PBR default — click to configure)`,
          );
      dom.ai3dCapBadge.classList.add("saved");
      dom.ai3dCapBadge.classList.remove("warn", "probing");
    } else {
      badgeTextEl.textContent = tr("配置 3D 服务", "Configure 3D");
      dom.ai3dCapBadge.title = isSupported()
        ? tr("点击选择本地 Blender 或连接云端 3D 服务", "Click to choose Local Blender or connect cloud 3D")
        : tr("点击前往服务商设置连接 3D 模型生成服务", "Open Provider Settings to connect a 3D model generator");
      dom.ai3dCapBadge.classList.remove("saved", "probing");
      dom.ai3dCapBadge.classList.add("warn");
    }

    const voxaGuideEl = getById("studio3d-voxa-guide");
    const voxaGuideText = voxaGuideEl?.querySelector<HTMLElement>(".studio3d-voxa-guide-text");
    const voxaPoweredEl = getById("studio3d-voxa-powered");
    voxaGuideEl?.classList.toggle("hidden", !route.showUnconfiguredGuide);
    if (voxaGuideText && route.showUnconfiguredGuide) {
      if (isSupported() && route.bothUnavailable) {
        voxaGuideText.textContent = tr(
          "可安装本机 Blender 4.0+ 本地建模，或连接云端 3D 服务（Voxa3D）",
          "Install Blender 4.0+ for local modeling, or connect cloud 3D (Voxa3D)",
        );
      } else {
        voxaGuideText.textContent = tr(
          "连接 Voxa3D 后，可直接用文字或参考图生成 3D 模型",
          "Connect Voxa3D to generate 3D models from text or reference images",
        );
      }
    }
    const voxaGuideActions = voxaGuideEl?.querySelector<HTMLElement>(".studio3d-voxa-guide-actions");
    if (voxaGuideActions) {
      const needBlenderGuide = Boolean(
        route.showUnconfiguredGuide &&
          isSupported() &&
          route.bothUnavailable &&
          (!localCaps || localCaps.reasonCode === "no_blender" || localCaps.reasonCode === "no_gltf_exporter"),
      );
      let blenderLink = voxaGuideActions.querySelector<HTMLButtonElement>(".studio3d-blender-guide-link");
      if (needBlenderGuide) {
        if (!blenderLink) {
          blenderLink = document.createElement("button");
          blenderLink.type = "button";
          blenderLink.className = "studio3d-voxa-ext-link studio3d-blender-guide-link";
          blenderLink.addEventListener("click", () => {
            void desktop.openExternalUrl?.({ url: BLENDER_DOWNLOAD_URL });
          });
          voxaGuideActions.appendChild(blenderLink);
        }
        blenderLink.textContent = tr("安装 Blender ↗", "Get Blender ↗");
        blenderLink.classList.remove("hidden");
      } else {
        blenderLink?.classList.add("hidden");
      }
    }
    const showVoxaPowered =
      route.activeEngine === "cloud" && voxaConfigured && (!textured3d || isActiveVoxa);
    if (voxaPoweredEl) {
      voxaPoweredEl.dataset.voxa3dConfigured = String(voxaConfigured);
      voxaPoweredEl.classList.toggle("hidden", !showVoxaPowered);
    }
  }

  function renderEnginePopover(route: Studio3dEngineRouteResult): void {
    const optionsEl = getById("studio3d-engine-options");
    const upsellEl = getById("studio3d-engine-upsell");
    if (!optionsEl) return;
    optionsEl.replaceChildren();

    const copy = getLocal3dEngineCopy();
    const cloudCaps = hooks.getCloudCapabilities();
    const textured3d = resolveDefaultTextured3dModel(cloudCaps);
    const cloudConnected = Boolean(cloudCaps.model3dAvailable);
    const cloudLabel =
      textured3d && textured3d.providerId !== "voxa3d" && textured3d.protocol !== "voxa-3d-mcp"
        ? formatCompact3dProviderLabel(textured3d.providerName, textured3d.displayName)
        : copy.cloudTitle;

    // Option 1: Cloud 3D (Voxa3D)
    const cloudCard = document.createElement("div");
    cloudCard.className = `studio3d-engine-option${route.activeEngine === "cloud" ? " is-selected" : ""}`;
    cloudCard.dataset.engineOption = "cloud";

    const cloudSelectBtn = document.createElement("button");
    cloudSelectBtn.type = "button";
    cloudSelectBtn.className = "studio3d-engine-option-main";
    cloudSelectBtn.setAttribute("aria-pressed", String(route.activeEngine === "cloud"));
    cloudSelectBtn.addEventListener("click", () => {
      manualPreference = "cloud";
      getById("studio3d-local3d-error")?.classList.add("hidden");
      writeStudio3dEnginePreference(typeof window !== "undefined" ? window.localStorage : null, "cloud");
      editTarget = null;
      hooks.closeStudio3dPopovers("studio3d-engine-popover");
      render();
      hooks.syncAi3dPromptLimit();
    });

    const cloudTop = document.createElement("div");
    cloudTop.className = "studio3d-engine-option-top";
    const cloudTitleRow = document.createElement("span");
    cloudTitleRow.className = "studio3d-engine-option-title";
    cloudTitleRow.textContent = cloudLabel;
    const cloudStatus = document.createElement("span");
    cloudStatus.className = `studio3d-engine-status-pill ${cloudConnected ? "is-ready" : "is-muted"}`;
    cloudStatus.textContent = cloudConnected ? tr("已连接", "Connected") : tr("未配置", "Not connected");
    cloudTop.append(cloudTitleRow, cloudStatus);

    const cloudSub = document.createElement("div");
    cloudSub.className = "studio3d-engine-option-sub";
    cloudSub.textContent = copy.cloudSubtitle;
    cloudSelectBtn.append(cloudTop, cloudSub);

    const cloudSide = document.createElement("div");
    cloudSide.className = "studio3d-engine-option-foot";
    const cloudSettingsBtn = document.createElement("button");
    cloudSettingsBtn.type = "button";
    cloudSettingsBtn.className = "studio3d-engine-link-btn";
    cloudSettingsBtn.textContent = tr("设置 ↗", "Settings ↗");
    cloudSettingsBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      hooks.closeStudio3dPopovers("studio3d-engine-popover");
      void context.settings.openAiSettingsModal("providers", undefined, {
        providerFilter: "model3d",
        expandProviderId: "voxa3d",
      });
    });
    cloudSide.appendChild(cloudSettingsBtn);
    cloudCard.append(cloudSelectBtn, cloudSide);
    optionsEl.appendChild(cloudCard);

    // Option 2: Local Blender
    if (isSupported()) {
      const localCard = document.createElement("div");
      localCard.className = `studio3d-engine-option${route.activeEngine === "local" ? " is-selected" : ""}`;
      localCard.dataset.engineOption = "local";

      const localSelectBtn = document.createElement("button");
      localSelectBtn.type = "button";
      localSelectBtn.className = "studio3d-engine-option-main";
      localSelectBtn.setAttribute("aria-pressed", String(route.activeEngine === "local"));
      localSelectBtn.addEventListener("click", () => {
        manualPreference = "local";
        writeStudio3dEnginePreference(typeof window !== "undefined" ? window.localStorage : null, "local");
        hooks.closeStudio3dPopovers("studio3d-engine-popover");
        if (!localCaps || localCaps.reasonCode === "probing") {
          void refreshCapabilities(true);
        }
        render();
        hooks.syncAi3dPromptLimit();
      });

      const localTop = document.createElement("div");
      localTop.className = "studio3d-engine-option-top";
      const localTitleRow = document.createElement("span");
      localTitleRow.className = "studio3d-engine-option-title";
      localTitleRow.textContent = copy.localTitle;

      const localStatus = document.createElement("span");
      if (route.localReady) {
        localStatus.className = "studio3d-engine-status-pill is-ready";
        localStatus.textContent = localCaps?.blenderVersion
          ? `Blender ${localCaps.blenderVersion}`
          : tr("就绪", "Ready");
      } else if (route.isProbing) {
        localStatus.className = "studio3d-engine-status-pill is-probing";
        localStatus.textContent = tr("检测中…", "Checking…");
      } else {
        localStatus.className = "studio3d-engine-status-pill is-warn";
        localStatus.textContent = tr("不可用", "Unavailable");
      }
      localTop.append(localTitleRow, localStatus);

      const localSub = document.createElement("div");
      localSub.className = "studio3d-engine-option-sub";
      localSub.textContent = copy.localSubtitle;

      localSelectBtn.append(localTop, localSub);

      // Honest model & locality detail line
      if (localCaps?.activeModelLabel) {
        const modelRow = document.createElement("div");
        modelRow.className = "studio3d-engine-option-detail";
        const localityNote = formatLocal3dLocalityNote(localCaps);
        modelRow.textContent = localityNote
          ? tr(
              `当前模型：${localCaps.activeModelLabel} · ${localityNote}`,
              `Model: ${localCaps.activeModelLabel} · ${localityNote}`,
            )
          : tr(`当前模型：${localCaps.activeModelLabel}`, `Model: ${localCaps.activeModelLabel}`);
        localSelectBtn.appendChild(modelRow);
      }

      if (localCaps && !localCaps.eligible) {
        const reasonEl = document.createElement("div");
        reasonEl.className = "studio3d-engine-option-reason";
        reasonEl.textContent = formatLocal3dReasonCode(localCaps.reasonCode);
        localSelectBtn.appendChild(reasonEl);
      }

      localCard.appendChild(localSelectBtn);

      const localFoot = document.createElement("div");
      localFoot.className = "studio3d-engine-option-foot";

      if (localCaps?.reasonCode === "no_blender" || localCaps?.reasonCode === "no_gltf_exporter") {
        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = "studio3d-engine-link-btn";
        dlBtn.textContent = tr("下载 Blender ↗", "Get Blender ↗");
        dlBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void desktop.openExternalUrl?.({ url: BLENDER_DOWNLOAD_URL });
        });
        localFoot.appendChild(dlBtn);
      }
      if (localCaps?.reasonCode === "no_chat_model") {
        const cfgModelBtn = document.createElement("button");
        cfgModelBtn.type = "button";
        cfgModelBtn.className = "studio3d-engine-link-btn";
        cfgModelBtn.textContent = tr("配置对话模型 ↗", "Configure Chat Model ↗");
        cfgModelBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          hooks.closeStudio3dPopovers("studio3d-engine-popover");
          void context.settings.openAiSettingsModal("agent");
        });
        localFoot.appendChild(cfgModelBtn);
      }

      const recheckBtn = document.createElement("button");
      recheckBtn.type = "button";
      recheckBtn.className = "studio3d-engine-link-btn";
      recheckBtn.textContent = tr("重新检测", "Recheck");
      recheckBtn.disabled = localProbing;
      recheckBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void refreshCapabilities(true);
      });
      localFoot.appendChild(recheckBtn);
      localCard.appendChild(localFoot);
      optionsEl.appendChild(localCard);
    }

    if (upsellEl) {
      upsellEl.classList.toggle("hidden", !route.showCloudUpsellInPopover);
      const upsellBtn = getById("btn-studio3d-engine-upsell");
      if (upsellBtn) upsellBtn.textContent = copy.cloudUpsell;
    }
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
        // Reconcile a missed terminal notification without polling the GLB payload.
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
    const paramsBtn = getById<HTMLButtonElement>("btn-local3d-params");
    const refineBtn = getById<HTMLButtonElement>("btn-local3d-refine");
    const adoptBtn = getById<HTMLButtonElement>("btn-local3d-adopt");
    const noticeRow = getById("studio3d-local3d-preview-notice");
    const noticeText = getById("studio3d-local3d-preview-notice-text");
    const saveAsNewBtn = getById<HTMLButtonElement>("btn-local3d-save-as-new");
    if (!bar) return;

    const prev = previewState;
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

    if (badgeEl) {
      if (prev.workspaceSyncPending) {
        badgeEl.textContent = tr("已提交 · 等待同步", "Committed · Sync Pending");
        badgeEl.className = "studio3d-local3d-badge is-sync";
      } else if (prev.showingBefore) {
        badgeEl.textContent = tr("正在对比上一版", "Viewing Previous");
        badgeEl.className = "studio3d-local3d-badge is-compare";
      } else if (!prev.candidate.adoptable) {
        badgeEl.textContent = tr("待修改预览", "Needs Refinement");
        badgeEl.className = "studio3d-local3d-badge is-warn";
      } else {
        badgeEl.textContent = tr("未保存预览", "Unsaved Preview");
        badgeEl.className = "studio3d-local3d-badge";
      }
    }

    if (statsEl) {
      const summary = prev.showingBefore
        ? formatLocal3dStatsSummary(prev.candidate.before)
        : formatLocal3dStatsSummary(prev.candidate.stats, prev.candidate.before);
      const sizeStr = formatBytes(prev.bytes.byteLength);
      statsEl.textContent = summary ? `${summary} · ${sizeStr}` : sizeStr;
    }

    if (localState.studio3dActiveModel?.isUnsavedLocalPreview) {
      const headSub = formatLocal3dPreviewHeadSubtitle(prev.candidate.category, prev.showingBefore);
      localState.studio3dActiveModel.metaFallback = headSub;
      const telemetryEl = getById("studio3d-telemetry");
      if (telemetryEl && !prev.viewerError) telemetryEl.textContent = headSub;
    }

    const hasParams = Boolean(prev.candidate.params && Object.keys(prev.candidate.params).length > 0);
    const hasParent = Boolean(prev.candidate.parentCandidateId);

    if (compareBtn) {
      compareBtn.classList.toggle("hidden", !hasParent);
      compareBtn.disabled = prev.beforeLoading || prev.adopting;
      compareBtn.textContent = prev.beforeLoading
        ? tr("加载上一版…", "Loading…")
        : prev.showingBefore
          ? tr("返回当前版", "Back to Latest")
          : tr("对比上一版", "Compare Previous");
    }

    if (paramsBtn) {
      paramsBtn.classList.toggle("hidden", !hasParams || prev.adopted);
      paramsBtn.disabled = prev.adopting || activeJobs.size >= 2;
      paramsBtn.textContent = tr("调整参数", "Adjust Params");
    }

    if (refineBtn) {
      const isRefiningThisPreview = Boolean(
        editTarget?.kind === "candidate" && editTarget.candidateId === prev.candidate.candidateId,
      );
      refineBtn.classList.toggle("hidden", prev.adopted);
      refineBtn.classList.toggle("is-active", isRefiningThisPreview);
      refineBtn.setAttribute("aria-pressed", String(isRefiningThisPreview));
      refineBtn.disabled = prev.adopting || activeJobs.size >= 2;
      refineBtn.textContent = tr("继续修改", "Refine");
    }

    if (discardBtn) {
      discardBtn.classList.toggle("hidden", prev.adopted);
      discardBtn.disabled = Boolean(pendingStart) || prev.adopting;
      discardBtn.textContent = tr("放弃", "Discard");
    }

    if (adoptBtn) {
      const saveReady = canAdoptCurrentPreview();
      adoptBtn.disabled = !saveReady;
      if (prev.workspaceSyncPending) {
        adoptBtn.textContent = tr("等待同步", "Sync Pending");
        adoptBtn.title = tr("模型已提交，正在等待工作区同步，请勿重复提交", "Committed and waiting for workspace sync. Do not resubmit.");
      } else if (prev.adopting) {
        adoptBtn.textContent = tr("保存中…", "Saving…");
        adoptBtn.title = "";
      } else {
        adoptBtn.textContent = tr("保存到项目", "Save to Project");
        if (!prev.viewerLoaded && !prev.viewerError) {
          adoptBtn.title = tr("等待 3D 视口加载完成后可保存", "Wait for the 3D viewport to finish loading before saving");
        } else if (prev.viewerError) {
          adoptBtn.title = tr("3D 预览加载失败，请继续修改或放弃", "3D preview failed to load. Refine or discard.");
        } else if (!prev.candidate.adoptable) {
          adoptBtn.title = formatLocal3dUnadoptableReason(prev.candidate);
        } else if (prev.showingBefore) {
          adoptBtn.title = tr("请先返回当前版再保存", "Return to the latest version before saving");
        } else if (activeJobs.size > 0) {
          adoptBtn.title = tr("正在重新构建新版本，请等待完成或取消后再保存", "Wait for the active rebuild to finish or cancel before saving");
        } else {
          adoptBtn.title = tr("将此预览原子保存到项目资产目录", "Save this preview atomically to project assets");
        }
      }
    }

    // Inline notice row (unadoptable reason, viewer load error, PROJECT_BUSY, or CAS conflict with Save as New)
    const unadoptableMsg = !prev.candidate.adoptable ? formatLocal3dUnadoptableReason(prev.candidate) : "";
    const effectiveNotice = prev.adoptNotice || prev.viewerError || unadoptableMsg || null;
    const showSaveAsNew = Boolean(prev.adoptConflict && !prev.adoptConflict.slotBlocked && !prev.adopted);

    if (noticeRow && noticeText) {
      noticeRow.classList.toggle("hidden", !effectiveNotice);
      if (effectiveNotice) {
        noticeText.textContent = effectiveNotice;
      }
    }
    if (saveAsNewBtn) {
      saveAsNewBtn.classList.toggle("hidden", !showSaveAsNew);
      saveAsNewBtn.disabled = Boolean(pendingStart) || prev.adopting || !prev.viewerLoaded || !prev.candidate.adoptable;
      saveAsNewBtn.textContent = prev.adopting
        ? tr("保存中…", "Saving…")
        : tr("另存为新模型", "Save as New Model");
    }
  }

  function renderParamsPopover(): void {
    const listEl = getById("studio3d-local3d-params-list");
    const applyBtn = getById<HTMLButtonElement>("btn-local3d-params-apply");
    const resetBtn = getById<HTMLButtonElement>("btn-local3d-params-reset");
    if (!listEl) return;

    const prev = previewState;
    const params = prev?.candidate.params;
    if (!prev || !params) {
      listEl.replaceChildren();
      lastRenderedParamCandidateId = null;
      if (applyBtn) applyBtn.disabled = true;
      return;
    }

    const locale = getActiveWorkbenchLocale();
    const needsRebuild =
      lastRenderedParamCandidateId !== prev.candidate.candidateId ||
      lastRenderedParamLocale !== locale;

    const syncButtons = () => {
      const changed = collectChangedLocal3dParams(params, prev.paramDraft);
      if (applyBtn) {
        applyBtn.disabled = !changed || Boolean(pendingStart) || activeJobs.size >= 2 || prev.adopting;
      }
      if (resetBtn) {
        resetBtn.disabled = !changed || prev.adopting;
      }
    };

    if (!needsRebuild) {
      syncButtons();
      return;
    }

    lastRenderedParamCandidateId = prev.candidate.candidateId;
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
        const currentVal = typeof prev.paramDraft[key] === "number" ? (prev.paramDraft[key] as number) : spec.value;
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
          prev.paramDraft[key] = parsed;
          valEl.textContent = parsed.toFixed(decimals);
          slider.style.setProperty?.("--slider-pct", computeLocal3dSliderPct(parsed, spec.min, spec.max));
          syncButtons();
        });
        row.append(header, slider);
      } else if (spec.type === "color") {
        row.classList.add("is-inline");
        const colorWrap = document.createElement("div");
        colorWrap.className = "studio3d-param-color-wrap";
        const currentHex = typeof prev.paramDraft[key] === "string" ? (prev.paramDraft[key] as string) : spec.value;
        const hexLabel = document.createElement("span");
        hexLabel.className = "studio3d-param-hex";
        hexLabel.textContent = currentHex.toUpperCase();

        const picker = document.createElement("input");
        picker.type = "color";
        picker.className = "studio3d-param-color";
        picker.value = HEX_COLOR_RE.test(currentHex) ? currentHex : spec.value;
        picker.addEventListener("input", () => {
          const next = picker.value.toLowerCase();
          prev.paramDraft[key] = next;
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
        toggle.checked = typeof prev.paramDraft[key] === "boolean" ? (prev.paramDraft[key] as boolean) : spec.value;
        toggle.addEventListener("change", () => {
          prev.paramDraft[key] = toggle.checked;
          syncButtons();
        });
        row.append(labelEl, toggle);
      }

      listEl.appendChild(row);
    }

    syncButtons();
  }

  function renderDockLocalState(route: Studio3dEngineRouteResult): void {
    const isLocal = route.activeEngine === "local" && isSupported();
    const copy = getLocal3dEngineCopy();

    // Incremental Edit Bar
    const editBar = getById("studio3d-local3d-edit-bar");
    const editText = getById("studio3d-local3d-edit-text");
    if (editBar && editText) {
      const showEdit = isLocal && Boolean(editTarget);
      editBar.classList.toggle("hidden", !showEdit);
      if (showEdit && editTarget) {
        editText.textContent = tr(
          `正在微调当前模型 · ${editTarget.title}`,
          `Refining current model · ${editTarget.title}`,
        );
      }
    }

    // Honest single-line dock note (image unsupported with ref attached OR static character note)
    const noteBar = getById("studio3d-local3d-dock-note");
    const noteText = getById("studio3d-local3d-dock-note-text");
    const noteAction = getById<HTMLButtonElement>("btn-local3d-dock-note-action");
    const refImage = hooks.getSelectedReferenceImage();
    const refBlocked = isReferenceImageBlocked();
    const selectedCategory = hooks.getSelectedCategory();

    if (noteBar && noteText) {
      if (isLocal && refBlocked.blocked && refImage) {
        noteBar.classList.remove("hidden");
        noteBar.classList.add("is-warn");
        noteText.textContent = tr(
          "当前对话模型不支持图片输入，请先清除参考图后再生成",
          "Active chat model does not support image input. Clear the reference image before generating.",
        );
        if (noteAction) {
          noteAction.classList.remove("hidden");
          noteAction.textContent = tr("移除参考图", "Remove Reference");
          noteAction.onclick = () => hooks.clearSelectedReferenceImage();
        }
      } else if (isLocal && selectedCategory === "character") {
        noteBar.classList.remove("hidden");
        noteBar.classList.remove("is-warn");
        noteText.textContent = copy.characterStaticNote;
        noteAction?.classList.add("hidden");
      } else if (isLocal && !editTarget && localState.studio3dSelectedKey?.startsWith("file:")) {
        noteBar.classList.remove("hidden", "is-warn");
        noteText.textContent = tr("将按描述新建模型，当前模型保持不变", "Generates a new model from your prompt. The selected model stays unchanged.");
        noteAction?.classList.add("hidden");
      } else {
        noteBar.classList.add("hidden");
        noteBar.classList.remove("is-warn");
        noteAction?.classList.add("hidden");
      }
    }

    // Guard "+ Reference" trigger when active chat model does not support inline images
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

    // Honest category tooltips for Local Blender vs Cloud 3D
    const catSeg = dom.ai3dCategorySeg ?? getById("ai-3d-category-seg");
    const charBtn = catSeg?.querySelector<HTMLButtonElement>('[data-ai3d-category="character"]');
    if (charBtn) {
      charBtn.title = isLocal
        ? tr("角色：本地 Blender 生成静态角色造型，不含自动绑骨", "Character: Local Blender static character mesh (no auto-rigging)")
        : tr("角色：10 万面精细档位，自动附带自然站姿便于绑骨动画", "Character: 100k hero detail with natural T-pose for auto-rigging");
    }

    // Prompt placeholder & submit button copy
    if (dom.ai3dPromptInput) {
      dom.ai3dPromptInput.placeholder =
        isLocal && editTarget
          ? tr(
              "描述想微调的地方（例如：把握柄加长、主体换成暖金色，Shift+Enter 换行）…",
              "Describe what to refine (e.g. lengthen the handle, switch to warm gold; Shift+Enter for new line)…",
            )
          : tr(
              "描述你想生成的 3D 模型（外观、材质、配色等，Shift+Enter 换行）…",
              "Describe the 3D model (silhouette, material, colors; Shift+Enter for new line)…",
            );
    }

    if (isLocal) {
      if (pendingStart) {
        dom.btnAi3dGenerate.textContent = tr("提交中…", "Submitting…");
      } else if (editTarget) {
        dom.btnAi3dGenerate.textContent = tr("应用修改", "Apply Edit");
      } else if (activeJobs.size === 1) {
        dom.btnAi3dGenerate.textContent = tr("加入排队", "Queue 3D");
      } else {
        dom.btnAi3dGenerate.textContent = tr("生成 3D", "Generate 3D");
      }
    }

    // Refine-saved button in viewport head for saved local-<32hex>-v1.glb project models
    const refineSavedBtn = getById<HTMLButtonElement>("btn-studio3d-local3d-refine-saved");
    if (refineSavedBtn) {
      const active = localState.studio3dActiveModel;
      const canRefineSaved = Boolean(
        isSupported() &&
        active &&
        !active.isUnsavedLocalPreview &&
        isSavedLocal3dAssetPath(active.relPath) &&
        projectState.snapshot,
      );
      refineSavedBtn.classList.toggle("hidden", !canRefineSaved);
      refineSavedBtn.disabled = !canRefineSaved || activeJobs.size >= 2;
    }

    // Maintain Single Pure-White Primary CTA rule when unsaved preview bar's Save CTA is visible
    if (previewState && !previewState.adopted) {
      dom.btnAi3dGenerate.classList.add("is-secondary-cta");
    }
  }

  function render(): void {
    const route = getRoute();
    renderEngineHeaderAndGuide(route);
    renderEnginePopover(route);
    renderProgressCapsule();
    renderPreviewBar();
    renderParamsPopover();
    renderDockLocalState(route);
  }

  function getShelfEntry(): Local3dShelfEntry | null {
    const running = currentRunningJob();
    if (pendingStart && !running) {
      return {
        key: "local3d-start", title: pendingStart.label, subtitle: tr("正在提交…", "Submitting…"),
        tooltip: pendingStart.label, active: false, variant: "pending", onClick: () => {},
      };
    }
    if (running) {
      return {
        key: `local3d-job:${running.jobId}`,
        title: running.label || tr("本地 3D 模型", "Local 3D Model"),
        subtitle: formatLocal3dStage(running.stage),
        tooltip: `${running.label} · ${formatLocal3dStage(running.stage)}`,
        active: false,
        variant: "pending",
        onClick: () => {},
      };
    }
    if (previewState && !previewState.adopted) {
      const prev = previewState;
      const key = `local3d:${prev.candidate.candidateId}`;
      return {
        key,
        title: prev.title,
        subtitle: tr(
          `未保存预览 · ${formatBytes(prev.bytes.byteLength)}`,
          `Unsaved Preview · ${formatBytes(prev.bytes.byteLength)}`,
        ),
        tooltip: `${prev.title} (${formatBytes(prev.bytes.byteLength)})`,
        active: localState.studio3dSelectedKey === key || localState.studio3dSelectedKey === `${key}:before`,
        variant: prev.candidate.adoptable ? "ready" : "mesh",
        onClick: () => {
          prev.showingBefore = false;
          prev.viewerLoaded = false;
          prev.viewerError = null;
          hooks.loadModelIntoInlineViewport({
            key,
            title: prev.title,
            glbDataUrl: prev.blobUrl,
            glbBytes: prev.bytes,
            bytes: prev.bytes.byteLength,
            local3dCandidateId: prev.candidate.candidateId,
            isUnsavedLocalPreview: true,
            metaFallback: formatLocal3dPreviewHeadSubtitle(prev.candidate.category, false),
          });
          render();
        },
      };
    }
    return null;
  }

  function bindEvents(): void {
    if (eventsBound) return;
    eventsBound = true;

    getById("btn-local3d-cancel")?.addEventListener("click", () => {
      void handleCancelActiveJob();
    });
    getById("btn-local3d-discard")?.addEventListener("click", () => {
      void handleDiscardPreview();
    });
    getById("btn-local3d-compare")?.addEventListener("click", () => {
      void handleToggleComparePrevious();
    });
    getById("btn-local3d-refine")?.addEventListener("click", () => {
      enterPreviewRefineMode();
    });
    getById("btn-local3d-adopt")?.addEventListener("click", () => {
      void handleAdoptPreview(false);
    });
    getById("btn-local3d-save-as-new")?.addEventListener("click", () => {
      void handleAdoptPreview(true);
    });
    getById("btn-local3d-edit-exit")?.addEventListener("click", () => {
      exitEditMode();
    });
    getById("btn-local3d-params-reset")?.addEventListener("click", () => {
      if (!previewState?.candidate.params) return;
      previewState.paramDraft = buildInitialParamDraft(previewState.candidate.params);
      lastRenderedParamCandidateId = null;
      renderParamsPopover();
    });
    getById("btn-local3d-params-apply")?.addEventListener("click", () => {
      void handleApplyParamOverrides();
    });
    getById("btn-studio3d-engine-upsell")?.addEventListener("click", () => {
      hooks.closeStudio3dPopovers("studio3d-engine-popover");
      void context.settings.openAiSettingsModal("providers", undefined, {
        providerFilter: "model3d",
        expandProviderId: "voxa3d",
      });
    });
    getById("btn-studio3d-local3d-refine-saved")?.addEventListener("click", () => {
      const active = localState.studio3dActiveModel;
      if (active?.relPath && isSavedLocal3dAssetPath(active.relPath)) {
        startSavedAssetRefine(active.relPath, active.title);
      }
    });

    if (isSupported()) {
      try { ensureProgressSubscribed(); }
      catch { showGenerationError(formatLocal3dError("LOCAL_3D_CONNECTION_LOST")); }
      void refreshCapabilities();
    }
  }

  function resetForProjectSwitch(): void {
    sessionGeneration++;
    pendingStart = null;
    localCaps = null;
    getById("studio3d-local3d-error")?.classList.add("hidden");
    clearReprobeTimer();
    reprobeRetries = 0;
    earlyEventBuffer.length = 0;
    activeJobs.clear();
    blobUrls.revokeAll();
    previewState = null;
    editTarget = null;
    lastRenderedParamCandidateId = null;
    hooks.closeStudio3dPopovers("studio3d-local3d-params-popover");
    hooks.closeStudio3dPopovers("studio3d-engine-popover");
    render();
    if (isSupported()) {
      void refreshCapabilities(true);
    }
  }

  function dispose(): void {
    sessionGeneration++;
    clearInterval(progressTimer);
    pendingStart = null;
    clearReprobeTimer();
    unsubscribeProgressIfNeeded();
    earlyEventBuffer.length = 0;
    activeJobs.clear();
    blobUrls.revokeAll();
    previewState = null;
    editTarget = null;
  }

  return {
    isSupported,
    getActiveEngine,
    isLocalEngineActive,
    getCapabilities: () => localCaps,
    refreshCapabilities,
    isBusy: () => Boolean(pendingStart) || activeJobs.size >= 2 || Boolean(previewState?.adopting),
    hasActiveJobs: () => activeJobs.size > 0,
    hasUnsavedPreview: () => Boolean(previewState && !previewState.adopted),
    isEditing: () => Boolean(editTarget),
    getPromptMaxChars: () => (editTarget ? LOCAL_3D_EDIT_MAX_CHARS : LOCAL_3D_PROMPT_MAX_CHARS),
    isReferenceImageBlocked,
    getShelfEntry,
    handleGenerateSubmit,
    handleApplyParamOverrides,
    handleCancelActiveJob,
    handleDiscardPreview,
    handleToggleComparePrevious,
    handleAdoptPreview,
    startSavedAssetRefine,
    enterPreviewRefineMode,
    exitEditMode,
    handleSceneLoaded,
    handleSceneError,
    handleWorkspaceModelSelected,
    handleCategoryChanged: () => {
      render();
      hooks.syncAi3dPromptLimit();
    },
    handleNew3dClicked: () => {
      getById("studio3d-local3d-error")?.classList.add("hidden");
      if (editTarget) exitEditMode();
      else render();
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
