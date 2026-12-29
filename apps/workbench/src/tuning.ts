import type { LockedRule, TuningParamSpec } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { rebaseTuningDraft } from "./creator-flow.js";
import { namedControl, choiceButtons, syncChoiceButtons, type NamedControl } from "./studio-ux/tuning-choices.js";
import type { I18nKey, I18nParams, WorkbenchLocale } from "./i18n.js";
import { tr, tt } from "./i18n/runtime-locale.js";
import { formatRollbackTiming, measureFirstInteractiveMs } from "./rollback-feedback.js";
import { mountedSavedRevision, sameRevision, sameWorkspace, type ReviewedInverse, type TurnRestore } from "./version-history/turn-changes.js";
import { describeRestoreConflict } from "./version-history/turn-review.js";
import { formatSpecValue, makeTurnToken } from "./state.js";
import type { PreviewSessionInfo, StudioProjectSnapshot, TurnExecutionResult } from "./types.js";

/**
 * Authoritative bilingual labels for every tuning parameter across all 10 flagship web templates
 * and fallback sliders, ensuring 100% pure English in en-US and 100% pure Chinese in zh-CN.
 */
export const TEMPLATE_TUNING_SPEC_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  // Pixel Dash
  runSpeed: { zh: "屋檐奔跑速度", en: "Rooftop Run Speed" },
  jumpVelocity: { zh: "起跳初速度", en: "Jump Velocity" },
  gravity: { zh: "重力加速度", en: "Gravity" },
  coyoteMs: { zh: "土狼时间窗口", en: "Coyote Time" },
  doubleJump: { zh: "启用空中二段跳", en: "Air Double Jump" },
  // Gatefront Legion
  forwardSpeed: { zh: "行军推进速度", en: "March Speed" },
  strafeSpeed: { zh: "左右变道灵敏度", en: "Strafe Sensitivity" },
  startSquad: { zh: "初始军团人数", en: "Starting Squad" },
  fireRate: { zh: "齐射火力倍率", en: "Volley Fire Rate" },
  bossHp: { zh: "终点要塞血量", en: "Boss Fortress HP" },
  // Reedlight Post
  paddlePower: { zh: "划桨推力", en: "Paddle Power" },
  glow: { zh: "水底焦散", en: "Water Caustics" },
  waves: { zh: "波纹强度", en: "Wave Intensity" },
  // Alpine Drift
  carveSpeed: { zh: "滑行速度", en: "Carve Speed" },
  turnGrip: { zh: "切弯灵敏度", en: "Turn Grip" },
  jetpackThrust: { zh: "喷气推进力", en: "Jetpack Thrust" },
  vfxIntensity: { zh: "角色粒子强度", en: "Particle Intensity" },
  // Unbound Nightline
  laps: { zh: "比赛圈数", en: "Race Laps" },
  aiDifficulty: { zh: "对手车强度", en: "Rival Difficulty" },
  driftAssist: { zh: "弯道漂移辅助", en: "Drift Assist" },
  nitroPower: { zh: "氮气推进倍率", en: "Nitro Boost Power" },
  roadWetness: { zh: "雨夜路面湿润度", en: "Wet Road Reflection" },
  // Aegis of Glory (runespire-vale)
  cameraPitchDeg: { zh: "镜头俯角", en: "Camera Pitch" },
  cameraDistance: { zh: "镜头距离", en: "Camera Distance" },
  paceIndex: { zh: "默认节奏（0极速/1疾战/2标准）", en: "Match Pace (0 Blitz / 1 Rapid / 2 Standard)" },
  difficultyIndex: { zh: "AI 难度（0初阶至3宗师）", en: "AI Difficulty (0 Novice–3 Master)" },
  floatingJoystick: { zh: "浮动摇杆跟随", en: "Floating Thumbstick" },
  targetPriorityIndex: { zh: "锁敌策略（0最近/1最低血/2最低血比）", en: "Target Priority (0 Nearest / 1 Lowest HP / 2 Lowest %)" },
  highShadows: { zh: "高清实时阴影", en: "High-Res Realtime Shadows" },
  smartCast: { zh: "快捷施法", en: "Smart Cast" },
  // Brasswind Skyport
  cruiseSpeed: { zh: "巡航速度", en: "Cruise Speed" },
  turnAgility: { zh: "转向灵敏度", en: "Turn Agility" },
  boostPower: { zh: "蒸汽推进力", en: "Steam Boost Power" },
  inkWeight: { zh: "墨线浓度", en: "Ink Line Weight" },
  sunMood: { zh: "黄昏光影", en: "Dusk Atmosphere" },
  // Atelier Chronometer
  windingTorque: { zh: "发条扭矩", en: "Winding Torque" },
  chimeResonance: { zh: "音律共鸣", en: "Chime Resonance" },
  studioBackdrop: { zh: "影棚明暗", en: "Gallery Mood" },
  mechanismPace: { zh: "运转倍率", en: "Mechanism Pace" },
  ambientOcclusion: { zh: "微距影深", en: "Crevice Depth" },
  // Operation Breakwater
  lookSensitivity: { zh: "视角灵敏度", en: "Look Sensitivity" },
  recoilStrength: { zh: "后坐力强度", en: "Recoil Strength" },
  rainIntensity: { zh: "雨势强度", en: "Rain Intensity" },
  boatTopSpeed: { zh: "小艇最大航速", en: "Top Speed" },
  rudderTurnRate: { zh: "舵向转向灵敏度", en: "Rudder Sensitivity" },
  chaseDistance: { zh: "追尾镜头距离", en: "Chase Camera Distance" },
  waterWaveStrength: { zh: "港湾波纹强度", en: "Wave Strength" },
  cascadeCooldownTicks: { zh: "连锁棘轮冷却帧", en: "Ratchet Cooldown" },
  jamPenaltyEnabled: { zh: "启用卡死互锁检测", en: "Detect Jams" },
  hintGlowEnabled: { zh: "启用对齐提示微光", en: "Alignment Hints" },
  allowUndoRecovery: { zh: "允许一步撤销恢复", en: "Allow Undo" },
  // Shared & fallback sliders
  reducedMotion: { zh: "减弱镜头震动与闪动", en: "Reduced Motion" },
  turnRate: { zh: "舵向灵敏度", en: "Turn Rate" },
  boostMultiplier: { zh: "冲刺倍率", en: "Boost Multiplier" },
};

const TEMPLATE_TUNING_LABEL_ZH_TO_EN: Readonly<Record<string, string>> = {
  "屋檐奔跑速度": "Rooftop Run Speed",
  "起跳初速度": "Jump Velocity",
  "重力加速度": "Gravity",
  "土狼时间窗口": "Coyote Time",
  "启用空中二段跳": "Air Double Jump",
  "行军推进速度": "March Speed",
  "左右变道灵敏度": "Strafe Sensitivity",
  "初始军团人数": "Starting Squad",
  "齐射火力倍率": "Volley Fire Rate",
  "终点要塞血量": "Boss Fortress HP",
  "划桨推力": "Paddle Power",
  "水底焦散": "Water Caustics",
  "波纹强度": "Wave Intensity",
  "滑行速度": "Carve Speed",
  "切弯灵敏度": "Turn Grip",
  "喷气推进力": "Jetpack Thrust",
  "角色粒子强度": "Particle Intensity",
  "比赛圈数": "Race Laps",
  "对手车强度": "Rival Difficulty",
  "弯道漂移辅助": "Drift Assist",
  "氮气推进倍率": "Nitro Boost Power",
  "雨夜路面湿润度": "Wet Road Reflection",
  "镜头俯角": "Camera Pitch",
  "镜头距离": "Camera Distance",
  "默认节奏（0极速/1疾战/2标准）": "Match Pace (0 Blitz / 1 Rapid / 2 Standard)",
  "AI 难度（0初阶至3宗师）": "AI Difficulty (0 Novice–3 Master)",
  "浮动摇杆跟随": "Floating Thumbstick",
  "锁敌策略（0最近/1最低血/2最低血比）": "Target Priority (0 Nearest / 1 Lowest HP / 2 Lowest %)",
  "高清实时阴影": "High-Res Realtime Shadows",
  "快捷施法": "Smart Cast",
  "巡航速度": "Cruise Speed",
  "转向灵敏度": "Turn Agility",
  "蒸汽推进力": "Steam Boost Power",
  "墨线浓度": "Ink Line Weight",
  "黄昏光影": "Dusk Atmosphere",
  "发条扭矩": "Winding Torque",
  "音律共鸣": "Chime Resonance",
  "影棚明暗": "Gallery Mood",
  "运转倍率": "Mechanism Pace",
  "微距影深": "Crevice Depth",
  "视角灵敏度": "Look Sensitivity",
  "后坐力强度": "Recoil Strength",
  "雨势强度": "Rain Intensity",
  "减弱镜头震动与闪动": "Reduced Motion",
  "减弱镜头晃动": "Reduced Motion",
  "减少镜头抖动": "Reduced Motion",
  "舵向灵敏度": "Turn Rate",
  "冲刺倍率": "Boost Multiplier",
};

export function localizeTuningSpecLabel(
  spec: Pick<TuningParamSpec, "key" | "label"> & { readonly labelEn?: string | undefined },
  locale: WorkbenchLocale = "zh-CN",
): string {
  const isEn = locale === "en-US";
  if (isEn) {
    if (spec.labelEn && spec.labelEn.trim()) return spec.labelEn.trim();
    const mappedByKey = TEMPLATE_TUNING_SPEC_LABELS[spec.key];
    if (mappedByKey) return mappedByKey.en;
    const mappedByZh = TEMPLATE_TUNING_LABEL_ZH_TO_EN[spec.label.trim()];
    if (mappedByZh) return mappedByZh;
    return spec.label;
  }
  const hasCjk = /[\u4e00-\u9fff]/.test(spec.label);
  if (!hasCjk) {
    const mappedByKey = TEMPLATE_TUNING_SPEC_LABELS[spec.key];
    if (mappedByKey) return mappedByKey.zh;
  }
  return spec.label;
}

export function localizeTuningCategoryLabel(
  category: TuningParamSpec["category"],
  locale: WorkbenchLocale = "zh-CN",
): string {
  const isEn = locale === "en-US";
  switch (category) {
    case "feel":
      return isEn ? "Feel" : "手感";
    case "difficulty":
      return isEn ? "Difficulty" : "难度";
    case "presentation":
      return isEn ? "Presentation" : "画面";
    case "accessibility":
      return isEn ? "Accessibility" : "无障碍";
  }
}

export interface SaveTuningReceipt {
  readonly status:
    | "committed"
    | "failed"
    | "cancelled"
    | "sync_pending"
    | "conflict"
    | "superseded"
    | "blocked"
    | "noop";
  readonly projectSessionId: string | null;
  readonly revision: number | null;
  readonly casVersion: number | null;
  readonly artifactDigestHex: string | null;
  readonly artifactDigestLabel: string | null;
  readonly mountedPreview: PreviewSessionInfo | null;
  readonly reason?: string;
}

type TuningPanelContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "revisions" | "shell" | "stage"
  | "state" | "stream" | "turns" | "uiMode"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "settings">>;

const TUNING_FLOATING_STORAGE_KEY = "pressmake.tuningFloatingMode";

export function createTuningPanel(context: TuningPanelContext) {
  const { dom, desktop, stage, shell, state } = context;

  const currentLocale = (): WorkbenchLocale => context.settings?.getLocale?.() ?? "zh-CN";
  const t = (key: I18nKey, params?: I18nParams): string => {
    if (context.settings?.t) return context.settings.t(key, params);
    const isEn = currentLocale() === "en-US";
    const fallbacks: Partial<Record<I18nKey, { zh: string; en: string }>> = {
      "tuning.reset": { zh: "还原", en: "Reset" },
      "tuning.saveParams": { zh: "保存参数", en: "Save Tuning" },
      "tuning.saveAsVersion": { zh: `保存为 v${params?.version ?? ""}`, en: `Save as v${params?.version ?? ""}` },
      "tuning.floatToggle": { zh: "边玩边调", en: "Play & Tune" },
      "tuning.fullPageToggle": { zh: "全页显示", en: "Full View" },
      "tuning.abFullPage": { zh: "A/B 对比全页", en: "A/B Full View" },
      "tuning.floatToggleTitle": { zh: "开启边玩边调视图，在实时试玩画面右侧直接拖动手感滑条", en: "Open Play & Tune drawer beside the live game canvas" },
      "tuning.fullPageToggleTitle": { zh: "当前为边玩边调视图，点击切换为全屏参数视图", en: "Play & Tune active — click to switch to full-page tuning view" },
      "tuning.abFullPageTitle": { zh: "A/B 版本对比期间参数为只读，已自动切换为全页参数视图", en: "Parameters are read-only during A/B comparison" },
      "tuning.closeFloatAria": { zh: "关闭实时调手感", en: "Close live tuning drawer" },
      "tuning.footHintAb": { zh: "版本对比中：已锁定参数与视口，退出对比后恢复编辑", en: "A/B compare active: parameters and viewport are locked until you exit compare" },
      "tuning.footHintAbSub": { zh: "版本对比中：已锁定参数，退出对比后恢复编辑", en: "A/B compare active: parameters are locked until you exit compare" },
      "tuning.footHintAiPending": { zh: `试玩 v${params?.version ?? ""} 后可继续调参`, en: `Play v${params?.version ?? ""} before tuning further` },
      "tuning.footHintSyncPending": { zh: "工作区同步尚未完成，重新打开项目即可自动恢复", en: "Workspace sync is pending — reopen the project to recover automatically" },
      "tuning.footHintLive": { zh: "改动会立即显示，满意后再保存", en: "Try changes live. Save when ready." },
      "tuning.footHintOffline": { zh: "当前版本暂不支持热调，修改后点保存生成新版本", en: "Live hot-tuning is unavailable on this build — save to build a new version" },
      "tuning.quickEmpty": { zh: "当前没有可调参数", en: "No tuning controls available yet." },
      "tuning.panelEmptyNoProject": { zh: "打开带有可调参数的项目后即可调整。", en: "Open a project with tuning controls to get started." },
      "tuning.guardrailsEmpty": { zh: "当前没有钉选护栏，AI 可自由改写玩法与画面。", en: "No pinned guardrails yet — AI can freely iterate on mechanics and visuals." },
      "tuning.guardrailUnpin": { zh: "解除", en: "Unpin" },
      "tuning.toastFloatingOn": { zh: "已开启「边玩边调」悬浮抽屉", en: "Switched to Play & Tune drawer" },
      "tuning.toastFullPage": { zh: "已切换为全屏手感参数视图", en: "Switched to full-page tuning view" },
      "tuning.toastRestored": { zh: "已还原至最近保存的已验证参数", en: "Restored to last saved verified parameters" },
    };
    const entry = fallbacks[key];
    return entry ? (isEn ? entry.en : entry.zh) : key;
  };

  let userOpenedAdvDetails = false;
  let syncingAdvDetails = false;
  let preparingSave = false;
  let sliderDragSeq = 0;
  const activeSliderCoalesceKeys = new Map<string, string>();

  function getSliderCoalesceKey(key: string): string {
    let token = activeSliderCoalesceKeys.get(key);
    if (!token) {
      token = `slider:${key}:${++sliderDragSeq}`;
      activeSliderCoalesceKeys.set(key, token);
    }
    return token;
  }

  function clearSliderCoalesceKey(key: string): void {
    activeSliderCoalesceKeys.delete(key);
  }

  let userFloatingPreference: boolean | null = (() => {
    try {
      const raw = window.localStorage.getItem(TUNING_FLOATING_STORAGE_KEY);
      if (raw === "true") return true;
      if (raw === "false") return false;
    } catch {
      // Ignore storage access restrictions.
    }
    return null;
  })();

  function isFloatingTuningEnabled(): boolean {
    if (userFloatingPreference !== null) return userFloatingPreference;
    return context.uiMode ? context.uiMode.isCreatorMode() : document.documentElement.dataset.uiMode !== "developer";
  }

  function syncTuningBridgeHints(): void {
    const inAb = Boolean(stage.getAbState()?.active);
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const bridgeMode = stage.getBridgeMode();
    const empty = !snap?.config?.specs.length && tuningState.dirtyKeys.size === 0 &&
      !syncPending && !inAb && !turnState.isBootstrapping && snap?.bootstrapState !== "bootstrapping_v1" &&
      !stageState.aiPreviewPending && !stage.isCandidatePreview?.() && !preparingSave;
    dom.tuningFootHint.parentElement?.classList.toggle("hidden", empty);
    const subEl = document.querySelector<HTMLElement>("#view-tuning .tuning-full-only-sub");
    if (stage.isCandidatePreview?.()) {
      const hint = tr("正在试玩草稿。这里的参数只用于已保存的版本。", "You’re trying a draft. These controls apply to saved versions.");
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else if (inAb) {
      dom.tuningFootHint.textContent = t("tuning.footHintAb");
      if (subEl) subEl.textContent = t("tuning.footHintAbSub");
    } else if (stageState.aiPreviewPending) {
      const hint = t("tuning.footHintAiPending", { version: snap?.pointers.previewRev ?? "" });
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else if (syncPending) {
      const hint = t("tuning.footHintSyncPending");
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else if (!snap?.config?.specs.length) {
      dom.tuningFootHint.textContent = "";
      if (subEl) subEl.textContent = "";
    } else if (bridgeMode === "connected") {
      const hint = t("tuning.footHintLive");
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    } else {
      const hint = t("tuning.footHintOffline");
      dom.tuningFootHint.textContent = hint;
      if (subEl) subEl.textContent = hint;
    }
  }

  function clearFloatingTuningInlineStyles(viewTuning: HTMLElement | null): void {
    if (!viewTuning) return;
    viewTuning.style.top = "";
    viewTuning.style.right = "";
    viewTuning.style.maxHeight = "";
  }

  function alignFloatingTuningToFrame(): void {
    const viewTuning = document.getElementById("view-tuning");
    if (
      !viewTuning ||
      !viewTuning.classList.contains("tuning-floating-drawer") ||
      viewTuning.classList.contains("is-tuning-docked")
    ) {
      clearFloatingTuningInlineStyles(viewTuning);
      return;
    }
    const paneRect = dom.stagePane.getBoundingClientRect();
    const frameRect = dom.stageFrameBox.getBoundingClientRect();
    if (frameRect.width >= 160 && frameRect.height >= 160 && paneRect.width >= 160) {
      const topInset = Math.max(12, Math.round(frameRect.top - paneRect.top + 12));
      const rightInset = Math.max(12, Math.round(paneRect.right - frameRect.right + 12));
      const maxH = Math.max(220, Math.round(frameRect.height - 24));
      viewTuning.style.top = `${topInset}px`;
      viewTuning.style.right = `${rightInset}px`;
      viewTuning.style.maxHeight = `${maxH}px`;
    }
  }

  function syncFloatingTuningLayout(): void {
    renderTuningReference();
    const viewTuning = document.getElementById("view-tuning");
    const viewGame = document.getElementById("view-game");
    const btnToggle = document.getElementById("btn-tuning-float-toggle") as HTMLButtonElement | null;
    const btnClose = document.getElementById("btn-tuning-float-close") as HTMLButtonElement | null;
    const activeTab = dom.stagePane.dataset.activeTab;
    const isTuningTab = activeTab === "tuning";
    const hasProject = Boolean(projectState.snapshot);
    const inAbCompare = Boolean(stage.getAbState()?.active);
    const floatingEnabled = isFloatingTuningEnabled();
    const activeFloating = isTuningTab && hasProject && floatingEnabled && !inAbCompare;
    const isWideDesktop = typeof window !== "undefined" ? window.innerWidth >= 1080 : true;
    const isMobilePreset = dom.stageFrameBox.dataset.stagePreset === "mobile-9x16";
    const isDocked = activeFloating && isWideDesktop && !isMobilePreset;
    const isOverlay = activeFloating && !isDocked;

    viewTuning?.classList.toggle("tuning-floating-drawer", activeFloating);
    viewTuning?.classList.toggle("is-tuning-docked", isDocked);
    viewTuning?.classList.toggle("is-tuning-overlay", isOverlay);
    dom.stagePane.classList.toggle("is-tuning-floating", activeFloating);
    dom.stagePane.classList.toggle("is-tuning-docked", isDocked);
    dom.stagePane.classList.toggle("is-tuning-overlay", isOverlay);

    if (activeFloating) {
      viewGame?.classList.add("active");
      context.preview.resumeDeferredMount();
      if (isDocked) {
        clearFloatingTuningInlineStyles(viewTuning);
      } else {
        alignFloatingTuningToFrame();
        window.requestAnimationFrame(() => alignFloatingTuningToFrame());
      }
    } else if (isTuningTab) {
      viewGame?.classList.remove("active");
      clearFloatingTuningInlineStyles(viewTuning);
    } else {
      clearFloatingTuningInlineStyles(viewTuning);
    }

    if (btnToggle) {
      btnToggle.disabled = inAbCompare;
      btnToggle.classList.toggle("active", floatingEnabled && !inAbCompare);
      btnToggle.textContent = inAbCompare
        ? t("tuning.abFullPage")
        : floatingEnabled
          ? t("tuning.fullPageToggle")
          : t("tuning.floatToggle");
      btnToggle.title = inAbCompare
        ? t("tuning.abFullPageTitle")
        : floatingEnabled
          ? t("tuning.fullPageToggleTitle")
          : t("tuning.floatToggleTitle");
    }
    if (btnClose) {
      btnClose.classList.toggle("hidden", !activeFloating);
      btnClose.textContent = "×";
      btnClose.setAttribute("aria-label", t("tuning.closeFloatAria"));
    }
    const advDetails = document.getElementById("tuning-adv-details") as HTMLDetailsElement | null;
    if (advDetails && activeFloating && !userOpenedAdvDetails && advDetails.dataset.userOpened !== "true" && advDetails.open) {
      syncingAdvDetails = true;
      advDetails.open = false;
      syncingAdvDetails = false;
    }
    const tuningTabBtn = dom.stageTabs.querySelector<HTMLButtonElement>('[data-tab="tuning"]');
    tuningTabBtn?.classList.toggle("has-draft", !inAbCompare && tuningState.dirtyKeys.size > 0);
    dom.btnFullReset.textContent = t("tuning.reset");
    syncTuningBridgeHints();
    const curSaveText = dom.btnFullSave.textContent?.trim() ?? "";
    if (!curSaveText || curSaveText === "保存参数" || curSaveText === "保存版本" || curSaveText === "Save Tuning" || curSaveText === "Save Version") {
      const nextRevNum = Math.max(0, ...(projectState.snapshot?.revisions.map((r) => r.revision) ?? [])) + 1;
      dom.btnFullSave.textContent = !inAbCompare && tuningState.dirtyKeys.size > 0
        ? t("tuning.saveAsVersion", { version: nextRevNum })
        : t("tuning.saveParams");
    }
  }

  const {
    project: projectState,
    tuning: tuningState,
    turn: turnState,
    stage: stageState,
    shell: shellState,
    settings: settingsState,
  } = state;

  function syncDraftFromSnapshot(draft: Record<string, number | boolean> = {}): Record<string, number | boolean> {
    const cfg = projectState.snapshot?.config;
    tuningState.draftValues = cfg ? { ...cfg.values } : {};
    tuningState.dirtyKeys.clear();
    const { compatible, unapplied } = rebaseTuningDraft(draft, cfg?.specs ?? []);
    for (const [key, value] of Object.entries(compatible)) setDraftParam(key, value);
    return unapplied;
  }

  function setDraftParam(key: string, value: number | boolean): void {
    tuningState.draftValues[key] = value;
    if (projectState.snapshot?.config?.values[key] === value) tuningState.dirtyKeys.delete(key);
    else tuningState.dirtyKeys.add(key);
  }

  function getEffectiveValue(key: string, fallback: number | boolean): number | boolean {
    const ab = stage.getAbState();
    if (ab?.active && ab.displayedConfigValues && key in ab.displayedConfigValues) {
      return ab.displayedConfigValues[key]!;
    }
    const sessionSnap = context.creatorSession?.getSnapshot();
    if (sessionSnap && key in sessionSnap.documentView.values) {
      return sessionSnap.documentView.values[key]!;
    }
    if (key in tuningState.draftValues) return tuningState.draftValues[key]!;
    if (projectState.snapshot?.config && key in projectState.snapshot.config.values) {
      return projectState.snapshot.config.values[key]!;
    }
    return fallback;
  }

  function getDirtyPatch(): Record<string, number | boolean> {
    if (context.creatorSession?.getSnapshot()) {
      const sessionDirty = context.creatorSession.getDirtyParamPatch();
      if (Object.keys(sessionDirty).length > 0) return sessionDirty;
    }
    const patch: Record<string, number | boolean> = {};
    for (const key of tuningState.dirtyKeys) {
      if (key in tuningState.draftValues) {
        patch[key] = tuningState.draftValues[key]!;
      }
    }
    return patch;
  }

  interface QuickSliderDescriptor {
    key: string;
    label: string;
    choices?: NamedControl | undefined;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
  }

  const FALLBACK_QUICK_SPECS: readonly QuickSliderDescriptor[] = [
    { key: "turnRate", label: "舵向灵敏度", min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1, unit: "rad/s" },
    { key: "boostMultiplier", label: "冲刺倍率", min: 1.25, max: 2.2, step: 0.05, defaultValue: 1.65, unit: "x" },
  ];

  function getQuickSliderSpecs(): QuickSliderDescriptor[] {
    const locale = currentLocale();
    if (!projectState.snapshot) {
      return FALLBACK_QUICK_SPECS.map((s) => ({
        ...s,
        label: localizeTuningSpecLabel(s, locale),
      }));
    }
    const specs = projectState.snapshot.config?.specs ?? [];
    const numeric = specs
      .filter((s): s is Extract<typeof s, { type: "number" }> => s.type === "number")
      .slice(0, 3)
      .map((s) => ({
        key: s.key,
        label: localizeTuningSpecLabel(s, locale),
        min: s.min,
        choices: namedControl(s, localizeTuningSpecLabel(s, locale), locale === "en-US"),
        max: s.max,
        step: s.step,
        defaultValue: s.defaultValue,
        ...(s.unit ? { unit: s.unit } : {}),
      }));
    if (numeric.length > 0) return numeric;
    return projectState.snapshot.config
      ? []
      : FALLBACK_QUICK_SPECS.map((s) => ({
          ...s,
          label: localizeTuningSpecLabel(s, locale),
        }));
  }

  function renderQuickSliders(disabled: boolean): void {
    const locale = currentLocale();
    const descriptors = getQuickSliderSpecs();
    for (const group of dom.fullTuneList.querySelectorAll<HTMLElement>("[data-choice-key]")) {
      const key = group.dataset.choiceKey!;
      const spec = projectState.snapshot?.config?.specs.find(s => s.key === key);
      if (spec) syncChoiceButtons(group, Number(getEffectiveValue(key, spec.defaultValue)), disabled);
    }
    if (descriptors.length === 0) {
      const emptySig = `__empty__:${locale}`;
      if (dom.quickSliders.dataset.sig !== emptySig) {
        dom.quickSliders.dataset.sig = emptySig;
        dom.quickSliders.innerHTML = "";
        const empty = document.createElement("span");
        empty.className = "quick-sliders-empty";
        empty.textContent = t("tuning.quickEmpty");
        dom.quickSliders.appendChild(empty);
      }
      return;
    }
    const signature = JSON.stringify([locale, ...descriptors]);
    if (dom.quickSliders.dataset.sig !== signature) {
      dom.quickSliders.dataset.sig = signature;
      dom.quickSliders.innerHTML = "";
      for (const d of descriptors) {
        const item = document.createElement("div");
        item.className = "quick-slider-item";
        const label = document.createElement("label");
        label.htmlFor = `quick-${d.key}`;
        label.textContent = d.label;
        if (d.choices) {
          const control = d.choices;
          item.classList.add("quick-choice-item");
          label.textContent = control.title;
          const select = document.createElement("select");
          select.id = label.htmlFor;
          for (const option of control.options) select.add(new Option(option.label, String(option.value)));
          const choose = (value: number, pointer: boolean) => chooseNamedValue(d.key, value, pointer);
          let pointer = false;
          select.addEventListener("pointerdown", () => { pointer = true; });
          select.addEventListener("keydown", () => { pointer = false; });
          select.addEventListener("change", () => choose(Number(select.value), pointer));
          item.append(label, select);
          if (control.options.length <= 4 && control.options.every(c => c.label.length <= 8)) {
            item.classList.add("has-buttons");
            item.append(choiceButtons(d.key, control, choose));
          }
          dom.quickSliders.appendChild(item);
          continue;
        }
        const input = document.createElement("input");
        input.id = `quick-${d.key}`;
        input.type = "range";
        input.min = String(d.min);
        input.max = String(d.max);
        input.step = String(d.step);
        input.dataset.quickKey = d.key;
        const valSpan = document.createElement("span");
        valSpan.className = "val";
        valSpan.id = `quick-${d.key}-val`;
        input.addEventListener("input", () => {
          const nextVal = Number(input.value);
          valSpan.textContent = formatSpecValue(nextVal, d.unit, currentLocale());
          void handleLiveParamChange(d.key, nextVal, getSliderCoalesceKey(d.key));
        });
        input.addEventListener("change", () => clearSliderCoalesceKey(d.key));
        input.addEventListener("pointerup", () => clearSliderCoalesceKey(d.key));
        item.append(label, input, valSpan);
        dom.quickSliders.appendChild(item);
      }
    }

    for (const d of descriptors) {
      const input = document.getElementById(`quick-${d.key}`) as HTMLInputElement | HTMLSelectElement | null;
      const valSpan = document.getElementById(`quick-${d.key}-val`);
      const curVal = Number(getEffectiveValue(d.key, d.defaultValue));
      if (input && d.choices) {
        const group = input.parentElement?.querySelector<HTMLElement>(".tune-choices");
        if (group) syncChoiceButtons(group, curVal, disabled);
      }
      if (input) {
        input.disabled = disabled;
        input.value = String(curVal);
      }
      if (valSpan) {
        valSpan.textContent = formatSpecValue(curVal, d.unit, locale);
      }
    }
  }

  function renderGuardrailsSection(): void {
    dom.guardrailsList.innerHTML = "";
    const snap = projectState.snapshot;
    const rules = snap?.constraints?.lockedRules ?? [];
    const canSaveInstructions = Boolean(
      snap?.constraints && !snap.needsRepair && !snap.busyByOtherProcess && !projectState.projectSwitching &&
        !shell.isAnyWriteRunning() &&
        !stage.getAbState()?.active &&
        !shell.isSyncPendingSnapshot(snap),
    );
    const canMutate = canSaveInstructions && snap?.pointers.previewRev !== null;
    document.getElementById("tuning-adv-details")?.classList.toggle("hidden",
      !snap?.constraints && !snap?.config?.specs.length && !dom.inpProjectCustomInstructions.value.trim(),
    );
    dom.btnAddGuardrail.disabled = !canMutate;
    dom.guardrailNewInput.disabled = !canMutate;
    dom.inpProjectCustomInstructions.disabled = !canSaveInstructions;
    dom.btnSaveProjectInstructions.disabled = !canSaveInstructions;
    if (document.activeElement !== dom.inpProjectCustomInstructions) {
      dom.inpProjectCustomInstructions.value = projectState.snapshot?.constraints?.customInstructions ?? "";
    }
    dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;

    if (rules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.textContent = t("tuning.guardrailsEmpty");
      dom.guardrailsList.appendChild(empty);
      return;
    }

    for (const rule of rules) {
      const row = document.createElement("div");
      row.className = "guardrail-item";
      const text = document.createElement("span");
      text.textContent = `${rule.statement}`;
      const unpinBtn = document.createElement("button");
      unpinBtn.className = "text-link";
      unpinBtn.textContent = t("tuning.guardrailUnpin");
      unpinBtn.disabled = !canMutate;
      unpinBtn.addEventListener("click", () => {
        const remaining = rules.filter((r) => r.id !== rule.id);
        void handleUpdateLockedRules(remaining);
      });
      row.append(text, unpinBtn);
      dom.guardrailsList.appendChild(row);
    }
  }

  function renderTuningReference(): void {
    const figure = document.getElementById("tuning-reference");
    const tools = document.getElementById("tuning-model-tools");
    const image = figure?.querySelector("img");
    const button = tools?.querySelector("button");
    if (!figure || !tools || !image || !button) return;
    const target = stageState.creatorTarget;
    const id = target?.tab === "tuning" ? target.attachmentId : undefined;
    const source = id && context.turns.getTuningReference(id);
    figure.classList.toggle("hidden", !source);
    tools.classList.toggle("hidden", !source);
    if (!source || !id) {
      image.removeAttribute("src");
      button.onclick = null;
      return;
    }
    if (image.getAttribute("src") !== source.image) image.src = source.image;
    figure.querySelector("figcaption")!.textContent = tr("选中时的画面", "At selection");
    tools.querySelector("span")!.textContent = tr("用选中时的画面制作新模型。打开工坊后再选择生成方式。", "Make a new model from this snapshot. Choose a generator in the workshop.");
    button.textContent = tr("带参考图去 3D 工坊", "Open 3D workshop with image");
    button.onclick = () => {
      const current = context.turns.getTuningReference(id);
      if (current && stageState.creatorTarget === target) context.assets.openModelReference(current.label, current.image);
      else renderTuningReference();
    };
  }

  function renderTuningPanel(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement && focused.type === "range" &&
        dom.fullTuneList.contains(focused)) return;
    const locale = currentLocale();
    syncFloatingTuningLayout();
    dom.fullTuneList.innerHTML = "";
    const specs = projectState.snapshot?.config?.specs ?? [];
    if (specs.length === 0) {
      if (projectState.snapshot) {
        const hint = document.createElement("button");
        hint.type = "button";
        hint.className = "tuning-empty-hint";
        hint.textContent = tt("tuning.askForControl", undefined, locale);
        hint.addEventListener("click", () => {
          if (shellState.activeTab !== "game") shell.setActiveTab("game");
          dom.composerInput.focus();
        });
        dom.fullTuneList.appendChild(hint);
      } else {
        const p = document.createElement("p");
        p.className = "agent-muted";
        p.textContent = t("tuning.panelEmptyNoProject");
        dom.fullTuneList.appendChild(p);
      }
      renderGuardrailsSection();
      return;
    }

    const inAb = Boolean(stage.getAbState()?.active);
    const syncPending = shell.isSyncPendingSnapshot(projectState.snapshot);
    const disabled = stage.isCandidatePreview?.() || inAb || turnState.isMutatingTurn || stageState.aiPreviewPending || syncPending || Boolean(projectState.snapshot?.needsRepair);

    for (const spec of specs) {
      const item = document.createElement("div");
      item.className = "tune-item";
      item.dataset.tuningRow = spec.key;
      item.classList.toggle("creator-target-focus", stageState.creatorTarget?.tab === "tuning" && stageState.creatorTarget.keys.includes(spec.key));
      const row = document.createElement("div");
      row.className = "tune-row";

      const label = document.createElement("span");
      label.textContent = localizeTuningSpecLabel(spec, locale);
      const valSpan = document.createElement("span");
      const curVal = getEffectiveValue(spec.key, spec.defaultValue);
      valSpan.textContent = formatSpecValue(curVal, spec.type === "number" ? spec.unit : undefined, locale);

      row.append(label, valSpan);
      item.appendChild(row);

      const choices = spec.type === "number" ? namedControl(spec, label.textContent, locale === "en-US") : undefined;
      if (choices) {
        label.textContent = choices.title;
        valSpan.remove();
        const group = choiceButtons(spec.key, choices, (value, pointer) => chooseNamedValue(spec.key, value, pointer));
        syncChoiceButtons(group, Number(curVal), disabled);
        item.append(group);
      } else if (spec.type === "boolean") {
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = Boolean(curVal);
        check.disabled = disabled;
        check.addEventListener("change", () => {
          valSpan.textContent = formatSpecValue(check.checked, undefined, currentLocale());
          void handleLiveParamChange(spec.key, check.checked);
        });
        item.appendChild(check);
      } else {
        const slider = document.createElement("input");
        slider.className = "tune-slider";
        slider.type = "range";
        const minVal = spec.min ?? 0;
        const maxVal = spec.max ?? 100;
        slider.min = String(minVal);
        slider.max = String(maxVal);
        slider.step = String(spec.step ?? 0.1);
        slider.value = String(curVal);
        const setSliderFill = (v: number) => {
          const span = maxVal - minVal;
          const pct = span > 0 ? Math.max(0, Math.min(100, ((v - minVal) / span) * 100)) : 0;
          slider.style.setProperty("--slider-pct", `${pct.toFixed(1)}%`);
        };
        setSliderFill(Number(curVal));
        slider.disabled = disabled;
        slider.dataset.tuneKey = spec.key;
        slider.addEventListener("input", () => {
          const nextNum = Number(slider.value);
          setSliderFill(nextNum);
          valSpan.textContent = formatSpecValue(nextNum, spec.unit, currentLocale());
          void handleLiveParamChange(spec.key, nextNum, getSliderCoalesceKey(spec.key));
        });
        slider.addEventListener("change", () => clearSliderCoalesceKey(spec.key));
        slider.addEventListener("pointerup", () => clearSliderCoalesceKey(spec.key));
        item.appendChild(slider);
      }

      dom.fullTuneList.appendChild(item);
    }
    renderGuardrailsSection();
  }

  function chooseNamedValue(key: string, value: number, pointer: boolean): void {
    if (pointer && stage.getLastProjection()?.phase === "playing" && dom.stageFrame.getClientRects().length) {
      dom.stageFrame.focus({ preventScroll: true });
    }
    void handleLiveParamChange(key, value);
  }

  async function handleLiveParamChange(
    key: string,
    value: number | boolean,
    coalesceKey?: string,
  ): Promise<void> {
    // P0-3: Strictly forbid mutating parameters during read-only A/B comparison or sync pending!
    if (stage.getAbState()?.active || turnState.isMutatingTurn || stageState.aiPreviewPending || shell.isSyncPendingSnapshot(projectState.snapshot)) {
      shell.updateStatusChrome();
      renderTuningPanel();
      return;
    }

    const panelSlider = dom.fullTuneList.querySelector<HTMLInputElement>(
      `input[data-tune-key="${CSS.escape(key)}"]`,
    );
    if (panelSlider && panelSlider.value !== String(value)) {
      panelSlider.value = String(value);
      const valNode = panelSlider.parentElement?.querySelector(".tune-row span:last-child");
      const spec = projectState.snapshot?.config?.specs.find((s) => s.key === key);
      if (valNode) {
        valNode.textContent = formatSpecValue(
          value,
          spec && spec.type === "number" ? spec.unit : undefined,
          currentLocale(),
        );
      }
    }

    const snap = projectState.snapshot;
    if (snap && context.creatorSession?.isSupported()) {
      const outcome = await context.creatorSession.dispatchEdit({
        target: { kind: "param", key },
        patch: { [key]: value },
        source: "slider",
        ...(coalesceKey ? { coalesceKey } : {}),
        label: key,
      });
      if (outcome.ok && outcome.result?.normalizedPatch && key in outcome.result.normalizedPatch) {
        const appliedVal = outcome.result.normalizedPatch[key];
        if (typeof appliedVal === "number" || typeof appliedVal === "boolean") {
          setDraftParam(key, appliedVal);
        }
      }
      shell.updateStatusChrome();
      return;
    }

    setDraftParam(key, value);
    shell.updateStatusChrome();

    // Legacy fallback when CreatorSession IPC is not mounted (e.g., partial unit test bridge)
    const preview = stage.getCurrentPreview();
    if (snap && !preview?.candidateId && stage.getBridgeMode() === "connected") {
      const res = await stage.bridge.tune({ [key]: value });
      if (res?.tuning && res.appliedKeys.includes(key) && tuningState.draftValues[key] === value &&
          shell.isCurrentWorkspaceRevision(snap) && stage.getCurrentPreview() === preview) {
        setDraftParam(key, res.tuning[key]!);
        shell.updateStatusChrome();
      }
    }
  }

  async function handleResetDraft(): Promise<void> {
    if (context.creatorSession?.isSupported() && projectState.snapshot?.config) {
      await context.creatorSession.dispatchEdit({ target: { kind: "param" },
        patch: projectState.snapshot.config.values, source: "slider", label: tr("恢复已保存参数", "Restore saved parameters") });
      return;
    }
    if (stage.getAbState()?.active || turnState.isMutatingTurn || stageState.aiPreviewPending) return;
    syncDraftFromSnapshot();
    renderTuningPanel();
    shell.updateStatusChrome();
    if (!stage.getCurrentPreview()?.candidateId && stage.getBridgeMode() === "connected" && projectState.snapshot?.config) {
      await stage.bridge.tune(projectState.snapshot.config.values);
    }
    shell.showToast(t("tuning.toastRestored"));
  }

  async function handleSaveTuning(): Promise<SaveTuningReceipt> {
    const emptyReceipt = (
      status: SaveTuningReceipt["status"],
      reason?: string,
      extra?: Partial<SaveTuningReceipt>,
    ): SaveTuningReceipt => ({
      status,
      projectSessionId: projectState.snapshot?.projectSessionId ?? null,
      revision: null,
      casVersion: projectState.snapshot?.pointers.casVersion ?? null,
      artifactDigestHex: null,
      artifactDigestLabel: null,
      mountedPreview: null,
      ...(reason ? { reason } : {}),
      ...extra,
    });
    if (preparingSave) return emptyReceipt("blocked", tr("正在整理未保存修改，请稍候", "Preparing unsaved changes, please wait"));
    const snap = projectState.snapshot;
    if (!snap) return emptyReceipt("blocked", tr("当前未打开项目", "No project is currently open"));
    if (snap.pointers.previewRev === null && snap.project.skeletonId === "blank") {
      return emptyReceipt("blocked", tr("当前没有可保存的游戏预览", "No playable preview available to save"));
    }
    if (snap.needsRepair) return emptyReceipt("blocked", tr("当前项目工作区需要修复", "Project workspace needs repair"));
    if (snap.busyByOtherProcess) return emptyReceipt("blocked", tr("项目正被其他进程占用", "Project is busy in another process"));
    if (projectState.projectSwitching) return emptyReceipt("blocked", tr("正在切换项目", "Switching project"));
    if (snap.activeTurn || shell.isAnyWriteRunning()) return emptyReceipt("blocked", tr("当前已有保存或生成任务正在进行", "A save or build task is already running"));
    if (stageState.aiPreviewPending) return emptyReceipt("blocked", tr("请先切换到新版本预览后再保存", "Switch to the new preview version before saving"));
    if (stage.getAbState()?.active) return emptyReceipt("blocked", tr("请先退出 A/B 版本对比后再保存", "Exit A/B comparison before saving"));
    if (shell.isSyncPendingSnapshot(snap)) return emptyReceipt("sync_pending", tr("工作区同步尚未完成，请先恢复工作区", "Workspace sync is pending. Restore workspace first."));

    // Let accepted slider/inspector intents finish before the save busy flag
    // blocks new edits; otherwise the last queued drag sample can be dropped.
    preparingSave = true;
    try { await context.creatorSession?.flushPendingEdits(); }
    finally { preparingSave = false; }
    const current = projectState.snapshot;
    if (!current || !shell.isCurrentWorkspaceRevision(snap) || shell.isAnyWriteRunning() ||
        projectState.projectSwitching || current.needsRepair || current.busyByOtherProcess || current.activeTurn ||
        stageState.aiPreviewPending || stage.getAbState()?.active || shell.isSyncPendingSnapshot(current)) {
      return emptyReceipt("superseded", tr("保存前项目状态已变更，请重试", "Project state changed before saving. Please retry."), {
        projectSessionId: snap.projectSessionId,
      });
    }
    const patch = getDirtyPatch();
    const hasCreatorDraft = Boolean(context.creatorSession?.hasDirtyDraft());
    const hasDocumentChanges = Boolean(context.creatorSession?.hasEntityOverlayChanges()) ||
      (hasCreatorDraft && Object.keys(patch).length === 0);
    if (Object.keys(patch).length === 0 && !hasCreatorDraft) {
      const curRev = snap.pointers.previewRev;
      const curRecord = curRev !== null ? snap.revisions.find((r) => r.revision === curRev) : undefined;
      return emptyReceipt("noop", undefined, {
        projectSessionId: snap.projectSessionId,
        revision: curRev,
        casVersion: snap.pointers.casVersion,
        artifactDigestHex: curRecord?.artifactDigestHex ?? null,
        artifactDigestLabel: curRecord?.artifactDigestLabel ?? null,
        mountedPreview: stage.getCurrentPreview(),
      });
    }

    const token = makeTurnToken("tune");
    const isCurrentTurn = () => !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === snap.projectSessionId && turnState.activeTurnToken === token;
    const superseded = () => emptyReceipt("superseded", tr("保存期间项目或版本已变更", "Project or version changed during save"), {
      projectSessionId: snap.projectSessionId,
    });

    async function remountCommittedRevision(
      latest: StudioProjectSnapshot | null,
      revision: number,
      message: string,
    ): Promise<SaveTuningReceipt> {
      if (!latest || latest.pointers.previewRev !== revision ||
          !isCurrentTurn() || !shell.isCurrentWorkspaceRevision(latest)) return superseded();
      const record = latest.revisions.find((entry) => entry.revision === revision);
      syncDraftFromSnapshot();
      stage.setAbState(null);
      shell.setActiveTab("game");
      const mountedPreview = await context.preview.mountPreviewRevision({
        projectSessionId: latest.projectSessionId,
        revision,
        captureFreeze: true,
      }).catch(() => null);
      if (!isCurrentTurn() || !shell.isCurrentWorkspaceRevision(latest)) return superseded();
      shell.showToast(mountedPreview ? message : tr(`v${revision} 已保存，请重新挂载到舞台`, `v${revision} saved. Remount it on the stage.`));
      return emptyReceipt("committed", undefined, {
        projectSessionId: latest.projectSessionId,
        revision,
        casVersion: latest.pointers.casVersion,
        artifactDigestHex: record?.artifactDigestHex ?? null,
        artifactDigestLabel: record?.artifactDigestLabel ?? null,
        mountedPreview,
      });
    }

    try {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = hasDocumentChanges ? tr("保存完整作品文档并验证", "Saving project document & verifying") : tr("构建与试玩验证", "Building & verifying playtest");
      shell.updateStatusChrome();

      if (
        context.creatorSession?.isSupported() &&
        typeof desktop.createCreatorCheckpoint === "function" &&
        hasCreatorDraft
      ) {
        const promoted = await context.creatorSession.createCheckpoint({
          label: hasDocumentChanges ? tr("保存对象与手感正式版本", "Save object & tuning version") : tr("保存手感正式版本", "Save tuning version"),
          promoteToRevision: true,
          turnToken: token,
        });
        const latestSnap = await context.projects.refreshSnapshot(snap.projectSessionId);
        if (!isCurrentTurn()) return superseded();
        if (promoted?.ok && promoted.committedRevision !== null) {
          if (shell.isSyncPendingSnapshot(latestSnap)) {
            projectState.workspaceSyncPending = true;
            const reason = tr(
              `v${promoted.committedRevision} 已提交但工作区同步待恢复`,
              `v${promoted.committedRevision} committed, but workspace sync recovery is pending`,
            );
            shell.showToast(reason, 4200);
            return emptyReceipt("sync_pending", reason, {
              projectSessionId: snap.projectSessionId,
              revision: promoted.committedRevision,
              casVersion: latestSnap?.pointers.casVersion ?? null,
            });
          } else {
            return await remountCommittedRevision(latestSnap, promoted.committedRevision,
              promoted.reason ?? tr(`已保存完整正式版本并通过验收：v${promoted.committedRevision}`, `Saved & verified version v${promoted.committedRevision}`));
          }
        } else {
          const reason = promoted?.reason ?? tr("验证门禁未通过", "Verification gate failed");
          const cancelled = /cancel|已取消|取消验证/i.test(reason);
          context.stream.addNote("agent", tr(`保存正式版本未通过验收（草稿已保留）：${reason}`, `Version save failed verification (draft preserved): ${reason}`));
          shell.showToast(tr(`验收未通过，草稿已保留：${reason}`, `Verification failed; draft preserved: ${reason}`), 4000);
          return emptyReceipt(cancelled ? "cancelled" : "failed", reason, {
            projectSessionId: snap.projectSessionId,
            casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
          });
        }
      }

      const res: TurnExecutionResult = await desktop.submitTuningSave({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        tuningPatch: patch,
        turnToken: token,
      });

      const latestSnap = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrentTurn()) return superseded();

      if (res.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote(
            "agent",
            tr(
              `v${res.revision.revision} 已写入账本，但工作区同步失败（待恢复）。`,
              `v${res.revision.revision} was committed to the ledger, but workspace sync failed (recovery pending).`,
            ),
            {
              subtext: tr("请点击下方按钮重新打开项目自动恢复工作区一致性。", "Click below to reopen the project and automatically restore workspace consistency."),
              actionLabel: tr("重新打开恢复工作区", "Reopen & Restore Workspace"),
              onAction: () => {
                if (latestSnap) void context.projects.openProjectByPath(latestSnap.workspaceDir);
              },
            },
          );
          const reason = tr(
            `v${res.revision.revision} 已提交但工作区同步待恢复`,
            `v${res.revision.revision} committed, but workspace sync recovery is pending`,
          );
          shell.showToast(reason, 4200);
          return emptyReceipt("sync_pending", reason, {
            projectSessionId: snap.projectSessionId,
            revision: res.revision.revision,
            casVersion: latestSnap?.pointers.casVersion ?? null,
            artifactDigestHex: res.revision.artifactDigestHex ?? null,
            artifactDigestLabel: res.revision.artifactDigestLabel ?? null,
          });
        } else {
          return await remountCommittedRevision(latestSnap, res.revision.revision,
            tr(`已保存并通过试玩验收：v${res.revision.revision}`, `Saved & passed playtest verification: v${res.revision.revision}`));
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        const reason = tr("本次验证已取消，主舞台未受影响", "Verification cancelled; main stage unchanged");
        shell.showToast(reason);
        return emptyReceipt("cancelled", reason, {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      } else if (res.workspaceConflict) {
        turnState.pendingConflictRetry = {
          projectSessionId: snap.projectSessionId,
          label: tr("继续保存手感调整", "Continue Saving Tuning"),
          retry: () => void handleSaveTuning(),
        };
        return emptyReceipt("conflict", res.errorMessage ?? tr("工作区发生变更冲突，请重试保存", "Workspace conflict detected. Please retry saving."), {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      } else {
        const reason = res.errorMessage ?? tr("断言未通过", "Assertions failed");
        context.stream.addNote("agent", tr(`尝试修改被试玩门禁拦截（未覆盖主舞台）：${reason}`, `Changes blocked by playtest gate (stage kept intact): ${reason}`));
        shell.showToast(tr(`验收未通过，已保持原版本：${res.errorMessage ?? ""}`, `Verification failed; kept previous version: ${res.errorMessage ?? ""}`), 4000);
        return emptyReceipt("failed", reason, {
          projectSessionId: snap.projectSessionId,
          casVersion: latestSnap?.pointers.casVersion ?? snap.pointers.casVersion,
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId) {
        shell.showToast(tr(`保存失败：${reason}`, `Save failed: ${reason}`), 4000);
      }
      return emptyReceipt("failed", reason, {
        projectSessionId: snap.projectSessionId,
      });
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.turns.drainPromptQueueIfIdle();
      }
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
        if (shellState.activeTab === "diff") void context.revisions.refreshDiffPanel();
      }
    }
  }

  function restoreBlockedReason(keepLegacySliders = false): string | null {
    const snap = projectState.snapshot;
    const editor = context.creatorSession;
    if (editor?.isSupported() && (editor.getRecoveryState().degraded ||
        editor.getSnapshot()?.projectSessionId !== snap?.projectSessionId)) {
      return tr("请先恢复编辑器同步。", "Wait for the editor to sync before restoring.");
    }
    if (context.revisions.hasCodeDraft() || editor?.hasDirtyDraft() || stage.getCurrentPreview()?.isDraft ||
        (!keepLegacySliders && (context.preview.hasUnsavedLiveDraft() ||
          (stageState.aiRevisionDraft?.revision === snap?.pointers.previewRev &&
            Object.keys(stageState.aiRevisionDraft?.unapplied ?? {}).length)))) {
      return tr("有未保存的修改，请先保存或还原草稿。", "Save or discard outstanding edits before restoring.");
    }
    if (context.preview.isStageRecording() || context.preview.isAnnotatorOpen() || context.preview.isPickModeActive() ||
        stage.getAbState()?.active || context.preview.isStageOccupied()) {
      return tr("请先结束预览操作。", "Finish the current preview operation first.");
    }
    return null;
  }

  async function handleRollback(
    target: number | ReviewedInverse, draftToKeep?: Record<string, number | boolean>,
    turn?: TurnRestore,
    onConflict?: () => boolean,
  ): Promise<void> {
    const inverse = typeof target === "number" ? undefined : target;
    const expected = inverse?.expected ?? turn?.expected;
    const snap = projectState.snapshot;
    if (!snap || (expected && !sameWorkspace(expected, snap)) || projectState.projectSwitching ||
        snap.pointers.previewRev === null || snap.needsRepair || snap.syncState.activeAttemptId ||
        snap.busyByOtherProcess || snap.activeTurn || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) ||
        (typeof target === "number" && (snap.pointers.previewRev === target || !snap.revisions.some((rev) => rev.revision === target)))) {
      return;
    }
    const keepLegacySliders = !!draftToKeep && !context.creatorSession?.isSupported();
    const blocked = restoreBlockedReason(keepLegacySliders);
    if (blocked) {
      shell.showToast(blocked);
      return;
    }

    const token = makeTurnToken(inverse ? "restore" : "rb");
    const origSessionId = snap.projectSessionId;
    const isCurrent = () => turnState.activeTurnToken === token &&
      !projectState.projectSwitching && projectState.snapshot?.projectSessionId === origSessionId;
    try {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnCancelledLocally = false;
      turnState.activeTurnPhase = inverse ? tr("正在验证恢复后的版本", "Verifying restored changes")
        : tr(`回退至 v${target}`, `Rolling back to v${target}`);
      shell.updateStatusChrome();
      context.assets.renderArtBibleCard();

      if (context.creatorSession?.isSupported()) {
        await context.creatorSession.flushPendingEdits();
        if (!isCurrent() || !sameWorkspace(snap, projectState.snapshot)) return;
        await context.creatorSession.syncFromProject(snap);
      }
      if (!isCurrent() || turnState.activeTurnCancelledLocally) return;
      const current = projectState.snapshot;
      const issue = restoreBlockedReason(keepLegacySliders);
      if (issue || !sameWorkspace(expected ?? snap, current) || current.activeTurn || current.busyByOtherProcess ||
          current.syncState.activeAttemptId || current.needsRepair || shell.isSyncPendingSnapshot(current)) {
        shell.showToast(issue ?? tr("项目已变更，请重新选择版本。", "Project changed. Select the version again."));
        return;
      }
      let res: TurnExecutionResult;
      if (typeof target === "number") {
        try {
          res = await desktop.submitRollback({
            projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
            targetRevision: target, expectedRevision: snap.pointers.previewRev,
            expectedCasVersion: snap.pointers.casVersion, turnToken: token,
          });
        } catch (error) {
          // The host can reject a stale request before starting a turn. IPC may only retain the message.
          const code = error && typeof error === "object" && "code" in error ? error.code : null;
          const conflict = code === "CAS_CONFLICT" || code === "MANUAL_EDIT_CONFLICT" ||
            (error instanceof Error && /\b(?:CAS_CONFLICT|MANUAL_EDIT_CONFLICT|Revision or CAS changed before rollback|(?:Revision|Monotonic) CAS conflict)\b/.test(error.message));
          if (conflict && isCurrent() && onConflict?.()) return;
          throw error;
        }
      } else {
        const response = await desktop.submitTurnRestore!({
          ...target.request, reviewDigest: target.plan.reviewDigest, turnToken: token,
        });
        if (!isCurrent()) return;
        if (response.status === "blocked") {
          await context.projects.refreshSnapshot(origSessionId);
          if (isCurrent()) shell.showToast(describeRestoreConflict(response, currentLocale()), 5000);
          return;
        }
        res = response.result;
      }

      if (!isCurrent()) return;
      if (res.committed) context.assets.holdArtBibleForSnapshot(snap, null);
      const latestSnap = await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;

      if (res.committed && res.revision) {
        const revision = res.revision.revision;
        const targetRevision = typeof target === "number" ? target : revision;
        if (!latestSnap || revision !== targetRevision || latestSnap.pointers.previewRev !== revision ||
            latestSnap.pointers.casVersion !== snap.pointers.casVersion + 1 ||
            (inverse && (res.replayed || res.revision.parentRevision !== snap.pointers.previewRev ||
              !sameRevision(res.revision, latestSnap.revisions.find(r => r.revision === revision)))) ||
            (turn && (!sameRevision(res.revision, snap.revisions.find(r => r.revision === revision)) ||
              !sameRevision(res.revision, latestSnap.revisions.find(r => r.revision === revision))))) {
          shell.showToast(tr("版本已经变化，无法确认回退结果。请重新查看版本历史。", "The version changed. Check History to confirm the result."));
          return;
        }
        if (!res.workspaceSyncPending && !shell.isSyncPendingSnapshot(latestSnap)) turn?.onSynced(latestSnap);
        context.revisions.closeRevisionDiffs();
        if (!inverse) {
          context.stream.retainFailureNotesAfterRollback();
          await context.stream.refreshChatHistory(latestSnap);
        }
        if (!isCurrent() || !shell.isCurrentWorkspaceRevision(latestSnap)) return;

        // P0-4: NEVER report rollback success or sync stale workspace sliders if workspaceSyncPending is true!
        const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap));
        if (syncPending) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote(
            "agent",
            tr(
              `账本指针已切回 v${targetRevision}，但本地工作区同步失败（工作区与产物暂不一致）。`,
              `Ledger switched back to v${targetRevision}, but local workspace sync failed (workspace and artifact are out of sync).`,
            ),
            {
              subtext: tr("请点击下方按钮重新打开项目以自动完成工作区恢复，恢复前已暂停进一步写入。", "Click below to reopen the project and restore the workspace. Further writes are paused until recovery completes."),
              actionLabel: tr("重新打开恢复工作区", "Reopen & Restore Workspace"),
              onAction: () => {
                void context.projects.openProjectByPath(latestSnap.workspaceDir);
              },
            },
          );
          shell.showToast(tr(`账本已切回 v${targetRevision}，但工作区同步待恢复`, `Ledger reverted to v${targetRevision}; workspace sync recovery pending`), 4500);
        } else {
          stageState.aiRevisionDraft = null;
          syncDraftFromSnapshot(draftToKeep);
          stage.setAbState(null);
          tuningState.savedPreAbDraft = null;
          shell.setActiveTab("game");
          const firstInteractiveMs = await measureFirstInteractiveMs(
            () => context.preview.mountPreviewRevision({ projectSessionId: origSessionId, revision, captureFreeze: true })
              .catch(error => {
                if (!turn && !inverse) throw error;
                return null;
              }),
            (preview) => context.preview.hasUsableStageBox() && stage.getCurrentPreview() === preview &&
                stage.getBridgeMode() === "connected"
              ? stage.getLastProjection()
              : undefined,
          );
          if (!isCurrent() || !shell.isCurrentWorkspaceRevision(latestSnap)) return;
          if ((turn || inverse) && mountedSavedRevision(latestSnap, stage.getCurrentPreview()) !== revision) {
            context.revisions.setRollbackBadge("");
            shell.showToast(tr(`已恢复 v${revision}，预览尚未切换。请重新试玩该版本。`,
              `Restored v${revision}. The preview has not switched. Open that version to play.`), 4500);
            return;
          }
          const timing = res.rollbackTimingMs && formatRollbackTiming(res.rollbackTimingMs, firstInteractiveMs);
          context.revisions.setRollbackBadge(timing ?? "");
          if (inverse) {
            shell.showToast(inverse.plan.direction === "undo"
              ? tr(`已单独撤销该轮，后续修改保留在 v${revision}。可在新版本中重做。`, `Undone in v${revision}. Later edits are preserved. Open Changes to redo.`)
              : tr(`已重做该轮，保存为 v${revision}。`, `Turn redone and saved as v${revision}.`), 4500);
          } else if (turn) {
            shell.showToast(turn.direction === "undo"
              ? tr(`已撤销本轮，回到 v${revision}。可在版本历史中重做。`, `Turn undone. Back at v${revision}. Redo is available in History.`)
              : tr(`已重做本轮，恢复到 v${revision}。`, `Turn redone. Restored v${revision}.`));
          } else {
            shell.showToast(tr(`已回退至 v${targetRevision}${timing ? `（${timing}）` : ""}`, `Rolled back to v${targetRevision}${timing ? ` (${timing})` : ""}`));
          }
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        shell.showToast(tr("回退已取消", "Rollback cancelled"));
      } else if (!res.committed && (res.workspaceConflict || res.errorCode === "CAS_CONFLICT" ||
          res.errorCode === "MANUAL_EDIT_CONFLICT") && onConflict?.()) {
        return;
      } else if (inverse) {
        shell.showToast(res.workspaceConflict ? describeRestoreConflict({
          status: "blocked", reason: "workspace", paths: res.workspaceConflict.changedFiles,
        }, currentLocale()) : tr("恢复验证未通过，未保存新版本。", "The restored changes failed verification. No new version was saved."), 4500);
      } else {
        shell.showToast(
          tr(
            `回退失败：${res.errorMessage ?? (res.workspaceConflict ? "工作区已变更，请刷新后重试" : "未知错误")}`,
            `Rollback failed: ${res.errorMessage ?? (res.workspaceConflict ? "Workspace changed. Refresh and retry." : "Unknown error")}`,
          ),
          4000,
        );
      }

    } catch (err) {
      if (isCurrent() && inverse) {
        await context.projects.refreshSnapshot(origSessionId).catch(() => null);
        if (isCurrent()) shell.showToast(turnState.activeTurnCancelledLocally
          ? tr("已取消恢复。", "Restoration cancelled.")
          : tr("无法确认恢复结果，请查看版本历史。", "Unable to confirm restoration. Check History."), 4000);
      } else if (isCurrent()) shell.showToast(tr(`回退异常：${err instanceof Error ? err.message : String(err)}`, `Rollback error: ${err instanceof Error ? err.message : String(err)}`), 4000);
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
        if (shellState.activeTab === "diff") void context.revisions.refreshDiffPanel();
      }
    }
  }

  async function handleUpdateLockedRules(
    lockedRules: LockedRule[],
    customInstructions?: string,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap?.constraints || projectState.projectSwitching || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) ||
        (snap.pointers.previewRev === null && customInstructions === undefined)) return;
    const origSessionId = snap.projectSessionId;
    const turnToken = makeTurnToken("rules");
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === origSessionId &&
      turnState.activeTurnToken === turnToken;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase =
      customInstructions !== undefined
        ? tr("保存项目级 AI 指令", "Saving project AI instructions")
        : tr("更新创作护栏", "Updating creator guardrails");
    shell.updateStatusChrome();
    renderTuningPanel();
    try {
      const res = await desktop.updateLockedRules({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        lockedRules,
        ...(customInstructions !== undefined ? { customInstructions } : {}),
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (!isCurrent()) return;
      await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;
      renderTuningPanel();
      context.revisions.renderVersionPopover();
      if (res.workspaceSyncPending) {
        shell.showToast(tr("已保存项目设置，重新打开项目可恢复本地工作区同步。", "Project settings saved. Reopen the project to restore local workspace sync."), 4200);
      } else if (res.committed) {
        shell.showToast(
          customInstructions !== undefined
            ? tr("已保存项目级 AI 指令", "Project AI instructions saved")
            : tr(`已更新创作护栏（当前共 ${lockedRules.length} 条）`, `Guardrails updated (${lockedRules.length} total)`),
        );
      } else {
        shell.showToast(tr(`更新护栏失败：${res.errorMessage ?? "未知错误"}`, `Failed to update guardrails: ${res.errorMessage ?? "Unknown error"}`));
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(tr(`更新护栏失败：${err instanceof Error ? err.message : String(err)}`, `Failed to update guardrails: ${err instanceof Error ? err.message : String(err)}`));
      }
    } finally {
      const wasCurrent = turnState.activeTurnToken === turnToken;
      if (wasCurrent) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderTuningPanel();
      }
      if (wasCurrent) {
        context.turns.drainPromptQueueIfIdle();
      }
    }
  }

  function bindEvents(): void {
    const stageTabObserver = new MutationObserver(() => {
      syncFloatingTuningLayout();
    });
    stageTabObserver.observe(dom.stagePane, {
      attributes: true,
      attributeFilter: ["data-active-tab", "data-has-project"],
    });
    stageTabObserver.observe(dom.stageFrameBox, {
      attributes: true,
      attributeFilter: ["data-stage-preset"],
    });
    context.uiMode?.subscribe(() => {
      syncFloatingTuningLayout();
    });
    document.getElementById("btn-tuning-float-toggle")?.addEventListener("click", () => {
      const next = !isFloatingTuningEnabled();
      userFloatingPreference = next;
      try {
        window.localStorage.setItem(TUNING_FLOATING_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors.
      }
      syncFloatingTuningLayout();
      shell.showToast(next ? t("tuning.toastFloatingOn") : t("tuning.toastFullPage"), 2000);
    });
    document.getElementById("btn-tuning-float-close")?.addEventListener("click", () => {
      shell.setActiveTab("game");
    });
    const advDetails = document.getElementById("tuning-adv-details") as HTMLDetailsElement | null;
    advDetails?.addEventListener("toggle", () => {
      if (syncingAdvDetails) return;
      userOpenedAdvDetails = advDetails.open;
      advDetails.dataset.userOpened = advDetails.open ? "true" : "false";
    });
    if (typeof ResizeObserver !== "undefined") {
      const stageResizeObserver = new ResizeObserver(() => alignFloatingTuningToFrame());
      stageResizeObserver.observe(dom.stageFrameBox);
      stageResizeObserver.observe(dom.stagePane);
    }
    window.addEventListener("resize", () => syncFloatingTuningLayout());
    syncFloatingTuningLayout();
    dom.btnQuickReset.addEventListener("click", () => void handleResetDraft());
    dom.btnFullReset.addEventListener("click", () => void handleResetDraft());
    dom.btnQuickSave.addEventListener("click", () => void handleSaveTuning());
    dom.btnFullSave.addEventListener("click", () => void handleSaveTuning());
    dom.btnAddGuardrail.addEventListener("click", () => {
      const stmt = dom.guardrailNewInput.value.trim();
      if (!stmt || !projectState.snapshot || projectState.snapshot.pointers.previewRev === null) return;
      dom.guardrailNewInput.value = "";
      const cur = projectState.snapshot.constraints?.lockedRules ?? [];
      const next: LockedRule[] = [
        ...cur,
        {
          id: `pin-${Date.now().toString(36)}`,
          statement: stmt,
          lockedAtRevision: projectState.snapshot.pointers.previewRev,
          category: "rule",
        },
      ];
      void handleUpdateLockedRules(next);
    });
    dom.inpProjectCustomInstructions.addEventListener("input", () => {
      dom.projectInstructionsCount.textContent = `${dom.inpProjectCustomInstructions.value.length} / 4000`;
    });
    dom.btnSaveProjectInstructions.addEventListener("click", () => {
      if (!projectState.snapshot) return;
      const rules = projectState.snapshot.constraints?.lockedRules ?? [];
      void handleUpdateLockedRules(rules, dom.inpProjectCustomInstructions.value.trim());
    });
    dom.inpGlobalCustomInstructions.addEventListener("input", () => {
      dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
    });
    dom.btnSaveGlobalInstructions.addEventListener("click", async () => {
      dom.btnSaveGlobalInstructions.disabled = true;
      try {
        const trimmed = dom.inpGlobalCustomInstructions.value.trim();
        settingsState.aiSettings = await desktop.saveAiSettings({ customInstructions: trimmed });
        dom.inpGlobalCustomInstructions.value = settingsState.aiSettings.customInstructions ?? "";
        dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
        shell.showToast(trimmed ? tr("已保存全局创作指令（立即对新对话生效）", "Global creator instructions saved (active for new chats)") : tr("已清空全局创作指令", "Global creator instructions cleared"));
      } catch (err) {
        shell.showToast(tr(`保存全局指令失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save global instructions: ${err instanceof Error ? err.message : String(err)}`), 3600);
      } finally {
        dom.btnSaveGlobalInstructions.disabled = false;
      }
    });
  }

  return {
    bindEvents,
    getDirtyPatch,
    handleResetDraft,
    handleRollback,
    restoreBlockedReason,
    handleSaveTuning,
    renderGuardrailsSection,
    renderQuickSliders,
    renderTuningPanel,
    setDraftParam,
    syncDraftFromSnapshot,
    syncTuningBridgeHints,
    syncFloatingTuningLayout,
  };
}
