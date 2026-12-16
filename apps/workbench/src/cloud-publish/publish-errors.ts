import { tr } from "../i18n/runtime-locale.js";
import type { I18nKey, I18nParams } from "../i18n.js";

export interface PublishErrorFormatOptions {
  readonly locale?: string | null | undefined;
  readonly fallback?: string | undefined;
}

const UNSAFE_TECHNICAL_PATTERNS: readonly RegExp[] = [
  /\n\s*at\s+/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|PromotionGateError|LedgerConflictError|ZodError|Error):\s*/i,
  /\b(?:visualDeliveryStatus|visualReviewStatus|visualReviewEvidence|visualReviewManifests|visualCriticVerdict|visualGateMode|visual-review-v2|legacy proxy verdict|legacy_proxy_only|visual_passed|visual_needs_refinement|pending_visual_review|needs_targeted_refinement|artifactDigestHex|evidenceManifestHash|testSuiteVersion|verificationLevel|verificationTrack|needsFullShipCheck|boot_smoke_only|gameplay_verified|smokePromotionAuthorized|allowFastTrackSmoke|allowPreviewPublish|expectedCasVersion|expectedLatestReleaseId|projectSessionId|publishOpId|sourceRev|casVersion|markRevisionPublished|assertRevisionPublishable|recordFullShipVerification|playtest_evidence|creation_requirements|PlaytestEvidenceSchema|published_rev)\b/i,
  /\b(?:SQLITE_[A-Z_]+|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|ERR_[A-Z0-9_]+)\b/,
  /(?:^|[\s("'`])(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|\/private\/|\/Applications\/|[A-Za-z]:\\|file:\/\/|\.pressmake\/|cas\/evidence\/|evidence\/[^\s/]+\/)/i,
  /(?:\/|\\)[^\s/\\]+\.(?:ts|tsx|js|mjs|cjs|sqlite|db|json|png|webp|jpg|html)(?::\d+(?::\d+)?)?/i,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,})\b/,
  /\b(?:token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*\S+/i,
  /\b[0-9a-f]{40,}\b/i,
  /\[[A-Z][A-Z0-9_]{2,}\]/,
];

const KNOWN_SAFE_CONCRETE_PATTERNS: readonly RegExp[] = [
  /^(?:移动端视口触控未响应|控制台存在未捕获异常|保存或验证未通过，草稿已保留)$/,
  /^(?:当前版本未通过自动试玩验收|当前仍是预览草稿|尚未记录当前版本的试玩验收证据|该版本已通过快速微调冒烟验证|当前版本经快轨微调生成|已通过双视口发布体检|已通过完整试玩与质量门禁验收|发布前全量体检未通过|上次发布检查未完成|无法确认本次公网发布回执|体检回执未确认当前封存产物|另一台设备已更新此作品|作品标题|作品简介|请检查填写内容|请先登录|请先通过当前版本的全量体检|当前宿主版本暂不支持|当前桌面版本暂未接入|当前舞台版本已变化|当前版本|游戏运行时|游戏已成功发布到云端|移动端或操作交互|发布检查画面文件|登录状态已失效|当前账号无权|该作品短链接|检测到作品包中包含敏感|当前游戏引擎|发布包校验未通过|网络连接异常|操作已取消|操作未能完成|发布未能完成|保存或验证未通过|已取消保存验证|打包校验未通过|暂时无法读取作品的发布状态|暂未确认发布结果|当前有另一项任务正在进行)/,
  /^(?:Pre-publish check failed|The previous check was incomplete|This version|Controls or touch input failed|The game encountered a runtime error|Verification frames are missing|Build files for this version|Lighting verification did not pass|Scene or UI verification did not pass|Could not confirm the release receipt|The verification receipt did not confirm|Another device updated this game|Please sign in|Sign in above|Please check your inputs|Title must be|Description cannot exceed|Complete the full pre-publish check|The latest publish status is unavailable|The publish result is still unknown|The stage version changed|Save or verification failed|Save canceled|Could not verify and package|VoxaGame Cloud publishing is not available|Your sign-in session expired|This account does not have permission|This game URL slug|Sensitive credential content|This game engine or format|The build package expired|Network connection failed|The operation was canceled|The operation could not be completed|Your game is already published online|Another task is currently in progress|No playtest verification recorded|Fast-tweak build|Dual-viewport publish check passed)/,
];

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

export function containsUnsafeTechnicalDetails(text: string): boolean {
  if (!text) return false;
  return UNSAFE_TECHNICAL_PATTERNS.some((pattern) => pattern.test(text));
}

function isKnownSafeLocalizedMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 260 || /[\r\n]/.test(trimmed)) return false;
  if (containsUnsafeTechnicalDetails(trimmed)) return false;
  if (KNOWN_SAFE_CONCRETE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return true;
  }
  for (const prefix of LOCALIZED_ERROR_WRAPPER_PREFIXES) {
    if (prefix.test(trimmed)) {
      const inner = trimmed.replace(prefix, "").trim();
      if (!inner) return true;
      const parts = inner.split(/[；;]\s*/).filter(Boolean);
      if (parts.length > 0 && parts.every((part) => KNOWN_SAFE_CONCRETE_PATTERNS.some((p) => p.test(part)))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Single presentation-layer mapper for publish, share, and pre-publish ship-check errors.
 * Raw errors must stay internal (logging / conflict / cancel / terminal retry detection);
 * all user-facing messages go through this mapper so protocol internals, paths, stacks,
 * hashes, and credentials are never leaked to the UI.
 */
export function formatPublishErrorReason(
  raw: unknown,
  opts?: PublishErrorFormatOptions,
): string {
  const locale = opts?.locale;
  const fallback =
    opts?.fallback ??
    tr("操作未能完成，请稍后重试。", "The operation could not be completed. Please try again.", locale);
  const text = extractRawPublishErrorMessage(raw).trim();
  if (!text) return fallback;

  // 1. Legacy visual review v2 / formal visual delivery message
  if (
    /visualDeliveryStatus|legacy proxy verdict|visual-review-v2.*visual_passed|visual_passed.*formal|formal visual delivery|visual review v2 requires|Cannot claim visualDeliveryStatus="visual_passed"/i.test(
      text,
    )
  ) {
    return tr(
      "上次发布检查未完成，请重新检查当前版本。",
      "The previous check was incomplete. Run it again for this version.",
      locale,
    );
  }

  // 2. Post-publish local state / receipt / QR warning routed through error channel
  if (/(?:Release published|already published).*(?:local published revision|published_rev|markRevisionPublished|local cloud receipt|QR code)/i.test(text)) {
    return formatPublishWarning(text, { locale });
  }

  // 3. Already-clean known localized safe concrete messages (preserve specific user-facing reasons)
  if (isKnownSafeLocalizedMessage(text)) {
    return text;
  }

  // 4. Signed shared browser verification missing
  if (
    /shared_verification|signed shared browser verification|verification contract disappeared|Shared browser evidence missing/i.test(
      text,
    )
  ) {
    return tr(
      "当前版本缺少必需的签名浏览器验证，请重新运行发布前检查。",
      "This version is missing required signed browser verification. Run the pre-publish check again.",
      locale,
    );
  }

  // 5. Creation machine checks (WebGPU, lighting, 3D assets)
  if (/WebGPU backend (?:pending|gap)|Same-frame WebGPU|Missing same-frame WebGPU/i.test(text)) {
    return tr(
      "当前版本未通过 WebGPU 画面验证，请检查渲染设置后重试。",
      "This version did not pass WebGPU verification. Check the renderer setup and try again.",
      locale,
    );
  }
  if (/Lighting .*gap|realistic lighting/i.test(text)) {
    return tr(
      "当前版本的光照验证未通过，请调整场景光照后重试。",
      "Lighting verification did not pass for this version. Adjust scene lighting and try again.",
      locale,
    );
  }
  if (/Blender pipeline gap|External model gap/i.test(text)) {
    return tr(
      "当前版本缺少已验证的 3D 资源记录，请完成资源同步后重试。",
      "This version is missing verified 3D asset records. Finish syncing assets and try again.",
      locale,
    );
  }

  // 6. Missing / incomplete / corrupted visual review frames or screenshots
  if (
    /Visual review frame verification failed|Visual assessment screenshot verification failed|UI craft screenshot verification failed|screenshot verification failed|Incomplete visual review frames|Inconsistent desktop and mobile visual capture|Missing visual review evidence|Missing distinct.*frames|Missing representative action frame|PNG.*(?:mismatch|dimensions)|Visual review frame SHA-256 mismatch|Visual review evidence manifest binding mismatch/i.test(
      text,
    )
  ) {
    return tr(
      "发布检查画面文件缺失或已损坏，请重新检查当前版本。",
      "Verification frames are missing or corrupted. Run the check again for this version.",
      locale,
    );
  }

  // 7. Touch / controls / input failures
  if (
    /touch(?: control)?|unresponsive|representative_action_replayed|mobile.*(?:tap|control|input)|input.*(?:did not|fail|unresponsive)|触控|按键|操作无响应/i.test(
      text,
    )
  ) {
    return tr(
      "移动端或操作交互未通过检查，请确认触控和按键响应正常后重试。",
      "Controls or touch input failed verification. Check touch and input responsiveness and try again.",
      locale,
    );
  }

  // 8. Runtime crash / boot / console / page error
  if (
    /boot_no_errors|pageError|page error|console error|uncaught|runtime crash|TypeError|ReferenceError|SyntaxError|PM_SHELL_(?:FRAME|RENDER)_ERROR|webgl.*(?:fail|lost|context)|canvas.*blank|黑屏|崩溃|未捕获异常|启动失败/i.test(
      text,
    )
  ) {
    return tr(
      "游戏运行时出现异常或未能正常启动，请修复后再试。",
      "The game encountered a runtime error or failed to start. Fix the issue and try again.",
      locale,
    );
  }

  // 9. Scene audit / UI craft / terminal playtest defects
  if (
    /HERO_FRAMING_OFF|Scene craft audit|fighting-ui-v1|游戏界面未核验|游戏界面待调整|uiCraft|terminal.*(?:reachability|assertion|outcome)/i.test(
      text,
    )
  ) {
    return tr(
      "当前版本的画面或界面检查未通过，请调整后重新检查。",
      "Scene or UI verification did not pass for this version. Adjust the game and check again.",
      locale,
    );
  }

  // 10. Sealed artifact missing or corrupted
  if (
    /verifySealedArtifact|Artifact byte verification failed|Sealed artifact.*(?:corrupt|missing|mismatch|exceeds|escapes)|Source file integrity mismatch|Corrupted sealed\.json|\[MANIFEST_INVALID\]|\[STAGING_EXPIRED\]/i.test(
      text,
    )
  ) {
    return tr(
      "当前版本的构建文件已损坏或已过期，请重新保存版本后再试。",
      "Build files for this version are missing, corrupted, or expired. Save a new version and try again.",
      locale,
    );
  }

  // 11. Missing verification / requires full ship check / playability failed
  if (
    /requires full gameplay_verified ship verification|run full ship check first|missing evidence|playabilityStatus is "failed"|does not satisfy full ship gate|non-promotable|no trusted DB PlaytestPolicy|has no committed revision|evidence digest\/promotable\/verification mismatch/i.test(
      text,
    )
  ) {
    return tr(
      "当前版本尚未完成发布前检查，请重新检查后再发布。",
      "This version has not completed pre-publish verification yet. Run the check again before publishing.",
      locale,
    );
  }

  // 12. Version / digest / CAS / revision drift
  if (
    /ARTIFACT_DIGEST_MISMATCH|digest mismatch|Digest drifted|Artifact digest mismatch|Seed mismatch|Test suite version mismatch|Start scene mismatch|CAS conflict|REVISION_CONFLICT/i.test(
      text,
    )
  ) {
    return tr(
      "当前版本已发生变化，请刷新并重新检查后再发布。",
      "This version has changed. Refresh and re-verify before publishing.",
      locale,
    );
  }

  // 13. Busy / locked by another turn or process
  if (/Another turn .* is already in progress|currently locked by another running/i.test(text)) {
    return tr(
      "当前有另一项任务正在进行，请稍候完成后再试。",
      "Another task is currently in progress. Wait for it to finish and try again.",
      locale,
    );
  }

  // 14. Cloud contract auth / permissions / slug / secrets / engine / network / cancel
  if (/\[UNAUTHORIZED\]|\b401\b|token expired|sign in again/i.test(text)) {
    return tr(
      "登录状态已失效，请重新登录后再试。",
      "Your sign-in session expired. Please sign in again and retry.",
      locale,
    );
  }
  if (/\[FORBIDDEN\]|\b403\b/i.test(text)) {
    return tr(
      "当前账号无权执行此操作，请确认账号后重试。",
      "This account does not have permission for that action. Check your account and try again.",
      locale,
    );
  }
  if (/\[PROJECT_SLUG_CONFLICT\]|\[PROJECT_SLUG_INVALID\]/i.test(text)) {
    return tr(
      "该作品短链接不可用或已被占用，请更换后重试。",
      "This game URL slug is unavailable or invalid. Choose another and try again.",
      locale,
    );
  }
  if (/\[SECRET_CONTENT_BLOCKED\]/i.test(text)) {
    return tr(
      "检测到作品包中包含敏感凭据内容，请移除后再发布。",
      "Sensitive credential content was detected in the build. Remove it before publishing.",
      locale,
    );
  }
  if (/\[UNSUPPORTED_ENGINE\]|\[UNSUPPORTED_SERVING_PROFILE\]/i.test(text)) {
    return tr(
      "当前游戏引擎或运行格式暂不支持直接发布到云端，请改用离线导出。",
      "This game engine or format is not supported for direct cloud publishing. Use local export instead.",
      locale,
    );
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|network error|timeout|timed out|\b50[234]\b|SERVICE_UNAVAILABLE|Connection reset/i.test(text)) {
    return tr(
      "网络连接异常或请求超时，请检查网络后重试。",
      "Network connection failed or timed out. Check your connection and try again.",
      locale,
    );
  }
  if (/\b(?:cancel(?:ed|led)?|aborted)\b/i.test(text)) {
    return tr("操作已取消。", "The operation was canceled.", locale);
  }

  // 15. Unknown error: NEVER echo raw error strings, paths, stacks, or protocol fields.
  return fallback;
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
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isKnownSafeLocalizedMessage(trimmed)) {
    return trimmed;
  }
  return formatPublishErrorReason(trimmed, opts);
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
      "游戏已成功发布到云端，但部分本地信息未同步；无需重复上传。",
      "Your game is already published online, though some local details could not be synced. No need to upload again.",
      locale,
    );
  }
  if (/local published revision|published_rev|markRevisionPublished|local pointer|本地发布状态/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但本地发布状态未能同步；无需重复上传。",
      "Your game is already published online, but the local published status could not be updated. No need to upload again.",
      locale,
    );
  }
  if (/local cloud receipt|receipt could not be saved|本地发布记录/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但本地发布记录未能保存；无需重复上传。",
      "Your game is already published online, but the local receipt could not be saved. No need to upload again.",
      locale,
    );
  }
  if (/QR code|SVG/i.test(text)) {
    return tr(
      "游戏已成功发布到云端，但二维码暂未生成；可直接复制链接分享。",
      "Your game is already published online, but the QR code could not be generated. You can copy and share the link directly.",
      locale,
    );
  }
  if (
    !containsUnsafeTechnicalDetails(text) &&
    /^(?:游戏已成功发布|Your game is already published)/i.test(text) &&
    text.length <= 240 &&
    !/[\r\n]/.test(text)
  ) {
    return text;
  }
  return tr(
    "游戏已成功发布到云端，但部分本地信息未能更新；无需重复上传。",
    "Your game is already published online, though some local details could not be updated. No need to upload again.",
    locale,
  );
}
