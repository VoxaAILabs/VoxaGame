import type {
  EditCommandTarget,
  EditPatchValue,
  FixedVersionSharePayload,
  PlaytestFeedbackCategory,
  ShareDistributionChannel,
  TargetDeviceProfileId,
} from "@pressmake/protocol";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type {
  FeedbackEditableTargetHintItem,
  ImportShareFeedbackResponse,
  PressMakeDesktopBridge,
  StoredShareFeedbackEntry,
  StudioProjectSnapshot,
} from "../types.js";
import { tr } from "../i18n/runtime-locale.js";

const FEEDBACK_CATEGORY_LABELS: Readonly<Record<PlaytestFeedbackCategory, readonly [string, string]>> = {
  too_hard: ["难度偏高", "Too Hard"],
  camera_blocked: ["镜头遮挡", "Camera Blocked"],
  feel_issue: ["手感问题", "Feel Issue"],
  visual_note: ["视觉建议", "Visual Note"],
  bug: ["运行缺陷", "Runtime Bug"],
};

const DEVICE_LABELS: Readonly<Record<TargetDeviceProfileId, readonly [string, string]>> = {
  desktop_baseline: ["桌面基线", "Desktop Baseline"],
  ios_safari_min: ["iOS Safari 真机", "iOS Safari Device"],
  android_chrome_min: ["Android Chrome 真机", "Android Chrome Device"],
};

function labelFeedbackCategory(cat: PlaytestFeedbackCategory): string {
  const pair = FEEDBACK_CATEGORY_LABELS[cat];
  return pair ? tr(pair[0], pair[1]) : cat;
}

function labelDevice(id: TargetDeviceProfileId): string {
  const pair = DEVICE_LABELS[id];
  return pair ? tr(pair[0], pair[1]) : id;
}

export interface LocateFeedbackTargetContext {
  readonly sceneId: string;
  readonly entityId: string | null;
  readonly bookmarkId: string;
  readonly bookmarkTick: number;
  readonly category: PlaytestFeedbackCategory;
  readonly note: string;
  readonly candidateEditableTargets: readonly FeedbackEditableTargetHintItem[];
}

export interface ShareFeedbackPanelOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<
    PressMakeDesktopBridge,
    "createStatefulShareBundle" | "importShareFeedback"
  >;
  readonly creatorSession: CreatorSessionClient;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly getShareRevision?: () => number | null;
  readonly onLocateFeedbackTarget?: (ctx: LocateFeedbackTargetContext) => void;
  readonly onQualificationDirty?: () => void;
  readonly copyText?: (text: string) => Promise<void> | void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

function encodeQrSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function targetFromHint(hint: FeedbackEditableTargetHintItem): EditCommandTarget {
  if (hint.kind === "param") {
    return { kind: "param", key: hint.key };
  }
  if (hint.kind === "camera") {
    return { kind: "camera", ...(hint.entityId ? { entityId: hint.entityId } : {}) };
  }
  if (hint.kind === "material" && hint.entityId) {
    return { kind: "material", entityId: hint.entityId };
  }
  return { kind: "entity_prop", entityId: hint.entityId ?? "main" };
}

export class ShareFeedbackPanel {
  private selectedChannel: ShareDistributionChannel = "lan_qr";
  private selectedDeviceProfile: TargetDeviceProfileId = "ios_safari_min";
  private activeShare: FixedVersionSharePayload | null = null;
  private feedbacks: StoredShareFeedbackEntry[] = [];
  private candidateHintsByFeedbackId = new Map<string, readonly FeedbackEditableTargetHintItem[]>();
  private draftFeedbackJson = "";
  private shareBusy = false;
  private generation = 0;
  private activeShareRevision: number | null = null;
  private importBusy = false;
  private shareError = "";
  private importError = "";
  private importSuccess = "";

  constructor(private readonly opts: ShareFeedbackPanelOptions) {}

  getActiveShare(): FixedVersionSharePayload | null {
    return this.activeShare;
  }

  getFeedbacks(): readonly StoredShareFeedbackEntry[] {
    return this.feedbacks;
  }

  reset(): void {
    this.generation += 1;
    this.shareBusy = false;
    this.importBusy = false;
    this.selectedChannel = "lan_qr";
    this.activeShareRevision = null;
    this.activeShare = null;
    this.feedbacks = [];
    this.candidateHintsByFeedbackId.clear();
    this.draftFeedbackJson = "";
    this.shareError = "";
    this.importError = "";
    this.importSuccess = "";
    this.render();
  }

  private shareRevision(): number | null {
    return this.opts.getShareRevision
      ? this.opts.getShareRevision()
      : this.opts.getProjectSnapshot()?.pointers.previewRev ?? null;
  }

  async generateShareBundle(channel = this.selectedChannel): Promise<FixedVersionSharePayload | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    const revision = this.shareRevision();
    if (!projectSnap || !revision || this.shareBusy || this.importBusy) return null;
    const generation = this.generation;
    const currentSession = () => generation === this.generation &&
      this.opts.getProjectSnapshot()?.projectSessionId === projectSnap.projectSessionId;
    const current = () => currentSession() && this.shareRevision() === revision;
    if (typeof this.opts.desktop.createStatefulShareBundle !== "function") {
      this.shareError = tr("当前运行环境暂未接入固定版本分享凭证通道", "Pinned-version share bundle is unavailable in this environment");
      this.render();
      return null;
    }

    this.selectedChannel = channel;
    this.activeShare = null;
    this.shareBusy = true;
    this.shareError = "";
    this.render();
    try {
      const res = await this.opts.desktop.createStatefulShareBundle({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        channel,
        revision,
        targetDeviceProfile: this.selectedDeviceProfile,
      });
      if (!current() || res.sharePayload.projectId !== projectSnap.project.projectId ||
          res.sharePayload.channel !== channel) return null;
      this.activeShare = res.sharePayload;
      this.activeShareRevision = revision;
      if (Array.isArray(res.existingFeedbacks)) {
        this.feedbacks = [...res.existingFeedbacks];
      }
      this.opts.showToast?.(
        res.sharePayload.channel === "lan_qr"
          ? tr("已生成局域网固定版本扫码凭证（免配置 · 仅限同 Wi-Fi）", "Generated LAN pinned-version QR receipt (zero-config · same Wi-Fi)")
          : tr("已生成公网固定版本分享凭证", "Generated public pinned-version share receipt"),
        2600,
      );
      this.render();
      return res.sharePayload;
    } catch (err) {
      if (current()) this.shareError = err instanceof Error ? err.message : String(err);
      return null;
    } finally {
      if (currentSession()) {
        this.shareBusy = false;
        this.render();
      }
    }
  }

  async importFeedbackText(rawText?: string): Promise<ImportShareFeedbackResponse | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    const payloadText = (rawText ?? this.draftFeedbackJson).trim();
    if (!projectSnap || this.importBusy || this.shareBusy) return null;
    const generation = this.generation;
    const current = () => generation === this.generation &&
      this.opts.getProjectSnapshot()?.projectSessionId === projectSnap.projectSessionId;
    if (!payloadText) {
      this.importError = tr("请先粘贴玩家提交的带状态反馈 JSON。", "Paste the player's stateful feedback JSON first.");
      this.render();
      return null;
    }
    if (typeof this.opts.desktop.importShareFeedback !== "function") {
      this.importError = tr("当前运行环境暂未接入玩家反馈回流通道", "Player feedback import is unavailable in this environment");
      this.render();
      return null;
    }

    this.importBusy = true;
    this.importError = "";
    this.importSuccess = "";
    this.render();
    try {
      const res = await this.opts.desktop.importShareFeedback({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        feedback: payloadText,
      });
      if (!current()) return null;
      if (res.shareBindingStatus !== "matched_registered_share") {
        throw new Error(tr("反馈的分享凭证未在当前项目登记。", "Feedback share receipt is not registered with this project."));
      }
      this.feedbacks = [...res.allFeedbacks];
      this.candidateHintsByFeedbackId.set(
        res.stored.feedback.feedbackId,
        res.candidateEditableTargets,
      );
      this.draftFeedbackJson = "";
      this.importSuccess = tr(
        `已回流反馈「${labelFeedbackCategory(res.stored.feedback.category)}」· 场景 ${res.focusedSceneId}${res.focusedEntityId ? ` · 对象 ${res.focusedEntityId}` : ""} · 书签 ${res.bookmarkId}`,
        `Imported "${labelFeedbackCategory(res.stored.feedback.category)}" · Scene ${res.focusedSceneId}${res.focusedEntityId ? ` · Object ${res.focusedEntityId}` : ""} · Bookmark ${res.bookmarkId}`,
      );
      this.opts.onQualificationDirty?.();
      this.opts.showToast?.(tr("已导入玩家带状态反馈，可一键定位对象发起修复", "Imported stateful feedback — click Locate to inspect and fix"), 2600);
      this.render();
      return res;
    } catch (err) {
      if (current()) this.importError = err instanceof Error ? err.message : String(err);
      return null;
    } finally {
      if (current()) {
        this.importBusy = false;
        this.render();
      }
    }
  }

  async applyTargetedFix(
    entry: StoredShareFeedbackEntry,
    hint: FeedbackEditableTargetHintItem,
    rawValue: string,
  ): Promise<boolean> {
    if (!this.opts.creatorSession.canEditLive() || !this.feedbacks.includes(entry) ||
        !this.candidateHintsByFeedbackId.get(entry.feedback.feedbackId)?.includes(hint)) return false;
    const generation = this.generation;
    const session = this.opts.creatorSession.getSnapshot();
    if (!session) return false;
    let parsedVal: EditPatchValue = rawValue.trim();
    if (parsedVal === "true") parsedVal = true;
    else if (parsedVal === "false") parsedVal = false;
    else if (parsedVal !== "" && Number.isFinite(Number(parsedVal))) {
      parsedVal = Number(parsedVal);
    }

    const outcome = await this.opts.creatorSession.dispatchEdit({
      target: targetFromHint(hint),
      patch: { [hint.key]: parsedVal },
      source: "inspector",
      applyPolicy: "live",
      projectSessionEpoch: session.projectSessionEpoch,
      expectedDocumentRevision: session.documentRevision,
      label: tr(`反馈修复(${entry.feedback.feedbackId.slice(0, 8)}): ${hint.label}`, `Feedback fix (${entry.feedback.feedbackId.slice(0, 8)}): ${hint.label}`),
    });
    if (generation !== this.generation ||
        this.opts.getProjectSnapshot()?.projectSessionId !== session.projectSessionId) return false;
    if (!outcome.ok) {
      this.opts.showToast?.(tr(`定向修复被拒绝：${outcome.reason ?? "未知原因"}`, `Targeted fix rejected: ${outcome.reason ?? "Unknown reason"}`), 2800);
      return false;
    }
    this.opts.showToast?.(
      tr(
        `已通过 EditCommand 修复 ${hint.label} = ${String(parsedVal)}（⌘Z 可撤销）`,
        `Applied EditCommand fix ${hint.label} = ${String(parsedVal)} (⌘Z to undo)`,
      ),
      2600,
    );
    return true;
  }

  render(): void {
    const root = this.opts.container;
    if (!root) return;
    const projectSnap = this.opts.getProjectSnapshot();
    root.replaceChildren();

    if (!projectSnap) {
      root.classList.add("hidden");
      return;
    }
    root.classList.remove("hidden");

    const head = document.createElement("div");
    head.className = "pm-ux-card-head";
    const title = document.createElement("h4");
    title.textContent = tr("真机扫码分享与带状态反馈回流", "Device QR Sharing & Stateful Feedback");
    const badge = document.createElement("span");
    badge.className = "pm-studio-pill";
    badge.textContent = tr("固定版本 · 可定位修复", "Pinned Version · Locatable Fixes");
    head.append(title, badge);
    root.appendChild(head);

    // 1. Fixed-Version Share Bundle Generator
    const shareBox = document.createElement("div");
    shareBox.className = "pm-share-bundle-box";

    const channelRow = document.createElement("div");
    channelRow.className = "pm-share-channel-row";
    channelRow.setAttribute("role", "radiogroup");
    channelRow.setAttribute("aria-label", tr("选择分享通道", "Select share channel"));

    const channels: Array<{ id: ShareDistributionChannel; title: string; note: string }> = [
      { id: "lan_qr", title: tr("局域网扫码 (LAN)", "LAN QR Code"), note: tr("免配置 · 仅限同 Wi-Fi", "Zero-config · Same Wi-Fi") },
      { id: "public_static", title: tr("公网静态托管", "Public Static Host"), note: tr("需先配置凭据并发布", "Requires host credentials & deploy") },
    ];
    for (const ch of channels) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.disabled = this.shareBusy;
      btn.className = `pm-share-channel-pill${this.selectedChannel === ch.id ? " is-active" : ""}`;
      btn.dataset.shareChannel = ch.id;
      btn.setAttribute("aria-pressed", String(this.selectedChannel === ch.id));
      const strong = document.createElement("strong");
      strong.textContent = ch.title;
      const small = document.createElement("span");
      small.textContent = ch.note;
      btn.append(strong, small);
      btn.addEventListener("click", () => {
        this.selectedChannel = ch.id;
        this.shareError = "";
        this.render();
      });
      channelRow.appendChild(btn);
    }

    const genControls = document.createElement("div");
    genControls.className = "pm-share-gen-controls";

    const devSelect = document.createElement("select");
    devSelect.className = "text-field pm-ux-select";
    devSelect.dataset.shareControl = "device-profile";
    for (const id of ["ios_safari_min", "android_chrome_min", "desktop_baseline"] as const) {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = labelDevice(id);
      if (id === this.selectedDeviceProfile) opt.selected = true;
      devSelect.appendChild(opt);
    }
    devSelect.addEventListener("change", () => {
      this.selectedDeviceProfile = devSelect.value as TargetDeviceProfileId;
    });

    const genBtn = document.createElement("button");
    genBtn.type = "button";
    genBtn.className = "primary-btn";
    genBtn.dataset.shareAction = "generate";
    genBtn.disabled = this.shareBusy || this.importBusy || !this.shareRevision();
    genBtn.textContent = this.shareBusy
      ? tr("生成中…", "Generating…")
      : this.selectedChannel === "lan_qr"
        ? tr("生成固定版本扫码凭证", "Generate Pinned QR Receipt")
        : tr("获取已发布版本的公网凭证", "Get Published Public Receipt");
    genBtn.addEventListener("click", () => {
      void this.generateShareBundle();
    });

    genControls.append(devSelect, genBtn);
    shareBox.append(channelRow, genControls);

    if (this.shareError) {
      const err = document.createElement("div");
      err.className = "pm-ux-alert is-warn";
      err.textContent = this.shareError;
      shareBox.appendChild(err);
    }

    if (this.activeShare && this.activeShareRevision === this.shareRevision()) {
      const s = this.activeShare;
      const card = document.createElement("div");
      card.className = "pm-share-receipt-card";
      card.dataset.shareId = s.shareId;
      card.dataset.channel = s.channel;

      const metaCol = document.createElement("div");
      metaCol.className = "pm-share-receipt-meta";
      const channelTag = document.createElement("span");
      channelTag.className = `pm-studio-pill ${s.channel === "lan_qr" ? "is-lan" : "is-public"}`;
      channelTag.textContent =
        s.channel === "lan_qr"
          ? tr("LAN 免配置 · 仅限同 Wi-Fi（非公网）", "LAN Zero-Config · Same Wi-Fi Only (Local)")
          : tr(`公网托管 (${s.hostingProvider}) · 已配置凭据`, `Public Host (${s.hostingProvider}) · Credentials Configured`);

      const chkLine = document.createElement("div");
      chkLine.className = "pm-share-receipt-kv";
      chkLine.textContent = tr(
        `检查点 ${s.shareCheckpointId} · 摘要 ${s.artifactDigest.slice(0, 12)}`,
        `Checkpoint ${s.shareCheckpointId} · Digest ${s.artifactDigest.slice(0, 12)}`,
      );

      const urlRow = document.createElement("div");
      urlRow.className = "pm-share-url-row";
      const urlInput = document.createElement("input");
      urlInput.type = "text";
      urlInput.readOnly = true;
      urlInput.className = "text-field pm-share-url-input";
      urlInput.value = s.shareUrl;
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "outline-btn";
      copyBtn.textContent = tr("复制链接", "Copy Link");
      copyBtn.disabled = !this.opts.copyText;
      copyBtn.addEventListener("click", () => {
        void Promise.resolve(this.opts.copyText?.(s.shareUrl)).then(
          () => this.opts.showToast?.(tr("已复制固定版本试玩链接", "Copied pinned-version playtest link"), 1800),
          () => this.opts.showToast?.(tr("复制链接失败", "Failed to copy link"), 1800),
        );
      });
      urlRow.append(urlInput, copyBtn);

      const notice = document.createElement("p");
      notice.className = "pm-studio-muted";
      notice.textContent = s.channel === "lan_qr"
        ? tr("同一局域网内试玩，关闭或替换预览后链接失效。", "Play on the same Wi-Fi network; link expires when preview closes or changes.")
        : tr("凭证记录已验收的部署版本。托管地址上的后续发布可能替换页面。", "Receipt pins the verified deploy; future deploys at the same URL may replace it.");
      const binding = document.createElement("button");
      binding.type = "button";
      binding.className = "outline-btn";
      binding.textContent = tr("复制反馈绑定信息", "Copy Feedback Binding");
      binding.disabled = !this.opts.copyText;
      binding.addEventListener("click", () => {
        const { shareId, shareCheckpointId, artifactDigest, targetDeviceProfile } = s;
        void Promise.resolve(this.opts.copyText?.(JSON.stringify({
          shareId, shareCheckpointId, artifactDigest, deviceProfile: targetDeviceProfile,
        }, null, 2))).then(
          () => this.opts.showToast?.(tr("已复制供反馈采集工具使用的版本凭证", "Copied version receipt for feedback capture"), 1800),
          () => this.opts.showToast?.(tr("复制反馈凭证失败", "Failed to copy feedback receipt"), 1800),
        );
      });

      metaCol.append(channelTag, chkLine, urlRow, notice, binding);
      card.appendChild(metaCol);

      if (s.qrSvg) {
        const qrImg = document.createElement("img");
        qrImg.className = "pm-share-qr-thumb";
        qrImg.src = encodeQrSvgDataUrl(s.qrSvg);
        qrImg.alt = tr("固定版本扫码试玩二维码", "Pinned-version QR code");
        card.appendChild(qrImg);
      }

      shareBox.appendChild(card);
    }

    root.appendChild(shareBox);

    // 2. Stateful Player Feedback Reflow
    const fbBox = document.createElement("div");
    fbBox.className = "pm-feedback-import-box";

    const fbLabel = document.createElement("label");
    fbLabel.className = "pm-ux-field";
    const fbTitle = document.createElement("span");
    fbTitle.textContent = tr("导入外部采集的玩家反馈（须匹配此项目登记的分享凭证）", "Import external player feedback (must match a registered share receipt)");
    const textarea = document.createElement("textarea");
    textarea.id = "inp-share-feedback-json";
    textarea.className = "text-field pm-feedback-textarea";
    textarea.rows = 3;
    textarea.placeholder = tr(
      '{"schemaVersion":1,"feedbackId":"fb-1","shareId":"...","sceneId":"main","entityId":"hero-kart","category":"feel_issue","note":"2号弯转向偏重",...}',
      '{"schemaVersion":1,"feedbackId":"fb-1","shareId":"...","sceneId":"main","entityId":"hero-kart","category":"feel_issue","note":"Turn 2 steering feels heavy",...}',
    );
    textarea.value = this.draftFeedbackJson;
    textarea.addEventListener("input", () => {
      this.draftFeedbackJson = textarea.value;
    });
    fbLabel.append(fbTitle, textarea);

    const fbActions = document.createElement("div");
    fbActions.className = "pm-feedback-import-actions";
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "primary-btn";
    importBtn.dataset.feedbackAction = "import";
    importBtn.disabled = this.importBusy;
    importBtn.textContent = this.importBusy ? tr("导入中…", "Importing…") : tr("导入反馈到 CreatorSession", "Import to CreatorSession");
    importBtn.addEventListener("click", () => {
      void this.importFeedbackText();
    });
    fbActions.appendChild(importBtn);

    fbBox.append(fbLabel, fbActions);

    if (this.importError) {
      const err = document.createElement("div");
      err.className = "pm-ux-alert is-fail";
      err.textContent = this.importError;
      fbBox.appendChild(err);
    }
    if (this.importSuccess) {
      const ok = document.createElement("div");
      ok.className = "pm-ux-alert is-pass";
      ok.textContent = this.importSuccess;
      fbBox.appendChild(ok);
    }

    // Imported feedback cards
    const list = document.createElement("div");
    list.className = "pm-feedback-list";
    for (const entry of this.feedbacks) {
      const fb = entry.feedback;
      const hints = this.candidateHintsByFeedbackId.get(fb.feedbackId) ?? [];

      const item = document.createElement("article");
      item.className = "pm-feedback-item";
      item.dataset.feedbackId = fb.feedbackId;
      item.dataset.feedbackCategory = fb.category;

      const itemTop = document.createElement("div");
      itemTop.className = "pm-feedback-item-top";
      const catTag = document.createElement("span");
      catTag.className = "pm-studio-pill pm-feedback-cat";
      catTag.textContent = labelFeedbackCategory(fb.category);

      const ctxMeta = document.createElement("span");
      ctxMeta.className = "pm-feedback-ctx";
      ctxMeta.textContent = [
        tr(`场景 ${fb.sceneId}`, `Scene ${fb.sceneId}`),
        fb.entityId ? tr(`对象 ${fb.entityId}`, `Object ${fb.entityId}`) : tr("全局场景", "Global Scene"),
        tr(`书签 ${fb.replayBookmark.bookmarkId} @t${fb.replayBookmark.tick}`, `Bookmark ${fb.replayBookmark.bookmarkId} @t${fb.replayBookmark.tick}`),
        labelDevice(fb.deviceProfile),
      ].join(" · ");
      itemTop.append(catTag, ctxMeta);

      if (entry.telemetryEvaluation) {
        const tel = document.createElement("span");
        tel.className = "pm-qual-status-pill is-warn";
        tel.textContent = tr("玩家提供的遥测 · 待核验", "Player Telemetry · Unverified");
        itemTop.appendChild(tel);
      }

      const noteEl = document.createElement("p");
      noteEl.className = "pm-feedback-note";
      noteEl.textContent = fb.note;

      const btnRow = document.createElement("div");
      btnRow.className = "pm-feedback-item-actions";

      const locateBtn = document.createElement("button");
      locateBtn.type = "button";
      locateBtn.className = "outline-btn";
      locateBtn.dataset.feedbackLocate = fb.feedbackId;
      locateBtn.textContent = fb.entityId
        ? tr(`定位对象 ${fb.entityId} 并打开检查器`, `Locate ${fb.entityId} & Open Inspector`)
        : tr("定位到对应场景与调参", "Locate Scene & Open Tuning");
      locateBtn.addEventListener("click", () => {
        if (!this.feedbacks.includes(entry) || !this.opts.creatorSession.canEditLive()) return;
        this.opts.onLocateFeedbackTarget?.({
          sceneId: fb.sceneId,
          entityId: fb.entityId ?? null,
          bookmarkId: fb.replayBookmark.bookmarkId,
          bookmarkTick: fb.replayBookmark.tick,
          category: fb.category,
          note: fb.note,
          candidateEditableTargets: hints,
        });
      });
      locateBtn.disabled = !this.opts.creatorSession.canEditLive();
      btnRow.appendChild(locateBtn);

      if (hints.length > 0) {
        const primaryHint = hints[0]!;
        const fixInput = document.createElement("input");
        fixInput.type = "text";
        fixInput.className = "text-field pm-feedback-fix-input";
        fixInput.placeholder = tr(`调整 ${primaryHint.label}`, `Adjust ${primaryHint.label}`);
        fixInput.dataset.feedbackFixInput = fb.feedbackId;

        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "primary-btn";
        fixBtn.dataset.feedbackQuickFix = fb.feedbackId;
        fixBtn.textContent = tr("定向 EditCommand 修复", "Apply Targeted Fix");
        fixBtn.disabled = !this.opts.creatorSession.canEditLive();
        fixBtn.addEventListener("click", () => {
          if (!fixInput.value.trim()) {
            fixInput.focus();
            return;
          }
          void this.applyTargetedFix(entry, primaryHint, fixInput.value);
        });
        btnRow.append(fixInput, fixBtn);
      }

      item.append(itemTop, noteEl, btnRow);
      list.appendChild(item);
    }

    fbBox.appendChild(list);
    root.appendChild(fbBox);
  }
}

export function createShareFeedbackPanel(
  options: ShareFeedbackPanelOptions,
): ShareFeedbackPanel {
  return new ShareFeedbackPanel(options);
}
