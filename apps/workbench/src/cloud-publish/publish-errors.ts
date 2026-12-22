import {
  CLOUD_LIMITS, isPublishCount, isPublishFailure, isPublishFailureCode, parsePublishFailure,
  type PublishFailure, type PublishFailureCode, type PublishFailureStage,
} from "@pressmake/cloud-contract";
import { tr } from "../i18n/runtime-locale.js";
import { I18N_DICTIONARIES, type I18nKey, type I18nParams } from "../i18n.js";

export interface PublishErrorFormatOptions {
  readonly locale?: string | null | undefined;
  readonly stage?: PublishFailureStage;
  readonly fallback?: string | undefined;
}

type Copy = readonly [zh: string, en: string];

const STAGE_COPY: Record<PublishFailureStage, Copy> = {
  parse: ["无法读取发布请求，请检查表单后重试。", "Could not read the publish request. Check the form and try again."],
  auth: ["无法确认登录状态，请重新登录。", "Could not verify your session. Sign in again."],
  list: ["无法获取云端最新版本，请稍后刷新。", "Could not load the latest cloud release. Refresh in a moment."],
  prepare: ["无法准备当前版本，请检查启动状态和封存文件。", "Could not prepare this version. Check startup and the sealed files."],
  recheck: ["无法再次确认发布目标，请刷新后重试。", "Could not confirm the publish target. Refresh and try again."],
  scan: ["无法完成作品包检查，请检查文件后重试。", "Could not finish scanning the build. Check the files and try again."],
  create: ["无法创建云端发布会话，请稍后重试。", "Could not start a cloud publish session. Try again later."],
  upload: ["文件上传失败，请检查网络后重试。", "File upload failed. Check your connection and try again."],
  commit: ["暂未确认发布结果。再次发布可确认本次操作。", "The publish result is still unknown. Try again to confirm this operation."],
};
const RESTART_COPY: Copy = [
  "重启后缺少相同时间步的对照样本，无法验证重置结果，请重新检查。",
  "Restart verification needs a control sample at the same tick. Run the check again.",
];
const SIGN_IN: Copy = ["登录状态已失效，请重新登录后再试。", "Your sign-in session expired. Please sign in again and retry."];
const URL_SLUG: Copy = ["该作品短链接不可用或已被占用，请更换后重试。", "This game URL slug is unavailable or invalid. Choose another and try again."];
const UNSUPPORTED: Copy = ["当前游戏引擎或运行格式暂不支持直接发布到云端，请改用离线导出。", "This game engine or format is not supported for direct cloud publishing. Use local export instead."];
const CODE_COPY: Record<Exclude<PublishFailureCode, "PUBLISH_FAILED">, Copy> = {
  UNAUTHORIZED: SIGN_IN,
  SESSION_EXPIRED: SIGN_IN,
  FORBIDDEN: ["当前账号无权执行此操作，请确认账号后重试。", "This account does not have permission for that action. Check your account and try again."],
  ADMIN_REQUIRED: ["此操作需要管理员权限。", "This action requires administrator access."],
  ACCOUNT_SUSPENDED: ["账号已停用，请联系支持。", "This account is suspended. Contact support."],
  TURNSTILE_REQUIRED: ["请先完成人机验证。", "Complete the human verification challenge first."],
  TURNSTILE_FAILED: ["人机验证失败，请重试。", "Human verification failed. Try again."],
  OAUTH_STATE_INVALID: ["登录请求已失效，请重新发起登录。", "This sign-in request is invalid. Start sign-in again."],
  OAUTH_PROVIDER_ERROR: ["登录服务暂时不可用，请稍后重试。", "The sign-in provider is unavailable. Try again later."],
  OTP_INVALID: ["验证码不正确，请检查后重试。", "The verification code is incorrect. Check it and try again."],
  OTP_EXPIRED: ["验证码已过期，请重新获取。", "The verification code expired. Request a new one."],
  OTP_TOO_MANY_ATTEMPTS: ["验证码尝试次数过多，请稍后重新获取。", "Too many verification attempts. Request a new code later."],
  OTP_COOLDOWN: ["验证码发送过于频繁，请稍后再试。", "Wait before requesting another verification code."],
  AUTH_CODE_INVALID: ["登录授权码无效，请重新登录。", "The authorization code is invalid. Sign in again."],
  AUTH_CODE_EXPIRED: ["登录授权码已过期，请重新登录。", "The authorization code expired. Sign in again."],
  AUTH_CODE_CONSUMED: ["登录授权码已使用，请重新登录。", "The authorization code was already used. Sign in again."],
  EMAIL_DELIVERY_FAILED: ["邮件发送失败，请确认邮箱后重试。", "Email delivery failed. Check the address and try again."],
  INVALID_REQUEST: ["请求无效，请检查填写的信息后重试。", "Invalid request. Check the submitted information and try again."],
  UNSUPPORTED_ENGINE: UNSUPPORTED,
  UNSUPPORTED_SERVING_PROFILE: UNSUPPORTED,
  MANIFEST_INVALID: ["作品包清单无效，请重新构建。", "The build manifest is invalid. Rebuild the game."],
  PATH_UNSAFE: ["作品包包含不安全的文件路径，请检查后重新构建。", "The build contains an unsafe file path. Check the files and rebuild."],
  SECRET_FILE_BLOCKED: ["作品包包含敏感文件，请移除后再发布。", "Remove sensitive files from the build before publishing."],
  SECRET_CONTENT_BLOCKED: ["检测到作品包中包含敏感凭据内容，请移除后再发布。", "Sensitive credential content was detected in the build. Remove it before publishing."],
  MIME_NOT_ALLOWED: ["文件内容类型不受支持，请检查文件格式。", "A file has an unsupported content type. Check its format."],
  EXTENSION_NOT_ALLOWED: ["作品包包含不支持的文件扩展名，请转换文件格式。", "The build contains an unsupported file extension. Convert the file."],
  FILE_TOO_LARGE: ["单个文件超过当前云端大小上限，请减小文件。", "A file exceeds the current cloud size limit. Reduce the file size."],
  BUNDLE_TOO_LARGE: ["作品包超过当前云端大小上限。请减小作品包或联系支持。", "The build exceeds the current cloud size limit. Reduce the build size or contact support."],
  TOO_MANY_FILES: ["作品包文件数超过当前云端上限，请减少文件数。", "The build exceeds the current cloud file count limit. Reduce the number of files."],
  MISSING_ENTRY_FILE: ["作品包缺少有效的启动文件，请重新构建。", "The build lacks a valid entry file. Rebuild the game."],
  COVER_INVALID: ["封面不符合要求，请检查图片大小和格式。", "Invalid cover. Check the image size and format."],
  SHA256_MISMATCH: ["文件校验值不一致，请检查作品包后重试。", "File checksum mismatch. Check the build and try again."],
  SIZE_MISMATCH: ["文件大小与清单不一致，请重新构建。", "A file size differs from the manifest. Rebuild the game."],
  STAGING_NOT_FOUND: ["找不到上传会话，请重新发布。", "Upload session not found. Start publishing again."],
  STAGING_EXPIRED: ["上传会话已过期，请重新发布。", "The upload session expired. Start publishing again."],
  STAGING_INCOMPLETE: ["部分文件尚未上传完成，请重试。", "Some files have not finished uploading. Try again."],
  PUBLISH_COMMIT_IN_PROGRESS: STAGE_COPY.commit,
  RELEASE_IMMUTABLE: ["已发布的版本无法覆盖，请刷新确认发布状态。", "Published versions cannot be overwritten. Refresh to check the release."],
  RATE_LIMITED: ["请求过于频繁，请稍后重试。", "Too many requests. Try again later."],
  LIKE_RATE_LIMITED: ["点赞过于频繁，请稍后重试。", "Too many likes. Try again later."],
  VIEW_RATE_LIMITED: ["访问过于频繁，请稍后重试。", "Too many views. Try again later."],
  REMIX_RATE_LIMITED: ["改编请求过于频繁，请稍后重试。", "Too many remix requests. Try again later."],
  ACCOUNT_QUOTA_EXCEEDED: ["账号云端配额已用尽，请稍后再试或联系支持。", "Your account cloud quota is exhausted. Try later or contact support."],
  IP_QUOTA_EXCEEDED: ["当前网络的云端配额已用尽，请稍后重试。", "Cloud quota for this network is exhausted. Try again later."],
  GLOBAL_CIRCUIT_OPEN: ["云端已暂时暂停服务，请稍后重试。", "Cloud operations are temporarily paused. Try again later."],
  RELEASE_NOT_FOUND: ["找不到此发布版本，请刷新。", "Release not found. Refresh the list."],
  RELEASE_HIDDEN: ["此版本已隐藏，请检查发布状态。", "This release is hidden. Check its status."],
  RELEASE_TAKEN_DOWN: ["此版本已下架，请联系支持。", "This release was taken down. Contact support."],
  PROJECT_NOT_FOUND: ["找不到云端作品，请刷新。", "Cloud project not found. Refresh the list."],
  PROJECT_SLUG_INVALID: URL_SLUG,
  PROJECT_SLUG_CONFLICT: URL_SLUG,
  REVISION_CONFLICT: ["云端版本已更新，请刷新确认后再发布。", "The cloud version changed. Refresh and review it before publishing."],
  REMIX_NOT_ALLOWED: ["此作品不允许改编。", "This game does not allow remixes."],
  REMIX_BUNDLE_INVALID: ["改编资源包无效，请重新获取。", "Invalid remix bundle. Download it again."],
  REPORT_DUPLICATE: ["你已举报过此作品。", "You already reported this game."],
  CONFLICT: ["云端状态发生冲突，请刷新后确认。", "Cloud state conflict. Refresh to review the latest state."],
  INTERNAL_ERROR: ["云端处理请求时出错，请稍后重试。", "The cloud service encountered an internal error. Try again later."],
  SERVICE_UNAVAILABLE: ["云端服务暂不可用，请稍后重试。", "Cloud service is temporarily unavailable. Try again later."],
  PUBLISH_CANCELED: ["操作已取消。", "The operation was canceled."],
  ARTIFACT_DIGEST_MISMATCH: ["当前版本已发生变化，请刷新并重新检查后再发布。", "This version has changed. Refresh and re-verify before publishing."],
  BOOT_FAILED: ["无法确认当前版本的启动状态，请检查游戏和封存文件后重试。", "Could not verify startup for this version. Check the game and sealed files, then try again."],
  SHARED_VERIFICATION_FAILED: ["当前版本缺少必需的签名浏览器验证，请重新运行发布前检查。", "This version is missing required signed browser verification. Run the pre-publish check again."],
  RUNTIME_ERROR: ["游戏运行时出现异常或未能正常启动，请修复后再试。", "The game encountered a runtime error or failed to start. Fix the issue and try again."],
  RESTART_SAMPLE_MISSING: RESTART_COPY,
  NETWORK_ERROR: ["网络连接异常或请求超时，请检查网络后重试。", "Network connection failed or timed out. Check your connection and try again."],
};

const LIMIT_COPY = {
  COVER_INVALID: [
    "封面大小 {size}，超过当前云端 {limit} 上限。请减小封面。",
    "Cover size {size} exceeds the current cloud limit of {limit}. Reduce the cover size.",
  ],
  BUNDLE_TOO_LARGE: [
    "作品包 {size}，超过当前云端 {limit} 上限。请减小作品包或联系支持。",
    "Build size {size} exceeds the current cloud limit of {limit}. Reduce the build size or contact support.",
  ],
  FILE_TOO_LARGE: [
    "单个文件 {size}，超过当前云端 {limit} 上限。请减小文件。",
    "File size {size} exceeds the current cloud limit of {limit}. Reduce the file size.",
  ],
  TOO_MANY_FILES: [
    "作品包含 {size} 个文件，超过当前云端 {limit} 个文件的上限。请减少文件数。",
    "The build contains {size} files, exceeding the current cloud limit of {limit}. Reduce the number of files.",
  ],
} as const;

function limitMessage(failure: PublishFailure, locale?: string | null): string | undefined {
  const { code } = failure;
  if (code !== "COVER_INVALID" && code !== "BUNDLE_TOO_LARGE" && code !== "FILE_TOO_LARGE" && code !== "TOO_MANY_FILES") return;
  const [size, limit] = code === "BUNDLE_TOO_LARGE" ? [failure.totalBytes, failure.maxTotalBytes]
    : code === "FILE_TOO_LARGE" ? [failure.bytes, failure.maxSingleFileBytes]
    : code === "COVER_INVALID" ? [failure.bytes, failure.maxCoverBytes] : [failure.fileCount, failure.maxFiles];
  if (!isPublishCount(size) || !isPublishCount(limit) || limit === 0 || size <= limit) return;
  const mib = (n: number) => Number((n / 1048576).toFixed(2));
  // Never display a rounded tie or a zero limit.
  const useBytes = mib(size) === mib(limit) || mib(limit) === 0;
  const format = (n: number) => code === "TOO_MANY_FILES" ? String(n)
    : useBytes ? `${n} B` : `${mib(n)} MiB`;
  const [zh, en] = LIMIT_COPY[code];
  return tr(zh, en, locale).replace("{size}", format(size)).replace("{limit}", format(limit));
}

// Derive anchored second-render patterns from the exact local templates. No
// arbitrary suffix, server message, HTML or free-form substitution is accepted.
const LIMIT_PATTERNS = Object.entries(LIMIT_COPY).flatMap(([code, templates]) => {
  const quantity = code === "TOO_MANY_FILES" ? "([1-9]\\d{0,15})" : "((?:0|[1-9]\\d{0,15})(?:\\.\\d{1,2})? (?:MiB|B))";
  return templates.map(template => new RegExp("^" + template.split(/\{(?:size|limit)\}/)
    .map(part => part.replaceAll(".", "\\.")).join(quantity) + "$"));
});

function safeLimitCopy(text: string): boolean {
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const [amount, unit] = match[1]!.split(" ");
    const [maximum, limitUnit] = match[2]!.split(" ");
    const size = Number(amount);
    const limit = Number(maximum);
    if (unit !== limitUnit || limit <= 0 || size <= limit) return false;
    if (unit === "MiB") return size <= Number.MAX_SAFE_INTEGER / 1048576;
    return isPublishCount(size) && isPublishCount(limit);
  }
  return false;
}

export function publishErrorCode(raw: unknown): PublishFailureCode | undefined {
  if (raw && typeof raw === "object" && "code" in raw && isPublishFailureCode(raw.code)) return raw.code;
  const text = extractRawPublishErrorMessage(raw);
  const failure = parsePublishFailure(text);
  if (failure) return failure.code;
  const legacy = /\[([A-Z0-9_]+)\]/.exec(text)?.[1];
  return isPublishFailureCode(legacy) ? legacy : undefined;
}

// Error text may contain arbitrary paths, credentials and stacks after a familiar prefix.
// Match diagnostic patterns only to select fixed copy, never to authorize the input string.
const REASONS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [
    /^当前版本无法分享，请检查封存文件和运行错误。/,
    "当前版本无法分享，请检查封存文件和运行错误。",
    "This version cannot be shared. Check the sealed files and runtime errors.",
  ],
  [/insufficient (?:post-)?restart (?:evidence|telemetry)|no exact control sample|no same-tick control observations.*restart/i, ...RESTART_COPY],
  [
    /creator (?:verification|revision|check|boot)|invalid boot observation|boot runner unavailable|publish target changed/i,
    ...CODE_COPY.BOOT_FAILED,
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
    ...CODE_COPY.SHARED_VERIFICATION_FAILED,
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
    /touch(?: control)?|unresponsive|representative_action_replayed|mobile[^\n]*?\b(?:tap|controls? (?:failed|unresponsive)|input)\b|input.*(?:did not|fail|unresponsive)|触控|按键|操作无响应/i,
    "移动端或操作交互未通过检查，请确认触控和按键响应正常后重试。",
    "Controls or touch input failed verification. Check touch and input responsiveness and try again.",
  ],
  [
    /boot_no_errors|pageError|page error|console error|uncaught|runtime crash|TypeError|ReferenceError|SyntaxError|PM_SHELL_(?:FRAME|RENDER)_ERROR|webgl.*(?:fail|lost|context)|canvas.*blank|黑屏|崩溃|未捕获异常|启动失败/i,
    ...CODE_COPY.RUNTIME_ERROR,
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
    ...CODE_COPY.ARTIFACT_DIGEST_MISMATCH,
  ],
  [
    /Another turn .* is already in progress|currently locked by another running/i,
    "当前有另一项任务正在进行，请稍候完成后再试。",
    "Another task is currently in progress. Wait for it to finish and try again.",
  ],
  [
    /\[UNAUTHORIZED\]|\b401\b|token expired|sign in again/i,
    ...SIGN_IN,
  ],
  [
    /\[FORBIDDEN\]|\b403\b/i,
    ...CODE_COPY.FORBIDDEN,
  ],
  [
    /\[PROJECT_SLUG_CONFLICT\]|\[PROJECT_SLUG_INVALID\]/i,
    ...URL_SLUG,
  ],
  [
    /\[SECRET_CONTENT_BLOCKED\]/i,
    ...CODE_COPY.SECRET_CONTENT_BLOCKED,
  ],
  [
    /\[UNSUPPORTED_ENGINE\]|\[UNSUPPORTED_SERVING_PROFILE\]/i,
    ...UNSUPPORTED,
  ],
  [
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|network error|timeout|timed out|\b50[234]\b|SERVICE_UNAVAILABLE|Connection reset/i,
    ...CODE_COPY.NETWORK_ERROR,
  ],
  [
    /\b(?:cancel(?:ed|led)?|aborted)\b/i,
    ...CODE_COPY.PUBLISH_CANCELED,
  ],
];

const SAFE_MESSAGES = new Set<string>([
  ...Object.values(CODE_COPY).flat(), ...Object.values(STAGE_COPY).flat(),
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
    dict["pmCloud.guard.switchingDesc"], dict["pmCloud.guard.needsRepairDesc"],
    dict["pmCloud.guard.busyDesc"], dict["pmCloud.guard.draftPreviewDesc"],
    dict["pmCloud.guard.degradedSessionDesc"], dict["pmCloud.guard.blankDesc"],
    dict["pmCloud.guard.presetDesc"],
    dict["pmCloud.preflight.noRevision"], dict["pmCloud.preflight.godotUnsupported"],
    dict["pmCloud.cover.unavailable"], dict["pmCloud.cover.uploadError"],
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
  /^请检查填写内容：/,
  /^Please check your inputs:\s*/,
  /^加载失败：/,
  /^Failed to load:\s*/,
  /^操作失败：/,
  /^Action failed:\s*/,
  /^登录状态异常：/,
  /^Sign-in error:\s*/,
  /^登录失败：/,
  /^Sign-in failed:\s*/,
  /^封面抓拍失败：/,
  /^抓拍封面失败：/,
  /^Cover capture failed:\s*/,
];

export function extractRawPublishErrorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") return err.message;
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

function safePart(text: string): boolean {
  const copy = text.replace(/(?:诊断码| Reference) [A-Z0-9]{6}$/, "");
  return SAFE_MESSAGES.has(copy) || safeLimitCopy(copy);
}

function isKnownSafeLocalizedMessage(text: string): boolean {
  if (safePart(text)) return true;
  for (const prefix of LOCALIZED_ERROR_WRAPPER_PREFIXES) {
    if (!prefix.test(text)) continue;
    const parts = text.replace(prefix, "").split(/[；;] */);
    return parts.every(safePart);
  }
  return false;
}

export function formatPublishErrorReason(
  raw: unknown,
  opts?: PublishErrorFormatOptions,
): string {
  const locale = opts?.locale;
  const text = extractRawPublishErrorMessage(raw).trim();
  // Bookkeeping warnings can contain an embedded cloud error after success.
  if (!(raw && typeof raw === "object" && "code" in raw && isPublishFailureCode(raw.code)) &&
      /^(?:Release published|Deployment verified live|Your game is already published|游戏已成功发布到云端)/i.test(text)) {
    return formatPublishWarning(text, { locale });
  }
  const failure = isPublishFailure(raw) ? raw : parsePublishFailure(text);
  const code = failure?.code ?? publishErrorCode(raw);
  const stage = failure?.stage ?? opts?.stage;
  if (code) {
    const copy = code === "PUBLISH_FAILED" ? STAGE_COPY[stage ?? "prepare"] : CODE_COPY[code];
    const message = (failure && limitMessage(failure, locale)) ?? tr(...copy, locale);
    return failure ? message + tr("诊断码 ", " Reference ", locale) + failure.reference : message;
  }
  const known = REASONS.find(([, zh, en]) => text === zh || text === en);
  if (known) return tr(known[1], known[2], locale);
  if (isKnownSafeLocalizedMessage(text)) return text;
  for (const [pattern, zh, en] of REASONS) {
    if (pattern.test(text)) return tr(zh, en, locale);
  }
  if (stage) return tr(...STAGE_COPY[stage], locale);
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
