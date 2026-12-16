import { CLOUD_LIMITS } from "@pressmake/cloud-contract";
import { tr } from "../i18n/runtime-locale.js";
import { I18N_DICTIONARIES, type I18nKey, type I18nParams } from "../i18n.js";

export interface PublishErrorFormatOptions {
  readonly locale?: string | null | undefined;
  readonly fallback?: string | undefined;
}

// Error text may contain arbitrary paths, credentials and stacks after a familiar prefix.
// Match diagnostic patterns only to select fixed copy, never to authorize the input string.
const REASONS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [
    /creator (?:verification|revision|check|boot)|invalid boot observation|boot runner unavailable|publish target changed/i,
    "无法确认当前版本的启动状态，请检查游戏和封存文件后重试。",
    "Could not verify startup for this version. Check the game and sealed files, then try again.",
  ],
  [
    /^当前版本未通过自动试玩验收/,
    "当前版本未通过自动试玩验收，建议先修复并运行完整发布前检查后再分享。",
    "This version failed the playtest. Fix the issue and run the full pre-publish check before sharing.",
  ],
  [
    /^尚未记录当前版本的试玩验收证据/,
    "尚未记录当前版本的试玩验收证据，建议先运行一次完整发布前检查。",
    "No playtest verification recorded for this version yet. Run the full pre-publish check first.",
  ],
  [
    /shared_verification|signed shared browser verification|verification contract disappeared|Shared browser evidence missing/i,
    "当前版本缺少必需的签名浏览器验证，请重新运行发布前检查。",
    "This version is missing required signed browser verification. Run the pre-publish check again.",
  ],
  [
    /WebGPU backend (?:pending|gap)|Same-frame WebGPU|Missing same-frame WebGPU/i,
    "当前版本未通过 WebGPU 画面验证，请检查渲染设置后重试。",
    "This version did not pass WebGPU verification. Check the renderer setup and try again.",
  ],
  [
    /Lighting .*gap|realistic lighting/i,
    "当前版本的光照验证未通过，请调整场景光照后重试。",
    "Lighting verification did not pass for this version. Adjust scene lighting and try again.",
  ],
  [
    /Blender pipeline gap|External model gap/i,
    "当前版本缺少已验证的 3D 资源记录，请完成资源同步后重试。",
    "This version is missing verified 3D asset records. Finish syncing assets and try again.",
  ],
  [
    /Visual review frame verification failed|Visual assessment screenshot verification failed|UI craft screenshot verification failed|screenshot verification failed|Incomplete visual review frames|Inconsistent desktop and mobile visual capture|Missing visual review evidence|Missing distinct.*frames|Missing representative action frame|PNG.*(?:mismatch|dimensions)|Visual review frame SHA-256 mismatch|Visual review evidence manifest binding mismatch/i,
    "发布检查画面文件缺失或已损坏，请重新检查当前版本。",
    "Verification frames are missing or corrupted. Run the check again for this version.",
  ],
  [
    /touch(?: control)?|unresponsive|representative_action_replayed|mobile.*(?:tap|control|input)|input.*(?:did not|fail|unresponsive)|触控|按键|操作无响应/i,
    "移动端或操作交互未通过检查，请确认触控和按键响应正常后重试。",
    "Controls or touch input failed verification. Check touch and input responsiveness and try again.",
  ],
  [
    /boot_no_errors|pageError|page error|console error|uncaught|runtime crash|TypeError|ReferenceError|SyntaxError|PM_SHELL_(?:FRAME|RENDER)_ERROR|webgl.*(?:fail|lost|context)|canvas.*blank|黑屏|崩溃|未捕获异常|启动失败/i,
    "游戏运行时出现异常或未能正常启动，请修复后再试。",
    "The game encountered a runtime error or failed to start. Fix the issue and try again.",
  ],
  [
    /HERO_FRAMING_OFF|Scene craft audit|fighting-ui-v1|游戏界面未核验|游戏界面待调整|uiCraft|terminal.*(?:reachability|assertion|outcome)/i,
    "当前版本的画面或界面检查未通过，请调整后重新检查。",
    "Scene or UI verification did not pass for this version. Adjust the game and check again.",
  ],
  [
    /verifySealedArtifact|Artifact byte verification failed|Sealed artifact.*(?:corrupt|missing|mismatch|exceeds|escapes)|Source file integrity mismatch|Corrupted sealed\.json|\[MANIFEST_INVALID\]|\[STAGING_EXPIRED\]/i,
    "当前版本的构建文件已损坏或已过期，请重新保存版本后再试。",
    "Build files for this version are missing, corrupted, or expired. Save a new version and try again.",
  ],
  [
    /visualDeliveryStatus|legacy proxy verdict|visual-review-v2.*visual_passed|visual_passed.*formal|formal visual delivery|visual review v2 requires|Cannot claim visualDeliveryStatus="visual_passed"/i,
    "上次发布检查未完成，请重新检查当前版本。",
    "The previous check was incomplete. Run it again for this version.",
  ],
  [
    /requires full gameplay_verified ship verification|run full ship check first|missing evidence|playabilityStatus is "failed"|does not satisfy full ship gate|non-promotable|no trusted DB PlaytestPolicy|has no committed revision|evidence digest\/promotable\/verification mismatch/i,
    "当前版本尚未完成发布前检查，请重新检查后再发布。",
    "This version has not completed pre-publish verification yet. Run the check again before publishing.",
  ],
  [
    /ARTIFACT_DIGEST_MISMATCH|digest mismatch|Digest drifted|Artifact digest mismatch|Seed mismatch|Test suite version mismatch|Start scene mismatch|CAS conflict|REVISION_CONFLICT/i,
    "当前版本已发生变化，请刷新并重新检查后再发布。",
    "This version has changed. Refresh and re-verify before publishing.",
  ],
  [
    /Another turn .* is already in progress|currently locked by another running/i,
    "当前有另一项任务正在进行，请稍候完成后再试。",
    "Another task is currently in progress. Wait for it to finish and try again.",
  ],
  [
    /\[UNAUTHORIZED\]|\b401\b|token expired|sign in again/i,
    "登录状态已失效，请重新登录后再试。",
    "Your sign-in session expired. Please sign in again and retry.",
  ],
  [
    /\[FORBIDDEN\]|\b403\b/i,
    "当前账号无权执行此操作，请确认账号后重试。",
    "This account does not have permission for that action. Check your account and try again.",
  ],
  [
    /\[PROJECT_SLUG_CONFLICT\]|\[PROJECT_SLUG_INVALID\]/i,
    "该作品短链接不可用或已被占用，请更换后重试。",
    "This game URL slug is unavailable or invalid. Choose another and try again.",
  ],
  [
    /\[SECRET_CONTENT_BLOCKED\]/i,
    "检测到作品包中包含敏感凭据内容，请移除后再发布。",
    "Sensitive credential content was detected in the build. Remove it before publishing.",
  ],
  [
    /\[UNSUPPORTED_ENGINE\]|\[UNSUPPORTED_SERVING_PROFILE\]/i,
    "当前游戏引擎或运行格式暂不支持直接发布到云端，请改用离线导出。",
    "This game engine or format is not supported for direct cloud publishing. Use local export instead.",
  ],
  [
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|network error|timeout|timed out|\b50[234]\b|SERVICE_UNAVAILABLE|Connection reset/i,
    "网络连接异常或请求超时，请检查网络后重试。",
    "Network connection failed or timed out. Check your connection and try again.",
  ],
  [
    /\b(?:cancel(?:ed|led)?|aborted)\b/i,
    "操作已取消。",
    "The operation was canceled.",
  ],
];

const SAFE_MESSAGES = new Set([
  "移动端视口触控未响应", "控制台存在未捕获异常", "保存或验证未通过，草稿已保留",
  "试玩门禁未通过", "Playtest verification failed",
  "当前宿主暂不支持保存修改", "Saving edits is unavailable in this host",
  "发布前检查未通过，请重新检查当前版本。", "Pre-publish check failed. Run the check again for this version.",
  "发布前检查未能完成，请重试。", "Pre-publish check could not be completed. Please try again.",
  "发布前全量体检未通过 · 点击重试", "Pre-publish check failed · Click to retry",
  "操作未能完成，请稍后重试。", "The operation could not be completed. Please try again.",
  ...REASONS.flatMap(([, zh, en]) => [zh, en]),
  ...Object.values(I18N_DICTIONARIES).flatMap((dict) => [
    dict["pmCloud.result.revisionConflictHint"], dict["pmCloud.result.pointerUnavailable"],
    dict["pmCloud.result.confirmRetry"], dict["pmCloud.result.receiptMismatch"],
    dict["pmCloud.shipCheck.receiptMismatch"], dict["pmCloud.shipCheck.blockedError"],
    dict["pmCloud.shipCheck.bootPassed"], dict["pmCloud.shipCheck.passed"], dict["pmCloud.shipCheck.onPublish"],
    dict["pmCloud.shipCheck.running"], dict["pmCloud.shipCheck.needsCheck"],
    dict["pmCloud.quick.targetChanged"], dict["pmCloud.autoSeal.failed"],
    dict["pmCloud.guard.snapshotUnavailable"], dict["pmCloud.bridgeUnavailable"],
    dict["pmCloud.guard.saveCanceled"], dict["pmCloud.guard.syncPendingDesc"],
    dict["pmCloud.form.signInFirstHint"], dict["pmCloud.form.validationTitle"],
    dict["pmCloud.form.validationDesc"].replace("{max}", String(CLOUD_LIMITS.maxDescriptionLength)),
    dict["pmCloud.stable.slugInvalidError"], dict["cloud.s3CredentialFields"],
  ]),
]);

const LOCALIZED_ERROR_WRAPPER_PREFIXES: readonly RegExp[] = [
  /^发布失败：/,
  /^Publish failed:\s*/,
  /^发布前全量体检未通过 · 点击重试：/,
  /^Pre-publish check failed · Retry:\s*/,
  /^保存或验证未通过，未发起上传。你的草稿和原可玩版本均已保留：/,
  /^Save or verification failed — nothing was uploaded\. Your draft and previous playable build are preserved:\s*/,
  /^加载失败：/,
  /^Failed to load:\s*/,
  /^操作失败：/,
  /^Action failed:\s*/,
  /^登录失败：/,
  /^Sign-in failed:\s*/,
  /^封面抓拍失败：/,
  /^Cover capture failed:\s*/,
];

export function extractRawPublishErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return String(err ?? "");
}

export function detectLocaleFromTranslator(
  t?: ((key: I18nKey, params?: I18nParams) => string) | null,
): "zh-CN" | "en-US" | undefined {
  if (!t) return undefined;
  try {
    const probe = t("pmCloud.form.publishGameBtn");
    if (/[\u4e00-\u9fff]/.test(probe)) return "zh-CN";
    if (probe && probe !== "pmCloud.form.publishGameBtn") return "en-US";
  } catch {
    // Fall back to global runtime locale
  }
  return undefined;
}

function isKnownSafeLocalizedMessage(text: string): boolean {
  if (SAFE_MESSAGES.has(text)) return true;
  for (const prefix of LOCALIZED_ERROR_WRAPPER_PREFIXES) {
    if (!prefix.test(text)) continue;
    const parts = text.replace(prefix, "").split(/[；;] */);
    return parts.every((part) => SAFE_MESSAGES.has(part));
  }
  return false;
}

export function formatPublishErrorReason(
  raw: unknown,
  opts?: PublishErrorFormatOptions,
): string {
  const locale = opts?.locale;
  const text = extractRawPublishErrorMessage(raw).trim();
  const known = REASONS.find(([, zh, en]) => text === zh || text === en);
  if (known) return tr(known[1], known[2], locale);
  if (isKnownSafeLocalizedMessage(text)) return text;
  // A local bookkeeping failure may itself contain a legacy gate error.
  if (/^(?:Release published|Deployment verified live|Your game is already published|游戏已成功发布到云端)/i.test(text)) {
    return formatPublishWarning(text, { locale });
  }
  for (const [pattern, zh, en] of REASONS) {
    if (pattern.test(text)) return tr(zh, en, locale);
  }
  return opts?.fallback ??
    tr("操作未能完成，请稍后重试。", "The operation could not be completed. Please try again.", locale);
}

export function sanitizeShipCheckReasons(
  reasons?: readonly string[] | null,
  opts?: PublishErrorFormatOptions,
): string[] {
  if (!reasons || reasons.length === 0) return [];
  const locale = opts?.locale;
  const fallback =
    opts?.fallback ??
    tr(
      "发布前检查未通过，请重新检查当前版本。",
      "Pre-publish check failed. Run the check again for this version.",
      locale,
    );
  const mapped: string[] = [];
  const seen = new Set<string>();
  for (const item of reasons) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const clean = formatPublishErrorReason(trimmed, { locale, fallback });
    if (!seen.has(clean)) {
      seen.add(clean);
      mapped.push(clean);
    }
  }
  return mapped;
}

export function formatShipCheckFailureSummary(
  reasons?: readonly string[] | null,
  opts?: PublishErrorFormatOptions,
): string {
  const locale = opts?.locale;
  const cleaned = sanitizeShipCheckReasons(reasons, { locale });
  if (cleaned.length > 0) {
    return tr(
      `发布前全量体检未通过 · 点击重试：${cleaned.join("；")}`,
      `Pre-publish check failed · Retry: ${cleaned.join("; ")}`,
      locale,
    );
  }
  return tr("发布前全量体检未通过 · 点击重试", "Pre-publish check failed · Click to retry", locale);
}

export function sanitizeRenderedPublishError(
  raw: string,
  opts?: PublishErrorFormatOptions,
): string {
  return raw.trim() ? formatPublishErrorReason(raw, opts) : "";
}

/**
 * Formats post-publish warnings while guaranteeing two invariants:
 * 1) Always states clearly that the game was ALREADY published online (preventing duplicate uploads).
 * 2) Never leaks raw protocol fields, paths, stack traces, or credentials.
 */
export function formatPublishWarning(
  rawWarning: unknown,
  opts?: PublishErrorFormatOptions,
): string {
  const locale = opts?.locale;
  const text = extractRawPublishErrorMessage(rawWarning).trim();
  if (!text) {
    return tr(
      "游戏已成功发布到云端，但部分本地信息未同步，无需重复上传。",
      "Your game is already published online, though some local details could not be synced. No need to upload again.",
      locale,
    );
  }
  if (/local published revision|local release status|published_rev|markRevisionPublished|local pointer|本地发布状态/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但本地发布状态未能同步，无需重复上传。",
      "Your game is already published online, but the local published status could not be updated. No need to upload again.",
      locale,
    );
  }
  if (/local cloud receipt|receipt could not be saved|本地发布记录/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但本地发布记录未能保存，无需重复上传。",
      "Your game is already published online, but the local receipt could not be saved. No need to upload again.",
      locale,
    );
  }
  if (/QR code|SVG/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但二维码暂未生成，可直接复制链接分享。",
      "Your game is already published online, but the QR code could not be generated. You can copy and share the link directly.",
      locale,
    );
  }
  return tr(
    "游戏已成功发布到云端，但部分本地信息未能更新，无需重复上传。",
    "Your game is already published online, though some local details could not be updated. No need to upload again.",
    locale,
  );
}
