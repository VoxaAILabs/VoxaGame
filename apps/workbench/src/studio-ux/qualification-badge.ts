import type { EngineId, TargetDeviceProfileId } from "@pressmake/protocol";
import {
  listCoreExportTargets,
  listQuarantinedExtensionTargets,
} from "@pressmake/protocol/export-profiles";
import type {
  CoreWebExportTargetItem,
  ExportTargetsGroupedResponse,
  FourLayerQualificationReportResponse,
  QualificationLayerStatusView,
  QuarantinedExportProfileItem,
  StudioProjectSnapshot,
} from "../types.js";
import { tr } from "../i18n/runtime-locale.js";

const DEVICE_PROFILE_LABELS: Readonly<Record<TargetDeviceProfileId, readonly [string, string]>> = {
  desktop_baseline: ["桌面基线", "Desktop Baseline"],
  ios_safari_min: ["iOS Safari 真机", "iOS Safari Device"],
  android_chrome_min: ["Android Chrome 真机", "Android Chrome Device"],
};

const COVERAGE_SCOPE_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  full_browser_and_simulation: ["真实浏览器 + 仿真", "Real Browser + Simulation"],
  browser_integration: ["浏览器集成试玩", "Browser Integration Playtest"],
  boot_smoke_only: ["仅启动冒烟（未跑全量交互）", "Boot Smoke Only (no full interaction test)"],
  simulation_only: ["仅确定性仿真（未跑真实浏览器）", "Simulation Only (no real browser)"],
  unverified: ["尚未记录运行证据", "No runtime evidence recorded yet"],
};

function labelDeviceProfile(profileId: TargetDeviceProfileId): string {
  const pair = DEVICE_PROFILE_LABELS[profileId];
  return pair ? tr(pair[0], pair[1]) : profileId;
}

function labelCoverageScope(scope: string): string | undefined {
  const pair = COVERAGE_SCOPE_LABELS[scope];
  return pair ? tr(pair[0], pair[1]) : undefined;
}

export interface QualificationLayerBadgeView {
  readonly layerKey:
    | "engineering_runnable"
    | "explicit_requirements"
    | "target_device_budget"
    | "human_preference";
  readonly titleZh: string;
  readonly status: QualificationLayerStatusView;
  readonly statusLabelZh: string;
  readonly tone: "pass" | "warn" | "fail";
  readonly detailZh: string;
}

export function formatQualificationStatusZh(
  layerKey: QualificationLayerBadgeView["layerKey"],
  status: QualificationLayerStatusView,
): { readonly label: string; readonly tone: "pass" | "warn" | "fail" } {
  if (status === "passed") return { label: tr("已通过", "Passed"), tone: "pass" };
  if (status === "failed") return { label: tr("有缺陷", "Failed"), tone: "fail" };
  if (status === "unverified_on_target_device") {
    return { label: tr("待真机验证", "Needs Device Check"), tone: "warn" };
  }
  if (layerKey === "target_device_budget") {
    return { label: tr("待真机验证", "Needs Device Check"), tone: "warn" };
  }
  if (layerKey === "human_preference") {
    return { label: tr("待真人盲评", "Needs Blind Review"), tone: "warn" };
  }
  return { label: tr("待验证", "Pending"), tone: "warn" };
}

export function extractQualificationLayerViews(
  report: FourLayerQualificationReportResponse,
): QualificationLayerBadgeView[] {
  const l1 = report.layers.engineering_runnable;
  const l2 = report.layers.explicit_requirements;
  const l3 = report.layers.target_device_budget;
  const l4 = report.layers.human_preference;

  const s1 = formatQualificationStatusZh("engineering_runnable", l1.status);
  const s2 = formatQualificationStatusZh("explicit_requirements", l2.status);
  const s3 = formatQualificationStatusZh("target_device_budget", l3.status);
  const s4 = formatQualificationStatusZh("human_preference", l4.status);

  const l1Detail =
    l1.status === "failed"
      ? tr(
          `发现 ${l1.hardDefects.length} 项硬缺陷${l1.hardDefects[0] ? `（${l1.hardDefects[0]}）` : ""}`,
          `${l1.hardDefects.length} hard defect(s) found${l1.hardDefects[0] ? ` (${l1.hardDefects[0]})` : ""}`,
        )
      : labelCoverageScope(l1.coverageScope) ?? l1.summary;

  const l2Detail =
    l2.requirements.length > 0
      ? tr(
          `显式需求 ${l2.requirements.filter((r) => r.status === "verified").length}/${l2.requirements.length} 已验 · 节点 ${l2.milestonesCovered.length} 项`,
          `${l2.requirements.filter((r) => r.status === "verified").length}/${l2.requirements.length} requirements verified · ${l2.milestonesCovered.length} milestones`,
        )
      : l2.milestonesMissing.length > 0
        ? tr(`待补齐 ${l2.milestonesMissing.length} 项关键玩法节点验证`, `${l2.milestonesMissing.length} key gameplay milestone(s) pending`)
        : tr("关键玩法节点已验证", "Key gameplay milestones verified");

  const l3Detail =
    l3.status === "passed"
      ? tr("桌面与移动目标真机预算均已验证通过", "Desktop and mobile target device budgets verified")
      : l3.unverifiedProfiles.length > 0
        ? tr(
            `待真机验证：${l3.unverifiedProfiles.map((p) => labelDeviceProfile(p)).join("、")}`,
            `Needs real-device check: ${l3.unverifiedProfiles.map((p) => labelDeviceProfile(p)).join(", ")}`,
          )
        : tr(
            `目标设备未达标：${l3.failedProfiles.map((p) => labelDeviceProfile(p)).join("、")}`,
            `Target device budget missed: ${l3.failedProfiles.map((p) => labelDeviceProfile(p)).join(", ")}`,
          );

  const l4Detail =
    l4.status === "passed"
      ? tr(`已完成盲评（${l4.participantCount} 人达到预设门槛）`, `Blind review passed (${l4.participantCount} reviewers met threshold)`)
      : l4.status === "failed"
        ? tr(`真人盲评未达标（${l4.participantCount} 人）`, `Blind review below threshold (${l4.participantCount} reviewers)`)
        : tr("尚未录入外部真人盲评（自动化规则不可替代审美判断）", "No external blind human review yet (automated rules cannot replace human taste)");

  return [
    {
      layerKey: "engineering_runnable",
      titleZh: tr("工程可运行", "Runnable Build"),
      status: l1.status,
      statusLabelZh: s1.label,
      tone: s1.tone,
      detailZh: l1Detail,
    },
    {
      layerKey: "explicit_requirements",
      titleZh: tr("显式需求", "Requirements"),
      status: l2.status,
      statusLabelZh: s2.label,
      tone: s2.tone,
      detailZh: l2Detail,
    },
    {
      layerKey: "target_device_budget",
      titleZh: tr("目标设备", "Target Devices"),
      status: l3.status,
      statusLabelZh: s3.label,
      tone: s3.tone,
      detailZh: l3Detail,
    },
    {
      layerKey: "human_preference",
      titleZh: tr("审美偏好", "Human Taste"),
      status: l4.status,
      statusLabelZh: s4.label,
      tone: s4.tone,
      detailZh: l4Detail,
    },
  ];
}

/**
 * Honest offline fallback qualification report when desktop IPC is unavailable.
 * Never claims real-device budget or blind human preference passed without real evidence.
 */
export function buildFallbackQualificationReport(
  snap: StudioProjectSnapshot | null,
  revision?: number,
): FourLayerQualificationReportResponse {
  const rev = snap?.revisions.find((item) => item.revision === revision) ?? null;
  const hasRev = Boolean(rev);
  const failed = Boolean(snap?.needsRepair);
  const l1Status = failed ? "failed" : "unverified";

  return {
    schemaVersion: 1,
    projectId: snap?.project.projectId ?? "unknown",
    ...(rev ? { checkpointId: `v${rev.revision}` } : {}),
    layers: {
      engineering_runnable: {
        layer: "engineering_runnable",
        status: l1Status,
        coverageScope: "unverified",
        fullBrowserIntegrationVerified: false,
        buildSucceeded: hasRev,
        assetIntegrityOk: hasRev && !snap?.needsRepair,
        offlineCompliant: false,
        hardDefects: failed ? ["verification_gate_failed"] : [],
        summary: failed ? tr("项目需要修复。", "Project needs repair.") : tr("尚未加载此版本的浏览器验证证据。", "Browser verification evidence not yet loaded for this version."),
      },
      explicit_requirements: {
        layer: "explicit_requirements",
        status: "unverified",
        requirements: [],
        milestonesCovered: [],
        milestonesFailed: [],
        milestonesMissing: ["first_impression", "core_action", "restart_continue"],
        summary: tr("尚有显式需求或关键节点待验证。", "Explicit requirements or key milestones pending verification."),
      },
      target_device_budget: {
        layer: "target_device_budget",
        status: "unverified_on_target_device",
        budgetCalibrationStatus: "provisional_pending_device_calibration",
        perDevice: [
          {
            profileId: "desktop_baseline",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: "none",
            reasons: [tr("桌面模拟视口不可替代目标真机持续试玩预算验证。", "Desktop viewport emulation cannot replace real target-device playtest budgets.")],
          },
          {
            profileId: "ios_safari_min",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: "none",
            reasons: [tr("尚未在真实 iOS Safari 设备采集遥测。", "Telemetry not yet collected on a real iOS Safari device.")],
          },
          {
            profileId: "android_chrome_min",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: "none",
            reasons: [tr("尚未在真实 Android Chrome 设备采集遥测。", "Telemetry not yet collected on a real Android Chrome device.")],
          },
        ],
        unverifiedProfiles: ["desktop_baseline", "ios_safari_min", "android_chrome_min"],
        failedProfiles: [],
        metricSeparationDisclaimers: [
          tr("桌面视口模拟不等于手机真机通过；rAF 回调节奏不等同于 GPU 渲染帧率或端到端输入延迟。", "Desktop emulation does not equal real mobile performance; rAF cadence is not GPU FPS or end-to-end input latency."),
        ],
        summary: tr("桌面模拟不等同于真机通过，仍需真机扫码实测。", "Desktop emulation does not replace real-device QR testing."),
      },
      human_preference: {
        layer: "human_preference",
        status: "unverified",
        blindProtocolVerified: false,
        participantCount: 0,
        thresholdsMet: false,
        reasons: [tr("尚未录入真人盲评记录。", "No blind human review records yet.")],
        summary: tr("待真人盲评确认，绝不以自动打分冒充审美通过。", "Pending blind human review — automated scores never substitute for human taste."),
      },
    },
    highQualityBadge: {
      eligible: false,
      label: "not_eligible",
      blockingLayers: [
        "engineering_runnable",
        "explicit_requirements",
        "target_device_budget",
        "human_preference",
      ],
      honestSummary: tr("四层资格独立展示：高质作品放行需工程、显式需求、目标真机与真人盲评全部通过。", "4 independent layers: High-Quality badge requires runnable build, requirements, real-device budget, and blind human review."),
    },
    generatedAt: new Date().toISOString(),
  };
}

export function renderQualificationBadges(
  container: HTMLElement | null | undefined,
  report: FourLayerQualificationReportResponse,
  options?: { readonly variant?: "compact" | "detailed" },
): void {
  if (!container) return;
  const variant = options?.variant ?? "detailed";
  container.replaceChildren();
  container.classList.remove("hidden");

  const views = extractQualificationLayerViews(report);
  const wrapper = document.createElement("div");
  wrapper.className = `pm-qual-card is-${variant}`;
  wrapper.dataset.highQualityEligible = String(report.highQualityBadge.eligible);

  const head = document.createElement("div");
  head.className = "pm-qual-head";
  const title = document.createElement("strong");
  title.className = "pm-qual-title";
  title.textContent = tr("四层诚实资格状态", "4-Layer Qualification Status");
  const overall = document.createElement("span");
  overall.className = `pm-qual-overall ${report.highQualityBadge.eligible ? "is-pass" : "is-warn"}`;
  overall.textContent = report.highQualityBadge.eligible
    ? tr("四层全过 · 可标高质作品", "All 4 Passed · High Quality Eligible")
    : tr(`尚有 ${report.highQualityBadge.blockingLayers.length} 层未完成`, `${report.highQualityBadge.blockingLayers.length} layer(s) pending`);
  head.append(title, overall);
  wrapper.appendChild(head);

  const grid = document.createElement("div");
  grid.className = "pm-qual-grid";

  for (const item of views) {
    const cell = document.createElement("div");
    cell.className = `pm-qual-item is-${item.tone}`;
    cell.dataset.qualLayer = item.layerKey;
    cell.dataset.qualStatus = item.status;

    const top = document.createElement("div");
    top.className = "pm-qual-item-top";
    const name = document.createElement("span");
    name.className = "pm-qual-item-name";
    name.textContent = item.titleZh;
    const badge = document.createElement("span");
    badge.className = `pm-qual-status-pill is-${item.tone}`;
    badge.textContent = item.statusLabelZh;
    top.append(name, badge);
    cell.appendChild(top);

    if (variant === "detailed") {
      const detail = document.createElement("div");
      detail.className = "pm-qual-item-detail";
      detail.textContent = item.detailZh;
      cell.appendChild(detail);
    }

    grid.appendChild(cell);
  }
  wrapper.appendChild(grid);

  if (variant === "detailed") {
    // Per-device chips + honest separation notice (never conflate desktop viewport with real mobile!)
    const deviceRow = document.createElement("div");
    deviceRow.className = "pm-qual-devices";
    for (const dev of report.layers.target_device_budget.perDevice) {
      const devStatus = formatQualificationStatusZh("target_device_budget", dev.status);
      const chip = document.createElement("span");
      chip.className = `pm-qual-device-chip is-${devStatus.tone}`;
      chip.dataset.deviceProfile = dev.profileId;
      chip.dataset.realDevice = String(dev.isRealTargetDevice);
      chip.textContent = tr(`${labelDeviceProfile(dev.profileId)}：${devStatus.label}`, `${labelDeviceProfile(dev.profileId)}: ${devStatus.label}`);
      deviceRow.appendChild(chip);
    }
    wrapper.appendChild(deviceRow);

    const notice = document.createElement("p");
    notice.className = "pm-qual-disclaimer";
    notice.textContent = tr(
      "诚实说明：四层资格相互独立，绝不换算为“质量 100 分”；桌面视口模拟不代表手机真机通过，rAF 回调节奏不等同于 GPU 渲染帧率。",
      "Honest note: All 4 layers are independent and never collapsed into a single score. Desktop emulation is not real mobile proof, and rAF cadence is not GPU FPS.",
    );
    wrapper.appendChild(notice);
  }

  container.appendChild(wrapper);
}

// --- Streamlined Grouped Export Targets (3 Core Web Default + Collapsed Extensions/Scaffolds) ---

export function buildFallbackExportTargetsGrouped(): ExportTargetsGroupedResponse {
  const coreWeb: readonly CoreWebExportTargetItem[] = listCoreExportTargets();
  const quarantined: readonly QuarantinedExportProfileItem[] = listQuarantinedExtensionTargets();
  const playableAds = quarantined.filter((p) => p.category === "playable-ad");
  const platformScaffolds = quarantined.filter((p) => p.category === "platform");
  const desktopScaffolds = quarantined.filter((p) => p.category === "desktop");

  return {
    coreWeb,
    advancedExtensions: {
      playableAds,
      platformScaffolds,
      desktopScaffolds,
      all: quarantined,
    },
    defaultExpandedGroups: ["core_web"],
    defaultCollapsedGroups: ["advanced_extensions"],
  };
}

const CORE_WEB_COPY: Readonly<
  Record<CoreWebExportTargetItem["id"], { titleZh: string; titleEn: string; subtitleZh: string; subtitleEn: string; ctaZh: string; ctaEn: string }>
> = {
  "fixed-link-qr": {
    titleZh: "局域网扫码试玩",
    titleEn: "LAN QR Playtest",
    subtitleZh: "免配置同 Wi-Fi 真机扫码试玩，附带固定版本凭证",
    subtitleEn: "Zero-config same-Wi-Fi mobile playtest with pinned version receipt",
    ctaZh: "扫码试玩",
    ctaEn: "QR Playtest",
  },
  "itch-zip": {
    titleZh: "标准 HTML5 ZIP",
    titleEn: "Standard HTML5 ZIP",
    subtitleZh: "通用离线网页发布包，适合 itch.io / 个人站点",
    subtitleEn: "Universal offline web bundle for itch.io or personal hosting",
    ctaZh: "导出 ZIP",
    ctaEn: "Export ZIP",
  },
  "single-file-html": {
    titleZh: "单文件 HTML",
    titleEn: "Single-File HTML",
    subtitleZh: "单个 .html 便携分享（仅 JS Web 引擎）",
    subtitleEn: "Portable single .html file (JS Web engines only)",
    ctaZh: "导出 HTML",
    ctaEn: "Export HTML",
  },
};

export interface RenderGroupedExportTargetsOptions {
  readonly engineId?: EngineId | undefined;
  readonly canExportBuilt: boolean;
  readonly selectedExtensionId?: string | null;
  readonly onTriggerCoreTarget: (id: CoreWebExportTargetItem["id"]) => void;
  readonly onSelectExtensionTarget: (profileId: string) => void;
}

export function renderGroupedExportTargets(
  container: HTMLElement | null | undefined,
  grouped: ExportTargetsGroupedResponse,
  options: RenderGroupedExportTargetsOptions,
): void {
  if (!container) return;
  const wasOpen = container.querySelector?.<HTMLDetailsElement>("#export-extensions-details")?.open ?? false;
  container.replaceChildren();

  const coreSection = document.createElement("div");
  coreSection.className = "pm-export-core-section";
  coreSection.dataset.exportGroup = "core_web";

  const coreHead = document.createElement("div");
  coreHead.className = "pm-ux-card-head";
  const coreTitle = document.createElement("strong");
  coreTitle.textContent = tr("核心 Web 出口（默认推荐 · 3 项）", "Core Web Exports (Recommended · 3)");
  const coreBadge = document.createElement("span");
  coreBadge.className = "pm-studio-pill is-core";
  coreBadge.textContent = tr("Web 主线", "Web Core");
  coreHead.append(coreTitle, coreBadge);

  const coreGrid = document.createElement("div");
  coreGrid.className = "pm-export-core-grid";

  for (const item of grouped.coreWeb) {
    const copy = CORE_WEB_COPY[item.id];
    const engineUnsupported = Boolean(
      options.engineId && !item.supportedEngines.includes(options.engineId),
    );
    const card = document.createElement("button");
    card.type = "button";
    card.className = "pm-export-core-card";
    card.dataset.coreExportId = item.id;
    card.disabled =
      engineUnsupported || !options.canExportBuilt;

    const cardTop = document.createElement("div");
    cardTop.className = "pm-export-core-top";
    const name = document.createElement("strong");
    name.textContent = copy ? tr(copy.titleZh, copy.titleEn) : tr(item.labelZh, item.label);
    const fmt = document.createElement("span");
    fmt.className = "pm-studio-pill";
    fmt.textContent = item.format === "url_qr" ? tr("QR / 链接", "QR / Link") : item.format.toUpperCase();
    cardTop.append(name, fmt);

    const desc = document.createElement("span");
    desc.className = "pm-export-core-desc";
    desc.textContent = engineUnsupported
      ? tr(item.unsupportedEngineNotice ?? "当前引擎暂不支持此出口", "Not supported for this engine")
      : copy ? tr(copy.subtitleZh, copy.subtitleEn) : item.label;

    const cta = document.createElement("span");
    cta.className = "pm-export-core-cta";
    cta.textContent = engineUnsupported ? tr("不适用", "N/A") : copy ? tr(copy.ctaZh, copy.ctaEn) : tr("导出", "Export");

    card.append(cardTop, desc, cta);
    card.addEventListener("click", () => options.onTriggerCoreTarget(item.id));
    coreGrid.appendChild(card);
  }

  coreSection.append(coreHead, coreGrid);
  container.appendChild(coreSection);

  // Default COLLAPSED advanced extensions & scaffolds section (ADR-006)
  const details = document.createElement("details");
  details.className = "pm-export-adv-details";
  details.id = "export-extensions-details";
  details.dataset.exportGroup = "advanced_extensions";
  details.open = wasOpen;

  const summary = document.createElement("summary");
  summary.className = "pm-export-adv-summary";
  const sumLabel = document.createElement("span");
  sumLabel.textContent = tr("高级扩展与脚手架（实验）", "Advanced Extensions & Scaffolds (Experimental)");
  const sumCount = document.createElement("span");
  sumCount.className = "pm-studio-pill";
  const { playableAds, platformScaffolds, desktopScaffolds } = grouped.advancedExtensions;
  sumCount.textContent = [
    tr(`${playableAds.length} 广告`, `${playableAds.length} Ads`),
    tr(`${platformScaffolds.length} 平台`, `${platformScaffolds.length} Platforms`),
    tr(`${desktopScaffolds.length} 桌面`, `${desktopScaffolds.length} Desktop`),
  ].join(" · ");
  summary.append(sumLabel, sumCount);
  details.appendChild(summary);

  const advBody = document.createElement("div");
  advBody.className = "pm-export-adv-body";

  const renderSubGroup = (
    heading: string,
    items: readonly QuarantinedExportProfileItem[],
    isScaffoldGroup: boolean,
  ) => {
    const groupEl = document.createElement("div");
    groupEl.className = "pm-export-adv-subgroup";
    const h = document.createElement("div");
    h.className = "pm-export-adv-subhead";
    h.textContent = heading;
    groupEl.appendChild(h);

    const list = document.createElement("div");
    list.className = "pm-export-adv-chips";
    for (const prof of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-export-ext-chip${options.selectedExtensionId === prof.id ? " is-selected" : ""}`;
      btn.dataset.extensionTargetId = prof.id;
      btn.dataset.maturity = prof.maturity;
      const unsupported = Boolean(options.engineId && !prof.supportedEngines.includes(options.engineId));
      btn.disabled = unsupported || !options.canExportBuilt;
      btn.title = unsupported ? tr("当前引擎不支持此扩展", "Not supported for this engine") : prof.quarantineReason ?? prof.label;

      const labelSpan = document.createElement("span");
      labelSpan.textContent = prof.label;
      btn.appendChild(labelSpan);

      if (isScaffoldGroup || prof.maturity === "scaffold" || prof.outputKind === "scaffold") {
        const tag = document.createElement("span");
        tag.className = "pm-scaffold-tag";
        tag.textContent = tr("脚手架", "Scaffold");
        btn.appendChild(tag);
      }

      btn.addEventListener("click", () => options.onSelectExtensionTarget(prof.id));
      list.appendChild(btn);
    }
    groupEl.appendChild(list);
    advBody.appendChild(groupEl);
  };

  renderSubGroup(
    tr(`试玩广告网络扩展（${grouped.advancedExtensions.playableAds.length} 项）`, `Playable Ad Networks (${grouped.advancedExtensions.playableAds.length})`),
    grouped.advancedExtensions.playableAds,
    false,
  );
  renderSubGroup(
    tr(
      `小游戏与平台脚手架（${grouped.advancedExtensions.platformScaffolds.length} 项 · 上架前需真机与平台 SDK 适配）`,
      `Mini-Game & Platform Scaffolds (${grouped.advancedExtensions.platformScaffolds.length} · Requires device & platform SDK adaptation)`,
    ),
    grouped.advancedExtensions.platformScaffolds,
    true,
  );
  if (grouped.advancedExtensions.desktopScaffolds.length > 0) {
    renderSubGroup(
      tr(`桌面离线启动脚手架（${grouped.advancedExtensions.desktopScaffolds.length} 项）`, `Desktop Offline Scaffolds (${grouped.advancedExtensions.desktopScaffolds.length})`),
      grouped.advancedExtensions.desktopScaffolds,
      true,
    );
  }

  details.appendChild(advBody);
  container.appendChild(details);
}
