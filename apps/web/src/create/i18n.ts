export type StudioLocale = "en-US" | "zh-CN";

// Dynamic model and billing identifiers come from the server, outside the fixed message keys.
export const effortLabels: Readonly<Record<string, string>> = {
  low: "低", medium: "中", high: "高", xhigh: "极高", minimal: "最低", max: "最高",
};
export const providerLabels: Readonly<Record<string, string>> = {
  auto: "从已开通的模型中选择",
  gemini: "多模态设计与场景调整",
  deepseek: "快速调整玩法",
  codex: "玩法编程与物理模拟",
  claude: "剧情与系统设计",
};
export const usageLabels: Readonly<Record<string, string>> = {
  tokens: "文字", credits: "额度", image: "图像", model3d: "模型", music: "音乐", sfx: "音效", speech: "语音",
};

export const CREATE_EN_MESSAGES = {
  "stage.confirmRepair": "Repair and retest v{rev}",
  "draft.lookup": "Check status",
  "draft.lookupOnly": "The original text was not saved because it may contain a secret. Check the request or start a new one.",
  "draft.sensitive": "Text that looks like a secret is excluded from saved drafts.",
  "draft.checking": "Checking your previous request…",
  "draft.uncertain": "The last request may have reached us. Retry to check it first.",
  "draft.questionChanged": "The question changed. Review the latest request and edit your draft before sending.",
  "draft.retry": "Check and retry",
  "draft.retryCopy": "Check and retry copy",
  "draft.replay": "Check and retry original",
  "draft.separate": "Start separately instead",
  "draft.edit": "Use a new request",
  "draft.template": "Template · {title}",
  "draft.clear": "Clear template",
  "draft.source": "Template unavailable. Choose another.",
  "draft.model": "Your model or effort is unavailable. Choose again before sending.",
  "draft.conflict": "This version changed. Refresh the project and check your draft.",
  "draft.stale": "Draft expired or changed elsewhere. Copy your text before reloading.",
  "app.name": "VoxaGame",
  "app.unavailable": "Create is unavailable",
  "nav.playFeed": "Play Feed",
  "nav.publish": "Publish",
  "nav.share": "Share",
  "nav.published": "Published",
  "nav.localeSwitch": "Switch language",
  "title.placeholder": "Untitled Game",
  "title.editHint": "Click to rename",
  "revision.original": "Original v{rev}",
  "revision.draft": "Draft v{rev}",
  "revision.best": "Active · v{rev}",
  "revision.preview": "Preview {build}",
  "revision.published": "Published {release}",
  "revision.unborn": "New workspace",
  "entry.headline": "Describe a game in one sentence",
  "entry.subhead": "Start immediately from a blank canvas, an official template, or an authorized remix.",
  "entry.engine2d": "2D",
  "entry.engine3d": "3D",
  "entry.startButton": "Start creating",
  "entry.templatesHeading": "Official Templates",
  "entry.useTemplate": "Start from template",
  "remix.bannerTitle": "Remix Source",
  "remix.attribution": "From {title} by {author}",
  "remix.attributionAnonymous": "From {title}",
  "remix.readOnlyHint": "Viewing source metadata only. Nothing is forked or billed until you start.",
  "remix.startCopy": "Copy only",
  "remix.startingCopy": "Creating your editable copy...",
  "remix.forkedReady": "Copy created. You can draft your next edit while it builds.",
  "remix.unavailable": "This release does not allow editable remixing.",
  "remix.tryStarter": "Use starter prompt",
  "composer.placeholder": "Describe any rule, visual, level, or code change...",
  "composer.send": "Send",
  "composer.sending": "Building...",
  "model.selectorLabel": "Model",
  "model.pinned": "Pinned",
  "model.auto": "Auto",
  "model.effortLabel": "Effort",
  "model.unavailableTitle": "Selected model unavailable",
  "progress.running": "Creating your game",
  "progress.queued": "Waiting to start",
  "progress.building": "Building your game",
  "progress.testing": "Testing your game",
  "progress.review": "Reviewing visuals",
  "stage.draftPreview": "Draft preview · v{rev}",
  "progress.media": "Creating game assets",
  "progress.decision": "Waiting for your answer",
  "progress.reconciliation": "Paused while we verify model usage",
  "progress.waiting": "Creation paused",
  "progress.failed": "Creation stopped",
  "progress.cancelled": "Creation cancelled",
  "progress.succeeded": "Update complete",
  "progress.reconnecting": "Reconnecting stream...",
  "progress.cancel": "Stop",
  "progress.usageLabel": "Usage",
  "logs.toggleShow": "Technical details ({count})",
  "logs.toggleHide": "Hide technical details",
  "logs.empty": "No technical events recorded yet.",
  "stage.emptyTitle": "Interactive Stage",
  "stage.emptySubhead": "Your game will appear here when the preview is ready.",
  "stage.playingLabel": "Playing",
  "stage.pausedLabel": "Paused",
  "stage.pausePlay": "Pause",
  "stage.resumePlay": "Play",
  "stage.pendingReady": "New version · v{rev} is ready",
  "stage.pendingSubhead": "Current run stays uninterrupted until you switch.",
  "stage.switchNow": "Switch to v{rev}",
  "stage.compareNow": "Compare",
  "stage.diagnosticsPausedInput": "Diagnostics paused while playing",
  "stage.diagnosticsPausedHidden": "Diagnostics paused in background",
  "compare.title": "Before & After Replay",
  "compare.meta": "Seed {seed} · Action {action} · {width}x{height}",
  "compare.baseline": "Active · v{rev}",
  "compare.candidate": "New version · v{rev}",
  "compare.keepCandidate": "Use v{rev}",
  "compare.keepBest": "Restore v{rev}",
  "compare.close": "Close",
  "compare.verdict.improved": "Verified improvement",
  "compare.verdict.regressed": "The previous version works better",
  "compare.verdict.tied": "Both versions performed equally well",
  "compare.verdict.inconclusive": "These versions are hard to compare",
  "compare.verdict.missing_evidence": "More playtime is needed to compare these versions",
  "publish.title": "Publish & Share",
  "publish.description": "Publish this version to share a play link or enter the Play Feed.",
  "publish.action": "Publish v{rev}",
  "publish.shareLink": "Share link",
  "publish.copy": "Copy link",
  "publish.copied": "Copied",
  "publish.copyFailed": "Select link to copy",
  "home.loginTitle": "Sign in to VoxaGame",
  "compare.frameCount": "{count} frames",
  "nav.otherLanguage": "中文",
  "publish.openFeed": "Enter Play Feed",
  "publish.noRevision": "Build a playable version before publishing.",
  "home.prompt": "Describe the game you want to play\u2026",
  "home.projects": "My projects",
  "home.new": "New game",
  "home.toggle": "Toggle projects",
  "home.archive": "Archive",
  "home.confirm": "Archive \u201c{title}\u201d? This stops any active task and removes it from your projects.",
  "home.cancel": "Cancel",
  "home.empty": "Your games will appear here.",
  "home.signIn": "Sign in to continue",
  "home.signInHint": "Your draft will stay here. You can review it before starting.",
  "home.loading": "Loading projects\u2026",
  "home.offline": "Could not load your projects.",
  "home.retry": "Retry",
  "home.more": "Load more",
  "home.now": "Just now",
  "home.history": "History",
  "home.chat": "Chat",
  "home.play": "Preview",
  "home.latest": "Latest",
  "home.earlier": "Earlier messages",
  "home.conflict":
    "Name changed elsewhere to \u201c{title}\u201d. Your draft is preserved. Press Enter to save again.",
  "home.saving": "Saving name\u2026",
  "home.invalid": "Use a valid name of up to 80 characters.",
  "home.error": "Could not complete this action. Please try again.",
  "home.access": "This project is no longer available.",
  "home.recover": "Reconnect",
  "home.create": "Create",
  "home.community": "Discover",
  "stage.restart": "Restart",
  "stage.full": "Full screen",
  "stage.wait": "No first frame received. Check the connection or restart.",
  "stage.unsupported": "This build does not support pause.",
  "stage.noPair": "No previous playable version yet.",
  "stage.before": "Before",
  "stage.after": "After",
  "stage.restore": "Restore v{rev}",
  "stage.fix": "Fix It",
  "stage.cost": "Standard model usage charges apply.",
  "stage.issue": "This version ran into a problem.",
  "stage.files": "View changed files ({count})",
  "stage.more": "and {count} more files",
  "stage.details": "Technical details",
  "stage.created": "Project created.",
  "stage.private": "A request with sensitive details was hidden.",
  "stage.changed": "Updated {count} files for v{rev}.",
  "stage.changedOne": "Updated 1 file for v{rev}.",
  "stage.suggestion": "Suggestion",
  "stage.complete": "Update complete.",
  "stage.passed": "Startup check passed for v{rev}.",
  "stage.failed": "Could not verify this version.",
  "stage.repairing": "Requested a fix.",
  "stage.published": "Published v{rev}.",
  "publish.construct": "Build formal v{rev}",
  "publish.cover": "Choose another cover",
  "publish.capturing": "Capturing preview\u2026",
  "publish.manual": "Choose a still image for the cover.",
  "publish.check": "Checking this version\u2026",
  "publish.build": "Building this version\u2026",
  "publish.shareOnly": "Published as an unlisted link. Players choose when to launch.",
  "publish.review": "Review is pending. Resume publication to check again.",
  "publish.pending": "Published. Not yet in the Play feed.",
  "publish.eligible": "Eligible for the Play feed",
  "publish.conflict": "The target changed. Reopen Publish and check the version.",
  "publish.resume": "Resume publication",
  "publish.target": "Preview v{live} \u00b7 Active {best} \u00b7 Publish v{rev}",
  "publish.failed": "Could not publish. Check this version and try again.",
  "publish.budget": "Insufficient credits.",
  "publish.remix": "Allow remixing",
  "publish.retry": "Try again",
  "publish.blocked": "Published. This version is not eligible for the Play feed.",
} as const;

export type CreateMessageKey = keyof typeof CREATE_EN_MESSAGES;
export type CreateMessageBundle = Partial<Record<CreateMessageKey, string>>;

const CREATE_ZH_MESSAGES: Record<CreateMessageKey, string> = {
  "stage.confirmRepair": "确认修复并重测 v{rev}",
  "draft.lookup": "核对提交状态",
  "draft.lookupOnly": "上次输入疑似含密钥，未保存原文。可核对提交状态，或另发新请求。",
  "draft.sensitive": "疑似含密钥的内容不会保存在草稿中。",
  "draft.checking": "正在核对上次请求…",
  "draft.uncertain": "上次请求可能已保存。重试会先核对原请求。",
  "draft.questionChanged": "原问题已结束。请核对最新内容，修改草稿后再发送。",
  "draft.retry": "核对并重试",
  "draft.retryCopy": "核对并重试复制",
  "draft.replay": "核对并重试原请求",
  "draft.separate": "改为另建一份",
  "draft.edit": "改用新请求",
  "draft.template": "模板 · {title}",
  "draft.clear": "取消选择",
  "draft.source": "此模板已不可用，请重新选择。",
  "draft.model": "原模型或推理档位不可用，请重新选择后再发送。",
  "draft.conflict": "项目版本已变化，请重新打开项目并核对草稿。",
  "draft.stale": "草稿已过期或在其他标签页更改，请先复制当前内容再刷新。",
  "app.name": "VoxaGame",
  "app.unavailable": "暂时无法创作",
  "nav.playFeed": "刷游戏",
  "nav.publish": "发布",
  "nav.share": "分享",
  "nav.published": "已发布",
  "nav.localeSwitch": "切换语言",
  "title.placeholder": "未命名游戏",
  "title.editHint": "点击修改游戏名称",
  "revision.original": "原版 v{rev}",
  "revision.draft": "草稿 v{rev}",
  "revision.best": "当前版本 · v{rev}",
  "revision.preview": "预览 {build}",
  "revision.published": "已发布 {release}",
  "revision.unborn": "新项目",
  "entry.headline": "一句话，做出可玩的游戏",
  "entry.subhead": "从一句描述、官方模板或授权改编开始",
  "entry.engine2d": "2D",
  "entry.engine3d": "3D",
  "entry.startButton": "开始创作",
  "entry.templatesHeading": "官方旗舰模板",
  "entry.useTemplate": "从模板开始",
  "remix.bannerTitle": "改编来源",
  "remix.attribution": "《{title}》 · {author}",
  "remix.attributionAnonymous": "改编自《{title}》",
  "remix.readOnlyHint": "仅查看来源，确认开始后才会创建副本。",
  "remix.startCopy": "仅复制",
  "remix.startingCopy": "正在创建副本…",
  "remix.forkedReady": "副本已创建，可以先写下下一步的改动。",
  "remix.unavailable": "该作品暂不支持改编。",
  "remix.tryStarter": "试试这个想法",
  "composer.placeholder": "继续描述你想改的玩法、画面或手感…",
  "composer.send": "发送",
  "composer.sending": "创作中…",
  "model.selectorLabel": "模型",
  "model.pinned": "已指定",
  "model.auto": "自动选择",
  "model.effortLabel": "推理强度",
  "model.unavailableTitle": "暂不可用",
  "progress.running": "正在创作游戏",
  "progress.queued": "正在排队",
  "progress.building": "正在构建游戏",
  "progress.testing": "正在检查游戏",
  "progress.review": "画面评估中",
  "stage.draftPreview": "草稿预览 · v{rev}",
  "progress.media": "正在制作游戏素材",
  "progress.decision": "等待你的回答",
  "progress.reconciliation": "正在核对模型用量",
  "progress.waiting": "创作已暂停",
  "progress.failed": "创作已停止",
  "progress.cancelled": "创作已取消",
  "progress.succeeded": "更新已完成",
  "progress.reconnecting": "正在恢复连接…",
  "progress.cancel": "停止",
  "progress.usageLabel": "用量",
  "logs.toggleShow": "技术细节（{count}）",
  "logs.toggleHide": "收起技术细节",
  "logs.empty": "暂无技术记录。",
  "stage.emptyTitle": "试玩舞台",
  "stage.emptySubhead": "首个预览准备好后会在这里显示",
  "stage.playingLabel": "正在试玩",
  "stage.pausedLabel": "已暂停",
  "stage.pausePlay": "暂停",
  "stage.resumePlay": "继续",
  "stage.pendingReady": "新版本 v{rev} 已就绪",
  "stage.pendingSubhead": "本局不会中断，随时可以切换。",
  "stage.switchNow": "切到 v{rev}",
  "stage.compareNow": "前后对比",
  "stage.diagnosticsPausedInput": "试玩中，已暂停诊断",
  "stage.diagnosticsPausedHidden": "后台已暂停诊断",
  "compare.title": "对比回放",
  "compare.meta": "种子 {seed} · 动作 {action} · {width}×{height}",
  "compare.baseline": "原版 v{rev}",
  "compare.candidate": "新版预览 · v{rev}",
  "compare.keepCandidate": "采用 v{rev}",
  "compare.keepBest": "恢复 v{rev}",
  "compare.close": "关闭",
  "compare.verdict.improved": "已验证改进",
  "compare.verdict.regressed": "效果回退，建议保留原版",
  "compare.verdict.tied": "效果相当",
  "compare.verdict.inconclusive": "无法直接比较，建议保留原版",
  "compare.verdict.missing_evidence": "证据不完整，建议保留原版",
  "publish.title": "发布游戏",
  "publish.description": "检查通过后，你会获得一个公开的试玩链接。",
  "publish.action": "发布 v{rev}",
  "publish.shareLink": "分享链接",
  "publish.copy": "复制链接",
  "publish.copied": "已复制",
  "publish.copyFailed": "请选中链接复制",
  "home.loginTitle": "登录 VoxaGame",
  "compare.frameCount": "{count} 帧",
  "nav.otherLanguage": "EN",
  "publish.openFeed": "进入试玩流",
  "publish.noRevision": "请先选择已构建的正式版本。",
  "home.prompt": "描述你想做的游戏，例如：做一个可以氮气加速的 3D 霓虹漂移赛车…",
  "home.projects": "我的项目",
  "home.new": "新建游戏",
  "home.toggle": "展开或收起项目",
  "home.archive": "归档",
  "home.confirm": "归档《{title}》？正在进行的任务会停止，项目将移出列表。",
  "home.cancel": "取消",
  "home.empty": "创作的游戏会显示在这里",
  "home.signIn": "登录后继续创作",
  "home.signInHint": "已保留本次输入，登录后可确认再开始。",
  "home.loading": "正在读取项目…",
  "home.offline": "暂时无法读取项目。",
  "home.retry": "重试",
  "home.more": "查看更多",
  "home.now": "刚刚",
  "home.history": "历史版本",
  "home.chat": "对话",
  "home.play": "试玩",
  "home.latest": "回到最新",
  "home.earlier": "查看更早的消息",
  "home.conflict": "名称已改为「{title}」。本地输入已保留，按回车可重新保存。",
  "home.saving": "正在保存名称…",
  "home.invalid": "请输入有效名称，最多 80 个字符。",
  "home.error": "操作未完成，请稍后重试。",
  "home.access": "该项目已归档或无权访问。",
  "home.recover": "重新连接",
  "home.create": "创作",
  "home.community": "发现社区",
  "stage.restart": "重开",
  "stage.full": "全屏",
  "stage.wait": "尚未收到首帧，请检查连接或重开。",
  "stage.unsupported": "这个版本暂不支持暂停。",
  "stage.noPair": "暂无可对比的旧版本。",
  "stage.before": "原版",
  "stage.after": "新版",
  "stage.restore": "恢复 v{rev}",
  "stage.fix": "一键 AI 修复",
  "stage.cost": "将按正常模型用量计费。",
  "stage.issue": "这一版遇到了问题。",
  "stage.files": "查看修改文件（{count}）",
  "stage.more": "另有 {count} 个文件",
  "stage.details": "技术细节",
  "stage.created": "项目已创建。",
  "stage.private": "已隐藏含敏感信息的请求。",
  "stage.changed": "已更新 {count} 个文件（v{rev}）",
  "stage.changedOne": "已更新 1 个文件（v{rev}）",
  "stage.suggestion": "改进建议",
  "stage.complete": "已完成更新。",
  "stage.passed": "v{rev} 已通过启动检查。",
  "stage.failed": "暂时无法验证这一版。",
  "stage.repairing": "已提交修复请求。",
  "stage.published": "已发布 v{rev}。",
  "publish.construct": "构建正式版本 v{rev}",
  "publish.cover": "手动选择封面",
  "publish.capturing": "正在截取画面…",
  "publish.manual": "请选择一张图片作为封面。",
  "publish.check": "正在检查这个版本…",
  "publish.build": "正在构建这个版本…",
  "publish.pending": "已发布，尚未进入试玩流。",
  "publish.eligible": "已获得试玩流资格",
  "publish.conflict": "目标已变更，请重新打开发布面板确认版本。",
  "publish.shareOnly": "已发布为非公开链接，访问者点击后即可试玩。",
  "publish.review": "作品待审核，请稍后继续发布。",
  "publish.resume": "继续发布",
  "publish.target": "试玩 v{live} · 当前版本 {best} · 发布 v{rev}",
  "publish.failed": "未能发布，请检查版本后重试。",
  "publish.budget": "额度不足，请先补充额度。",
  "publish.remix": "允许改编",
  "publish.retry": "重新检查",
  "publish.blocked": "已发布，这一版暂不符合试玩流要求。",
};

const customBundles: Record<StudioLocale, CreateMessageBundle> = {
  "en-US": {},
  "zh-CN": {},
};

export function normalizeStudioLocale(raw?: string | null): StudioLocale {
  return raw && /^en\b/i.test(raw.trim()) ? "en-US" : "zh-CN";
}

export function resolveCreateLocale(opts?: {
  readonly explicitLocale?: string | null;
  readonly url?: URL;
  readonly documentLang?: string | null;
  readonly cookie?: string;
  readonly languages?: readonly string[];
  readonly navigatorLanguage?: string | null;
}): StudioLocale {
  const fromParam = opts?.url?.searchParams.get("lang");
  const saved = opts?.cookie?.match(/(?:^|;\s*)vg_lang=(zh-CN|en-US)(?:;|$)/)?.[1];
  for (const choice of [opts?.explicitLocale, fromParam, saved]) {
    if (choice && /^(zh|en)(-[a-z0-9]+)*$/i.test(choice)) return normalizeStudioLocale(choice);
  }
  return "zh-CN";
}

/**
 * Registers runtime translation overrides for bilingual zh-CN / en-US deployments
 * without requiring hardcoded non-English strings inside repository source files.
 */
export function registerCreateLocaleMessages(locale: StudioLocale, bundle: CreateMessageBundle): void {
  customBundles[locale] = { ...customBundles[locale], ...bundle };
}

export function clearRegisteredCreateLocaleMessages(locale?: StudioLocale): void {
  if (locale) {
    customBundles[locale] = {};
    return;
  }
  customBundles["en-US"] = {};
  customBundles["zh-CN"] = {};
}

export interface CreateTranslator {
  readonly locale: StudioLocale;
  t(key: CreateMessageKey, params?: Readonly<Record<string, string | number>>): string;
  formatNumber(value: number): string;
}

export function createCreateTranslator(
  locale: StudioLocale,
  overrides?: Readonly<Partial<Record<StudioLocale, CreateMessageBundle>>>,
): CreateTranslator {
  const numberFormatter = new Intl.NumberFormat(locale);
  return {
    locale,
    t(key, params) {
      if (key === "stage.changed" && Number(params?.count) === 1) key = "stage.changedOne";
      const template =
        overrides?.[locale]?.[key] ??
        customBundles[locale][key] ??
        (locale === "zh-CN" ? CREATE_ZH_MESSAGES : CREATE_EN_MESSAGES)[key];
      if (!params) return template;
      return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
        if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
        return String(params[name]);
      });
    },
    formatNumber(value) {
      return numberFormatter.format(value);
    },
  };
}

/**
 * IME composition safety guard for CJK and bilingual composer input.
 */
export function shouldSubmitCreateComposerKeydown(ev: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly imeComposing?: boolean;
}): boolean {
  if (ev.key !== "Enter" || ev.shiftKey) return false;
  if (ev.isComposing || ev.imeComposing || ev.keyCode === 229) return false;
  return true;
}
