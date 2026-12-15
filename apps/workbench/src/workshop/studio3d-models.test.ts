import { describe, expect, it, vi } from "vitest";
import type { WorkspaceFileEntry } from "../types.js";
import { formatStudio3dDisplayName, type PersistedMediaTask } from "../workshop-helpers.js";
import { extractLanHostLabel, formatQrSvgDataUrl, resolveLanQrSvgForUrl } from "../preview-stage.js";
import {
  LARGE_GLB_PREVIEW_THRESHOLD_BYTES,
  buildStudio3dShelfDisambiguators,
  filterVisibleMediaTasks,
  formatCompact3dProviderLabel,
  formatPlain3dModelOptionLabels,
  formatPlain3dTaskLabel,
  isLargeGlbPreviewFile,
  isRawSourceModelPath,
  isReferentialEditPrompt,
  isUntextured3dModelId,
  partitionStudio3dFiles,
  pickDefaultStudio3dSelection,
  resolveDefaultTextured3dModel,
  resolveStudio3dOriginLabel,
  resolveStudio3dVoxaPromoState,
} from "./studio3d-models.js";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import {
  VOXA3D_DESKTOP_PROMO_URL,
  isSafeVoxa3dExternalUrl,
  openVoxa3dExternal,
} from "../voxa3d-promo.js";

function glb(path: string, bytes: number): WorkspaceFileEntry {
  return { path, bytes, kind: "model3d", editable: false };
}

describe("3D Assets Workshop model partitioning, RAW hiding, zombie task cleanup & LAN QR lookup", () => {
  it("classifies art-source/ and *_raw / *-raw GLBs as raw backups without false-positives", () => {
    expect(isRawSourceModelPath("art-source/char_bear_raw.glb")).toBe(true);
    expect(isRawSourceModelPath("art-source/hero.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char_bear_raw.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char-bear-raw.glb")).toBe(true);
    expect(isRawSourceModelPath("assets/models/char bear raw.glb")).toBe(true);

    expect(isRawSourceModelPath("assets/models/char_bear.glb")).toBe(false);
    expect(isRawSourceModelPath("assets/models/strawberry.glb")).toBe(false);
    expect(isRawSourceModelPath("assets/models/crawler.glb")).toBe(false);
  });

  it("partitions game models ahead of RAW source backups and never auto-selects 71 MB RAW models", () => {
    const files: WorkspaceFileEntry[] = [
      glb("art-source/char_bear_raw.glb", 74_448_896),
      glb("art-source/char_cat_raw.glb", 69_730_304),
      glb("art-source/char_duck_raw.glb", 68_052_582),
      glb("art-source/char_shiba_raw.glb", 72_037_171),
      glb("assets/models/char_bear.glb", 1_677_721),
      glb("assets/models/char_cat.glb", 1_572_864),
      glb("assets/models/char_duck.glb", 1_468_006),
      glb("assets/models/char_shiba.glb", 3_670_016),
    ];

    const { gameModels, rawSourceModels } = partitionStudio3dFiles(files, [
      { kind: "model3d", adoptedPath: "assets/models/char_shiba.glb" },
      { kind: "model3d", adoptedPath: "assets/models/char_bear.glb" },
    ]);

    expect(gameModels.map((f) => f.path)).toEqual([
      "assets/models/char_shiba.glb",
      "assets/models/char_bear.glb",
      "assets/models/char_cat.glb",
      "assets/models/char_duck.glb",
    ]);
    expect(rawSourceModels).toHaveLength(4);
    expect(rawSourceModels.every((f) => f.path.startsWith("art-source/"))).toBe(true);

    const autoSelected = pickDefaultStudio3dSelection({
      gameModels,
      currentSelectedKey: null,
      hasActiveModel: false,
    });
    expect(autoSelected?.path).toBe("assets/models/char_shiba.glb");

    // When ONLY raw backups exist, NEVER auto-select a 71 MB raw model!
    const onlyRawSelected = pickDefaultStudio3dSelection({
      gameModels: [],
      currentSelectedKey: null,
      hasActiveModel: false,
    });
    expect(onlyRawSelected).toBeNull();
  });

  it("gates GLB files strictly larger than 20 MB behind manual confirmation", () => {
    expect(isLargeGlbPreviewFile(1_600_000)).toBe(false);
    expect(isLargeGlbPreviewFile(LARGE_GLB_PREVIEW_THRESHOLD_BYTES)).toBe(false);
    expect(isLargeGlbPreviewFile(LARGE_GLB_PREVIEW_THRESHOLD_BYTES + 1)).toBe(true);
    expect(isLargeGlbPreviewFile(71 * 1024 * 1024)).toBe(true);
  });

  it("formats 3D style options in plain language with zero internal vendor jargon", () => {
    const labels = formatPlain3dModelOptionLabels([
      { providerId: "voxa3d", modelId: "textured", displayName: "PBR 材质 (textured)" },
      { providerId: "voxa3d", modelId: "mesh", displayName: "白模网格 (mesh)" },
      { providerId: "voxa3d", modelId: "lowpoly_textured", displayName: "低面材质 (lowpoly_textured)" },
      { providerId: "voxa3d", modelId: "lowpoly", displayName: "低面白模 (lowpoly)" },
    ]);
    expect(labels.get("voxa3d::textured")).toBe("带贴图（推荐）");
    expect(labels.get("voxa3d::mesh")).toBe("纯白模");
    expect(labels.get("voxa3d::lowpoly_textured")).toBe("轻量带贴图");
    expect(labels.get("voxa3d::lowpoly")).toBe("轻量白模");
    for (const label of labels.values()) {
      expect(label).not.toMatch(/Voxa|Tripo|Meshy|\(textured\)|\(mesh\)/i);
    }
  });

  it("archives verified collected tasks and keeps recoverable tasks even when their destination exists", () => {
    const now = Date.now();
    const tasks: PersistedMediaTask[] = [
      { operationId: "z1", kind: "model3d", label: "后台 3D 模型", status: "completed", outputPath: "art-source/char_bear_raw.glb", createdAt: now, updatedAt: now },
      { operationId: "z2", kind: "model3d", label: "后台 3D 模型", status: "ready", outputPath: "assets/models/char_bear.glb", createdAt: now, updatedAt: now },
      { operationId: "z3", kind: "model3d", label: "后台 3D 模型", status: "ready", outputPath: "art-source/char_cat_raw.glb", createdAt: now, updatedAt: now },
      { operationId: "active-1", kind: "model3d", label: "可爱柴犬", status: "pending", progressPct: 45, createdAt: now, updatedAt: now },
      { operationId: "ready-new", kind: "model3d", label: "后台 3D 模型", status: "ready", createdAt: now, updatedAt: now },
      { operationId: "legacy-preview", kind: "music", label: "未保存的音乐", status: "completed", createdAt: now, updatedAt: now },
      { operationId: "different-content", kind: "model3d", label: "不同文件", status: "ready", outputPath: "assets/models/char_bear.glb", createdAt: now, updatedAt: now },
    ];
    const collected = new Set(["model3d:z1", "model3d:z2", "sfx:active-1"]);
    const { visibleTasks, obsoleteTasks } = filterVisibleMediaTasks(tasks, collected);

    expect(obsoleteTasks.map((t) => t.operationId)).toEqual(["z1", "z2"]);
    expect(visibleTasks.map((t) => [t.operationId, t.status])).toEqual([
      ["z3", "ready"],
      ["active-1", "pending"],
      ["ready-new", "ready"],
      ["legacy-preview", "ready"],
      ["different-content", "ready"],
    ]);
    expect(formatPlain3dTaskLabel("后台 3D 模型")).toBe("");
    expect(formatPlain3dTaskLabel("可爱柴犬")).toBe("可爱柴犬");
  });

  it("extracts clean LAN host labels and resolves distinct QR SVGs per selected LAN URL", () => {
    const urlA = "http://192.168.31.239:45123/s/abcdef1234567890/?seed=42&scene=main";
    const urlB = "http://10.0.0.18:45123/s/abcdef1234567890/?seed=42&scene=main";
    expect(extractLanHostLabel(urlA)).toBe("192.168.31.239");
    expect(extractLanHostLabel(urlB)).toBe("10.0.0.18");

    const info = {
      url: urlA,
      qrSvg: "<svg id='qr-a'/>",
      qrSvgByUrl: {
        [urlA]: "<svg id='qr-a'/>",
        [urlB]: "<svg id='qr-b'/>",
      },
    };
    const dataUrlA = formatQrSvgDataUrl(resolveLanQrSvgForUrl(info, urlA)!);
    const dataUrlB = formatQrSvgDataUrl(resolveLanQrSvgForUrl(info, urlB)!);
    expect(dataUrlA).toContain("qr-a");
    expect(dataUrlB).toContain("qr-b");
    expect(dataUrlB).not.toBe(dataUrlA);
    expect(resolveLanQrSvgForUrl({ url: urlA, qrSvg: info.qrSvg }, urlA)).toBe(info.qrSvg);
    expect(resolveLanQrSvgForUrl({ url: urlA, qrSvg: info.qrSvg }, urlB)).toBeNull();
  });

  it("resolves 3D workshop Voxa3D promo state and guards external voxa3d.ai URLs", () => {
    expect(resolveStudio3dVoxaPromoState(null)).toBe("unconfigured");
    expect(
      resolveStudio3dVoxaPromoState({
        providers: [{ id: "voxa3d", hasSecret: false, connected: false } as never],
      }),
    ).toBe("unconfigured");
    expect(
      resolveStudio3dVoxaPromoState({
        providers: [{ id: "voxa3d", hasSecret: true, connected: true } as never],
      }),
    ).toBe("configured");

    expect(isSafeVoxa3dExternalUrl(VOXA3D_DESKTOP_PROMO_URL)).toBe(true);
    expect(isSafeVoxa3dExternalUrl("http://voxa3d.ai/")).toBe(false);
    expect(isSafeVoxa3dExternalUrl("https://evil-voxa3d.ai/")).toBe(false);
    expect(isSafeVoxa3dExternalUrl("javascript:alert(1)")).toBe(false);

    const openExternalUrl = vi.fn(async () => ({ ok: true as const }));
    expect(openVoxa3dExternal({ openExternalUrl })).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith({ url: VOXA3D_DESKTOP_PROMO_URL });
    expect(openVoxa3dExternal({ openExternalUrl }, "https://evil.example.com")).toBe(false);
  });

  it("always resolves a textured 3D model and formats compact provider labels cleanly", () => {
    expect(isUntextured3dModelId("mesh")).toBe(true);
    expect(isUntextured3dModelId("lowpoly")).toBe(true);
    expect(isUntextured3dModelId("textured")).toBe(false);
    expect(isUntextured3dModelId("lowpoly_textured")).toBe(false);

    const voxaFromMesh = resolveDefaultTextured3dModel({
      availableModels: {
        image: [],
        video: [],
        speech: [],
        sfx: [],
        music: [],
        model3d: [
          { capability: "model3d", providerId: "voxa3d", providerName: "Voxa3D", modelId: "mesh", displayName: "Mesh", protocol: "voxa-3d-mcp" },
          { capability: "model3d", providerId: "voxa3d", providerName: "Voxa3D", modelId: "textured", displayName: "PBR", protocol: "voxa-3d-mcp" },
        ],
      },
      resolvedDefaults: {
        image: null,
        video: null,
        speech: null,
        sfx: null,
        music: null,
        model3d: { capability: "model3d", providerId: "voxa3d", providerName: "Voxa3D", modelId: "mesh", displayName: "Mesh", protocol: "voxa-3d-mcp" },
      },
    });
    expect(voxaFromMesh?.modelId).toBe("textured");

    const customFromUntextured = resolveDefaultTextured3dModel({
      availableModels: {
        image: [],
        video: [],
        speech: [],
        sfx: [],
        music: [],
        model3d: [
          { capability: "model3d", providerId: "custom-3d", providerName: "Custom 3D (API)", modelId: "white_mesh", displayName: "White", protocol: "custom" },
          { capability: "model3d", providerId: "custom-3d", providerName: "Custom 3D (API)", modelId: "pbr_textured_v1", displayName: "PBR v1", protocol: "custom" },
        ],
      },
      resolvedDefaults: {
        image: null,
        video: null,
        speech: null,
        sfx: null,
        music: null,
        model3d: { capability: "model3d", providerId: "custom-3d", providerName: "Custom 3D (API)", modelId: "white_mesh", displayName: "White", protocol: "custom" },
      },
    });
    expect(customFromUntextured?.modelId).toBe("pbr_textured_v1");

    expect(formatCompact3dProviderLabel("Voxa3D (MCP)")).toBe("Voxa3D");
    expect(formatCompact3dProviderLabel("Custom 3D API")).toBe("Custom 3D");
  });

  it("keeps legacy project .glb models (including Host default prop-crate.glb) browsable without filename-inferred provenance", () => {
    const legacyFiles: WorkspaceFileEntry[] = [
      glb("assets/models/prop-crate.glb", 14_200),
      glb("assets/models/prop_crystal.glb", 18_400),
      glb("assets/models/tree.glb", 21_000),
      glb("assets/models/tree-ancient-oak.glb", 54_000),
      glb("assets/models/custom_mech.glb", 320_000),
    ];

    const { gameModels, rawSourceModels } = partitionStudio3dFiles(legacyFiles, [
      { kind: "model3d", adoptedPath: "assets/models/prop-crate.glb" },
    ]);

    expect(rawSourceModels).toEqual([]);
    expect(gameModels.map((f) => f.path)).toEqual([
      "assets/models/prop-crate.glb",
      "assets/models/custom_mech.glb",
      "assets/models/prop_crystal.glb",
      "assets/models/tree-ancient-oak.glb",
      "assets/models/tree.glb",
    ]);

    const autoSelected = pickDefaultStudio3dSelection({
      gameModels,
      currentSelectedKey: null,
      hasActiveModel: false,
    });
    expect(autoSelected?.path).toBe("assets/models/prop-crate.glb");

    expect(formatStudio3dDisplayName("assets/models/prop-crate.glb")).toBe("补给木箱");
    expect(formatStudio3dDisplayName("assets/models/prop-crate.glb", "补给箱槽位")).toBe("补给箱槽位");
    expect(formatStudio3dDisplayName("assets/models/tree-ancient-oak.glb")).toBe("tree-ancient-oak");
    expect(formatStudio3dDisplayName("assets/models/custom_mech.glb")).toBe("custom mech");
  });

  it("resolves honest provenance labels without guessing, disambiguates duplicate names, and detects referential edit prompts", () => {
    setActiveWorkbenchLocale("zh-CN");
    expect(resolveStudio3dOriginLabel({ isUnsavedLocalPreview: true })).toBe("由 Blender 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/local-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-v1.glb",
      }),
    ).toBe("由 Blender 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/hero.glb",
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/hero.glb", provenance: { source: "generated", provider: "voxa3d" } },
        ],
      }),
    ).toBe("由 Voxa3D 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/custom.glb",
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/custom.glb", provenance: { source: "generated", provider: "CloudMesh API" } },
        ],
      }),
    ).toBe("由 CloudMesh 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/imported.glb",
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/imported.glb", provenance: { source: "user-upload" } },
        ],
      }),
    ).toBe("本地导入");
    // Bare generated without verified provider -> neutral "项目模型" (never guesses Voxa3D/Blender!)
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/shiro_gt.glb",
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/shiro_gt.glb", provenance: { source: "generated" } },
        ],
      }),
    ).toBe("项目模型");
    // Conflicting provenance across manifest slots -> neutral "项目模型"
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/shared.glb",
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/shared.glb", provenance: { source: "generated", provider: "voxa3d" } },
          { kind: "model3d", adoptedPath: "assets/models/shared.glb", provenance: { source: "user-upload" } },
        ],
      }),
    ).toBe("项目模型");
    // No manifest slot -> neutral "项目模型"
    expect(resolveStudio3dOriginLabel({ relPath: "assets/models/shiro_gt.glb" })).toBe("项目模型");

    // Authoritative resolvedSource from host overrides stale/ambiguous manifest guesses (never mislabels Blender as Voxa3D)
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/shiro_gt.glb",
        resolvedSource: { origin: "blender" },
        manifestSlots: [
          { kind: "model3d", adoptedPath: "assets/models/shiro_gt.glb", provenance: { source: "generated", provider: "voxa3d" } },
        ],
      }),
    ).toBe("由 Blender 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/hero.glb",
        resolvedSource: { origin: "voxa3d", providerName: "Voxa3D" },
      }),
    ).toBe("由 Voxa3D 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/partner.glb",
        resolvedSource: { origin: "cloud", providerName: "CloudMesh (API)" },
      }),
    ).toBe("由 CloudMesh 生成");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/upload.glb",
        resolvedSource: { origin: "user-upload" },
      }),
    ).toBe("本地导入");
    expect(
      resolveStudio3dOriginLabel({
        relPath: "assets/models/unknown.glb",
        resolvedSource: { origin: "unknown" },
      }),
    ).toBe("项目模型");

    setActiveWorkbenchLocale("en-US");
    expect(resolveStudio3dOriginLabel({ isUnsavedLocalPreview: true })).toBe("Built with Blender");
    expect(resolveStudio3dOriginLabel({ relPath: "assets/models/shiro_gt.glb", resolvedSource: { origin: "blender" } })).toBe("Built with Blender");
    expect(resolveStudio3dOriginLabel({ relPath: "assets/models/hero.glb", resolvedSource: { origin: "voxa3d" } })).toBe("Generated by Voxa3D");
    expect(resolveStudio3dOriginLabel({ relPath: "assets/models/upload.glb", resolvedSource: { origin: "user-upload" } })).toBe("Imported locally");
    expect(resolveStudio3dOriginLabel({ relPath: "assets/models/shiro_gt.glb" })).toBe("Project Model");
    expect(resolveStudio3dOriginLabel({ cloudProviderLabel: "Voxa3D (MCP)" })).toBe("Generated by Voxa3D");
    setActiveWorkbenchLocale("zh-CN");

    // Shelf duplicate-name disambiguation: only adds parent segment on collisions
    const disambig = buildStudio3dShelfDisambiguators([
      { path: "assets/models/crate.glb", displayName: "木箱" },
      { path: "assets/props/crate.glb", displayName: "木箱" },
      { path: "assets/models/shiro_gt.glb", displayName: "Shiro GT" },
    ]);
    expect(disambig.get("assets/models/shiro_gt.glb")).toBeUndefined();
    expect(disambig.get("assets/models/crate.glb")).toBe("models/crate");
    expect(disambig.get("assets/props/crate.glb")).toBe("props/crate");

    // Referential edit prompt detection (zh-CN + en-US, zero false positives on fresh prompts)
    expect(isReferentialEditPrompt("把这个汽车优化的精致一些，像个3A游戏的载具")).toBe(true);
    expect(isReferentialEditPrompt("把当前模型改成赛博朋克配色")).toBe(true);
    expect(isReferentialEditPrompt("给它加上尾翼和发光车灯")).toBe(true);
    expect(isReferentialEditPrompt("Refine this car with sleeker headlights")).toBe(true);
    expect(isReferentialEditPrompt("Make it taller and add metallic armor")).toBe(true);
    expect(isReferentialEditPrompt("一辆赛博朋克风格的双门跑车，银白色烤漆")).toBe(false);
    expect(isReferentialEditPrompt("A wooden treasure chest with brass hinges")).toBe(false);
  });
});
