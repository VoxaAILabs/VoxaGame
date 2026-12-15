import {
  MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES,
  type MediaCapabilitiesStatus,
  type ResolveModelSourceResult,
} from "@pressmake/protocol";
import type { WorkspaceFileEntry } from "../types.js";
import type { PersistedMediaTask } from "../workshop-helpers.js";
import { tr } from "../i18n/runtime-locale.js";

/** Files above 20 MB require explicit user confirmation before loading into the 3D previewer. */
export const LARGE_GLB_PREVIEW_THRESHOLD_BYTES = MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES;

const RAW_SOURCE_DIR_RE = /(?:^|\/)art-source\//i;
const RAW_SOURCE_STEM_RE = /(?:^|[_\-\s])raw$/i;
const GENERIC_TASK_LABEL_RE =
  /^(后台\s*3D\s*模型|上次\s*3D\s*生成任务|AI\s*3D\s*模型|新\s*3D\s*模型|后台背景音乐|后台游戏音效|上次\s*AI\s*背景音乐任务|上次\s*AI\s*音效任务)$/i;

export function normalizeWorkshopRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

export function isLargeGlbPreviewFile(bytes: number): boolean {
  return Number.isFinite(bytes) && bytes > LARGE_GLB_PREVIEW_THRESHOLD_BYTES;
}

/**
 * Identifies unoptimized high-poly raw source masters (`art-source/*` or `*_raw.glb` / `*-raw.glb`)
 * that should be tucked into the collapsed backup section rather than shown as default game models.
 */
export function isRawSourceModelPath(relPath: string): boolean {
  const normalized = normalizeWorkshopRelPath(relPath);
  if (!normalized) return false;
  if (RAW_SOURCE_DIR_RE.test(normalized)) return true;
  const fileName = normalized.split("/").pop() ?? normalized;
  const stem = fileName.replace(/\.(glb|gltf|blend)$/i, "").trim();
  return RAW_SOURCE_STEM_RE.test(stem);
}

export interface PartitionedStudio3dFiles {
  readonly gameModels: WorkspaceFileEntry[];
  readonly rawSourceModels: WorkspaceFileEntry[];
}

export function partitionStudio3dFiles(
  files: readonly WorkspaceFileEntry[],
  manifestSlots?: readonly { kind: string; adoptedPath: string }[],
): PartitionedStudio3dFiles {
  const glbFiles = files.filter((f) => f.kind === "model3d" && /\.glb$/i.test(f.path));
  const adoptedSlotOrder = new Map<string, number>();
  for (const slot of manifestSlots ?? []) {
    if (slot.kind !== "model3d") continue;
    const norm = normalizeWorkshopRelPath(slot.adoptedPath);
    if (norm && !isRawSourceModelPath(norm) && !adoptedSlotOrder.has(norm)) {
      adoptedSlotOrder.set(norm, adoptedSlotOrder.size);
    }
  }

  const gameModels: WorkspaceFileEntry[] = [];
  const rawSourceModels: WorkspaceFileEntry[] = [];
  for (const file of glbFiles) {
    if (isRawSourceModelPath(file.path)) {
      rawSourceModels.push(file);
    } else {
      gameModels.push(file);
    }
  }

  gameModels.sort((a, b) => {
    const aNorm = normalizeWorkshopRelPath(a.path);
    const bNorm = normalizeWorkshopRelPath(b.path);
    const aSlot = adoptedSlotOrder.get(aNorm);
    const bSlot = adoptedSlotOrder.get(bNorm);
    if (aSlot !== undefined && bSlot !== undefined) return aSlot - bSlot;
    if (aSlot !== undefined) return -1;
    if (bSlot !== undefined) return 1;
    const aInModels = aNorm.toLowerCase().startsWith("assets/models/") ? 0 : 1;
    const bInModels = bNorm.toLowerCase().startsWith("assets/models/") ? 0 : 1;
    if (aInModels !== bInModels) return aInModels - bInModels;
    return aNorm.localeCompare(bNorm);
  });

  rawSourceModels.sort((a, b) =>
    normalizeWorkshopRelPath(a.path).localeCompare(normalizeWorkshopRelPath(b.path)),
  );

  return { gameModels, rawSourceModels };
}

/**
 * Picks which game-ready model to auto-select when opening or refreshing the 3D Models tab.
 * NEVER auto-selects a raw source high-poly backup file.
 */
export function pickDefaultStudio3dSelection(params: {
  readonly gameModels: readonly WorkspaceFileEntry[];
  readonly currentSelectedKey: string | null;
  readonly hasActiveModel: boolean;
}): WorkspaceFileEntry | null {
  if (params.currentSelectedKey === "__new__") return null;
  if (params.currentSelectedKey?.startsWith("file:")) {
    const targetPath = params.currentSelectedKey.slice("file:".length);
    const matchedGame = params.gameModels.find((f) => f.path === targetPath);
    if (matchedGame) {
      return params.hasActiveModel && isLargeGlbPreviewFile(matchedGame.bytes) ? null : matchedGame;
    }
    // If the user explicitly opened a raw backup file, don't force-reload or hijack it on refresh.
    if (isRawSourceModelPath(targetPath) && params.hasActiveModel) return null;
  }
  if (!params.hasActiveModel && params.gameModels.length > 0) {
    return params.gameModels[0]!;
  }
  return null;
}

export interface Plain3dModelOptionLike {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string;
}

const KNOWN_3D_STYLE_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  textured: ["带贴图（推荐）", "Textured (Recommended)"],
  mesh: ["纯白模", "Untextured Mesh"],
  lowpoly_textured: ["轻量带贴图", "Low-Poly Textured"],
  lowpoly: ["轻量白模", "Low-Poly Mesh"],
  "v3.0-20250812": ["标准带贴图", "Standard Textured"],
  "v3.1-20260211": ["精细带贴图", "Detailed Textured"],
  "P2-20260801": ["高精带贴图", "High-Detail Textured"],
  "meshy-6": ["标准带贴图", "Standard Textured"],
  "meshy-7": ["精细带贴图", "Detailed Textured"],
  "meshy-t2.5": ["快速带贴图", "Fast Textured"],
};

function basePlain3dModelLabel(option: Plain3dModelOptionLike): string {
  const exact = KNOWN_3D_STYLE_LABELS[option.modelId];
  if (exact) return tr(exact[0], exact[1]);
  const lowerId = option.modelId.toLowerCase();
  if (lowerId.includes("lowpoly") && (lowerId.includes("tex") || lowerId.includes("pbr"))) {
    return tr("轻量带贴图", "Low-Poly Textured");
  }
  if (lowerId.includes("lowpoly") || lowerId.includes("low-poly")) return tr("轻量白模", "Low-Poly Mesh");
  if (lowerId.includes("mesh") || lowerId.includes("white") || lowerId.includes("untextured")) {
    return tr("纯白模", "Untextured Mesh");
  }
  if (lowerId.includes("tex") || lowerId.includes("pbr")) return tr("带贴图（推荐）", "Textured (Recommended)");
  const cleaned = option.displayName
    .replace(/\b(?:Voxa\s*3D|Voxa3D|Tripo(?:\s*3D)?|Meshy(?:\s*3D)?)\b/gi, "")
    .replace(/\s*\((?:MCP|textured|mesh|lowpoly_textured|lowpoly)\)\s*/gi, "")
    .replace(/^[\s·/\-–—]+|[\s·/\-–—]+$/g, "")
    .trim();
  return cleaned || tr("带贴图模型", "Textured Model");
}

/**
 * Formats 3D generation style options in plain creator language (e.g. `带贴图（推荐）`, `纯白模`),
 * keeping internal vendor names tucked away in Provider Settings.
 */
export function formatPlain3dModelOptionLabels(
  options: readonly Plain3dModelOptionLike[],
): Map<string, string> {
  const rawLabels = options.map((opt) => basePlain3dModelLabel(opt));
  const counts = new Map<string, number>();
  for (const label of rawLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const result = new Map<string, string>();
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const base = rawLabels[i]!;
    const total = counts.get(base) ?? 1;
    const key = `${opt.providerId}::${opt.modelId}`;
    if (total <= 1) {
      result.set(key, base);
    } else {
      const idx = (seen.get(base) ?? 0) + 1;
      seen.set(base, idx);
      result.set(key, tr(`${base} · 风格 ${idx}`, `${base} · Style ${idx}`));
    }
  }
  return result;
}

export function formatPlain3dTaskLabel(rawLabel: string | undefined): string {
  const trimmed = (rawLabel ?? "").trim();
  if (!trimmed || GENERIC_TASK_LABEL_RE.test(trimmed)) return "";
  return trimmed.length > 28 ? `${trimmed.slice(0, 28)}…` : trimmed;
}

export interface FilteredStudio3dTasks {
  readonly visibleTasks: PersistedMediaTask[];
  readonly obsoleteTasks: PersistedMediaTask[];
}

/**
 * Filters persisted media tasks so already-completed / already-adopted tasks silently disappear
 * instead of piling up zombie rows beneath the 3D viewport.
 */
export function filterVisibleMediaTasks(
  tasks: readonly PersistedMediaTask[],
  collectedMediaOperations: ReadonlySet<string>,
): FilteredStudio3dTasks {
  const visibleTasks: PersistedMediaTask[] = [];
  const obsoleteTasks: PersistedMediaTask[] = [];

  for (const task of tasks) {
    const finished = task.status === "ready" || task.status === "completed";
    if (finished && collectedMediaOperations.has(`${task.kind}:${task.operationId}`)) {
      obsoleteTasks.push(task);
      continue;
    }
    // A legacy "completed" row may refer to a preview that only lived in memory.
    visibleTasks.push(task.status === "completed" ? { ...task, status: "ready" } : task);
  }

  return { visibleTasks, obsoleteTasks };
}

export type Studio3dVoxaPromoState = "unconfigured" | "configured";

/**
 * Resolves the 3D Models tab Voxa3D touchpoint state:
 * - "unconfigured": show the restrained neutral guide strip with Configure Key + Visit voxa3d.ai ↗
 * - "configured": collapse to a quiet corner attribution (`Powered by Voxa3D ↗`)
 */
export function resolveStudio3dVoxaPromoState(
  caps: Pick<MediaCapabilitiesStatus, "providers"> | null | undefined,
): Studio3dVoxaPromoState {
  const voxa = caps?.providers?.find((p) => p.id === "voxa3d");
  return voxa && (voxa.hasSecret || voxa.connected) ? "configured" : "unconfigured";
}

const UNTEXTURED_3D_MODEL_RE = /(?:^|[_-])(?:mesh|white|untextured)(?:$|[_-])|^(?:lowpoly|low-poly)$/i;
const TEXTURED_3D_MODEL_RE = /tex|pbr/i;

export function isUntextured3dModelId(modelId: string): boolean {
  const clean = modelId.trim().toLowerCase();
  if (!clean) return false;
  if (TEXTURED_3D_MODEL_RE.test(clean)) return false;
  return UNTEXTURED_3D_MODEL_RE.test(clean);
}

/**
 * Always resolves the active 3D provider's default textured model so the 3D workshop
 * never exposes or silently falls back to an untextured/white-mesh variant.
 */
export function resolveDefaultTextured3dModel(
  caps: Pick<MediaCapabilitiesStatus, "availableModels" | "resolvedDefaults"> | null | undefined,
): MediaCapabilitiesStatus["availableModels"]["model3d"][number] | null {
  if (!caps) return null;
  const models = caps.availableModels?.model3d ?? [];
  const base = caps.resolvedDefaults?.model3d ?? models[0] ?? null;
  if (!base) return null;

  if (base.protocol === "voxa-3d-mcp") {
    const voxaTextured = models.find(
      (m) => m.providerId === base.providerId && m.modelId.trim().toLowerCase() === "textured",
    );
    return voxaTextured ?? { ...base, modelId: "textured" };
  }

  if (!isUntextured3dModelId(base.modelId)) {
    return base;
  }

  const sameProvider = models.filter((m) => m.providerId === base.providerId);
  const explicitTextured = sameProvider.find(
    (m) => TEXTURED_3D_MODEL_RE.test(m.modelId) && !isUntextured3dModelId(m.modelId),
  );
  if (explicitTextured) return explicitTextured;
  const nonUntextured = sameProvider.find((m) => !isUntextured3dModelId(m.modelId));
  return nonUntextured ?? base;
}

/**
 * Compact provider name for the 3D dock engine trigger (strips noisy protocol suffixes).
 */
export function formatCompact3dProviderLabel(providerName: string, displayName?: string): string {
  const raw = (providerName || displayName || "").trim();
  if (!raw) return tr("3D 服务", "3D Service");
  const cleaned = raw
    .replace(/\s*\((?:MCP|API|CLI)\)\s*/gi, " ")
    .replace(/\s+(?:MCP|API|CLI|Studio)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || raw;
}

const LOCAL_3D_SAVED_ASSET_PATH_RE = /^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/;

export interface Studio3dOriginInput {
  readonly relPath?: string | undefined;
  readonly isUnsavedLocalPreview?: boolean | undefined;
  readonly cloudProviderLabel?: string | null | undefined;
  readonly resolvedSource?: Pick<ResolveModelSourceResult, "origin" | "providerName"> | null | undefined;
  readonly manifestSlots?: readonly {
    readonly kind: string;
    readonly adoptedPath: string;
    readonly provenance?: {
      readonly source?: string | undefined;
      readonly provider?: string | undefined;
    } | undefined;
  }[] | undefined;
}

/**
 * Resolves an honest, single-phrase provenance label for the 3D stage header.
 * Never guesses: falls back to neutral "Project Model" when evidence is absent or conflicting.
 */
export function resolveStudio3dOriginLabel(input: Studio3dOriginInput): string {
  if (input.isUnsavedLocalPreview) {
    return tr("由 Blender 生成", "Built with Blender");
  }
  if (input.resolvedSource) {
    switch (input.resolvedSource.origin) {
      case "blender":
        return tr("由 Blender 生成", "Built with Blender");
      case "voxa3d":
        return tr("由 Voxa3D 生成", "Generated by Voxa3D");
      case "cloud": {
        const name = input.resolvedSource.providerName?.trim()
          ? formatCompact3dProviderLabel(input.resolvedSource.providerName)
          : "";
        return name ? tr(`由 ${name} 生成`, `Generated by ${name}`) : tr("项目模型", "Project Model");
      }
      case "user-upload":
        return tr("本地导入", "Imported locally");
      case "unknown":
        return tr("项目模型", "Project Model");
    }
  }
  const normPath = input.relPath ? normalizeWorkshopRelPath(input.relPath) : "";
  if (normPath && LOCAL_3D_SAVED_ASSET_PATH_RE.test(normPath)) {
    return tr("由 Blender 生成", "Built with Blender");
  }
  if (!normPath && input.cloudProviderLabel?.trim()) {
    const provider = formatCompact3dProviderLabel(input.cloudProviderLabel);
    if (/^voxa\s*3d$/i.test(provider)) {
      return tr("由 Voxa3D 生成", "Generated by Voxa3D");
    }
    return tr(`由 ${provider} 生成`, `Generated by ${provider}`);
  }
  if (normPath && input.manifestSlots && input.manifestSlots.length > 0) {
    const matching = input.manifestSlots.filter(
      (slot) => slot.kind === "model3d" && normalizeWorkshopRelPath(slot.adoptedPath) === normPath,
    );
    if (matching.length > 0) {
      const tags = new Set<string>();
      for (const slot of matching) {
        const prov = slot.provenance;
        if (!prov) {
          tags.add("unknown");
          continue;
        }
        if (prov.source === "user-upload") {
          tags.add("upload");
          continue;
        }
        if (prov.source === "generated") {
          const rawProvider = prov.provider?.trim() ?? "";
          if (/^voxa\s*3d$/i.test(rawProvider)) {
            tags.add("voxa3d");
          } else if (/blender/i.test(rawProvider)) {
            tags.add("blender");
          } else if (rawProvider) {
            tags.add(`provider:${formatCompact3dProviderLabel(rawProvider)}`);
          } else {
            // Bare `generated` without verified provider cannot claim Voxa3D or Blender.
            tags.add("unknown");
          }
          continue;
        }
        if (prov.provider && /blender/i.test(prov.provider)) {
          tags.add("blender");
          continue;
        }
        tags.add("unknown");
      }
      if (tags.size === 1) {
        const only = [...tags][0]!;
        if (only === "blender") return tr("由 Blender 生成", "Built with Blender");
        if (only === "voxa3d") return tr("由 Voxa3D 生成", "Generated by Voxa3D");
        if (only === "upload") return tr("本地导入", "Imported locally");
        if (only.startsWith("provider:")) {
          const name = only.slice("provider:".length);
          return tr(`由 ${name} 生成`, `Generated by ${name}`);
        }
      }
    }
  }
  return tr("项目模型", "Project Model");
}

/**
 * Computes shelf disambiguators ONLY when multiple models share the same display name.
 */
export function buildStudio3dShelfDisambiguators(
  entries: readonly { readonly path: string; readonly displayName: string }[],
): Map<string, string> {
  const byName = new Map<string, Array<{ readonly path: string; readonly displayName: string }>>();
  for (const e of entries) {
    const key = e.displayName.trim().toLowerCase();
    const group = byName.get(key) ?? [];
    group.push(e);
    byName.set(key, group);
  }
  const out = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length <= 1) continue;
    const parsed = group.map((e) => {
      const norm = normalizeWorkshopRelPath(e.path);
      const parts = norm.split("/").filter(Boolean);
      const fileStem = (parts.at(-1) ?? norm).replace(/\.glb$/i, "");
      const parent = parts.length >= 2 ? parts.at(-2)! : "";
      return { e, norm, fileStem, parent };
    });
    const stemCounts = new Map<string, number>();
    for (const p of parsed) {
      const k = p.fileStem.toLowerCase();
      stemCounts.set(k, (stemCounts.get(k) ?? 0) + 1);
    }
    for (const p of parsed) {
      const stemUnique = (stemCounts.get(p.fileStem.toLowerCase()) ?? 0) === 1;
      const stemDiffers = p.fileStem.toLowerCase() !== p.e.displayName.trim().toLowerCase();
      let note: string;
      if (p.fileStem && stemUnique && stemDiffers) {
        note = p.fileStem;
      } else if (p.parent && p.fileStem) {
        note = `${p.parent}/${p.fileStem}`;
      } else {
        note = p.parent || p.norm;
      }
      out.set(p.e.path, note);
    }
  }
  return out;
}

const REFERENTIAL_ZH_PATTERNS: readonly RegExp[] = [
  /把(?:这个|这辆|这台|这只|这款|这套|当前|现有|上面|左侧|选中|它|此)(?:的)?(?:模型|汽车|赛车|跑车|车子|车|角色|人物|道具|物体|资产)?[\s\S]{0,24}(?:优化|修改|微调|精修|改|调|换|加|删|去掉|修|重做|做精致|更精致|变|升级|美化|涂装|配色|细节|精细|重绘)/,
  /(?:优化|修改|微调|精修|改造|完善|升级|调整|美化|重做)(?:一下|下)?(?:这个|这辆|这台|这只|这款|当前|现有|上面|选中|此)(?:模型|汽车|赛车|跑车|车子|车|角色|人物|道具|物体|资产)?/,
  /(?:给|帮|为|将)(?:这个|这辆|这台|这只|当前|现有|它|此)(?:模型|汽车|赛车|跑车|车子|车|角色|人物|道具|物体|资产)?[\s\S]{0,18}(?:加|换|改|优化|调|修|升级|上色|去|做)/,
  /(?:这个|这辆|这台|这只|当前|现有)(?:模型|汽车|赛车|跑车|车子|车|角色|人物|道具|物体)[\s\S]{0,16}(?:优化|改|精致|精细|粗糙|太糙|换|加|减|调|修|升级|不好看|细节)/,
  /(?:在此基础上|基于当前|基于这个|基于此模型|原地修改|继续优化|接着改|继续修改)/,
];

const REFERENTIAL_EN_PATTERNS: readonly RegExp[] = [
  /\b(?:refine|improve|polish|optimize|modify|edit|update|tweak|upgrade|retexture|fix|remodel|enhance|adjust|change|rework)\b[\s\S]{0,28}\b(?:this|the\s+current|current|the\s+selected|selected|existing)\s+(?:model|car|vehicle|kart|character|prop|mesh|asset|one)\b/i,
  /\b(?:refine|improve|polish|optimize|modify|edit|update|tweak|upgrade|retexture|fix|remodel|enhance|adjust|change|rework)\s+it\b/i,
  /\b(?:make|turn)\s+(?:this(?:\s+(?:model|car|vehicle|kart|character|prop|mesh|asset|one))?|the\s+current\s+(?:model|car|vehicle|character|prop)|the\s+selected\s+(?:model|car|vehicle|character|prop)|it)\b[\s\S]{0,30}\b(?:better|detailed|more|less|bigger|smaller|sleeker|sharper|cooler|metallic|glossy|aaa|higher|finer|cleaner|prettier|refined)\b/i,
  /\b(?:add|remove|replace|swap|change)\b[\s\S]{0,24}\b(?:on|to|from|for)\s+(?:this|the\s+current|the\s+selected)\s+(?:model|car|vehicle|kart|character|prop|mesh|asset|one)\b/i,
  /\bbased\s+on\s+(?:this|the\s+current|the\s+selected)\s+(?:model|car|vehicle|kart|character|prop|mesh|asset)\b/i,
];

/**
 * Detects prompts in Create mode that explicitly refer to modifying/optimizing
 * the currently viewed 3D model, so the UI can show a one-time honest confirmation
 * instead of silently creating an unrelated new model.
 */
export function isReferentialEditPrompt(rawPrompt: string): boolean {
  const trimmed = rawPrompt.trim();
  if (trimmed.length < 3) return false;
  for (const re of REFERENTIAL_ZH_PATTERNS) {
    if (re.test(trimmed)) return true;
  }
  for (const re of REFERENTIAL_EN_PATTERNS) {
    if (re.test(trimmed)) return true;
  }
  return false;
}
