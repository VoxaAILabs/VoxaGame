/**
 * Worker environment bindings, origin policy resolution, quota overrides, and pluggable runtime deps.
 */

import {
  CLOUD_DEFAULT_QUOTAS,
  CLOUD_ENV_VARS,
  resolveCloudOriginConfigFromEnv,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import { studioTextProviders, type StudioTextProvider } from "@pressmake/protocol/studio";
import type { CfCache, CfCacheStorage, D1Database, R2Bucket } from "./cf-types.js";

export interface CloudWorkerEnv {
  readonly DB: D1Database;
  readonly GAMES_BUCKET: R2Bucket;

  // Origin / routing configuration
  readonly PORTAL_ORIGIN?: string;
  readonly SANDBOX_HOST_PATTERN?: string;
  readonly ALLOW_LOCALHOST_HTTP?: string;
  readonly STUDIO_ENABLED?: string;
  readonly STUDIO_ENABLED_PROVIDERS?: string;
  readonly STUDIO_RUNNER_TOKEN?: string;
  readonly STUDIO_RECONCILE_TOKEN?: string;
  readonly STUDIO_CHECK_PUBLIC_KEY?: string;
  readonly STUDIO_CHECKER_ID?: string;
  readonly STUDIO_CHECK_TOOLCHAIN?: string;
  readonly STUDIO_POLICY_VERSION?: string;
  readonly UGC_STATIC_PUBLISH_ENABLED?: string;
  readonly UGC_TRIAL_PERCENT?: string;
  readonly UGC_TRIAL_OUTAGE?: string;
  readonly UGC_TRIAL_FEED_ENABLED?: string;
  readonly UGC_SANDBOX_HOST_PATTERN?: string;
  readonly UGC_SIGNED_PROJECT_IDS?: string;
  readonly UGC_STATIC_PUBLIC_KEY?: string;
  readonly UGC_STATIC_KID?: string;
  readonly UGC_BUILD_TOOLCHAIN?: string;
  readonly UGC_REVIEW_VERSION?: string;
  readonly UGC_MODERATION?: {fetch(request: Request): Promise<Response>};
  readonly PLAY_OFFICIAL_PROJECTS?: string;
  readonly PLAY_CERT_KEYS?: string;
  readonly PLAY_PERMIT_KEYS?: string;
  readonly PLAY_PERMIT_KID?: string;
  readonly PLAY_PERMIT_PRIVATE_KEY?: string;
  readonly PLAY_CERTIFIER_TOKEN?: string;
  readonly PLAY_PERMIT_TOKEN?: string;
  readonly PLAY_LEGACY_RENEWAL_ENABLED?: string;
  readonly PLAY_FEED_ENABLED?: string;
  readonly PREVIEW_DOMAIN?: string;
  readonly PREVIEW_ALLOW_SAME_SITE?: string;
  readonly PREVIEW_HOST_PREFIX?: string;
  readonly RUNTIME_DOMAIN?: string;

  // Secrets (provisioned via `wrangler secret put`; never hardcoded)
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
  readonly GITHUB_AUTHORIZE_URL?: string;
  readonly GITHUB_TOKEN_URL?: string;
  readonly GITHUB_API_BASE_URL?: string;

  readonly RESEND_API_KEY?: string;
  readonly RESEND_API_URL?: string;
  readonly EMAIL_FROM?: string;

  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly TURNSTILE_VERIFY_URL?: string;

  readonly ADMIN_TOKEN?: string;
  readonly SECRET_HASH_PEPPER?: string;

  // Operational circuit-breaker & quota overrides
  readonly GLOBAL_PUBLISH_DISABLED?: string;
  readonly QUOTA_DAILY_PUBLISHES_PER_ACCOUNT?: string;
  readonly QUOTA_ACTIVE_RELEASES_PER_ACCOUNT?: string;
  readonly QUOTA_DAILY_UPLOAD_BYTES_PER_ACCOUNT?: string;
  readonly QUOTA_TOTAL_STORAGE_BYTES_PER_ACCOUNT?: string;
  readonly QUOTA_DAILY_PUBLISHES_PER_IP?: string;
  readonly QUOTA_GLOBAL_DAILY_PUBLISHES?: string;
  readonly QUOTA_GLOBAL_DAILY_UPLOAD_BYTES?: string;
  readonly QUOTA_OTP_PER_EMAIL_PER_HOUR?: string;
  readonly QUOTA_OTP_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REPORTS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_AUTO_HIDE_UNIQUE_REPORTS?: string;
  readonly QUOTA_HIGH_CONFIDENCE_AUTO_HIDE?: string;
  readonly QUOTA_ZERO_TOLERANCE_AUTO_HIDE?: string;
  readonly QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_LIKE_ACTIONS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_REMIX_BUNDLES_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REMIX_BUNDLES_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_REMIX_FILES_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REMIX_FILES_PER_ACCOUNT_PER_HOUR?: string;
}

export interface ResolvedCloudQuotas {
  readonly globalPublishDisabled: boolean;
  readonly dailyPublishesPerAccount: number;
  readonly activeReleasesPerAccount: number;
  readonly dailyUploadBytesPerAccount: number;
  readonly totalStorageBytesPerAccount: number;
  readonly dailyPublishesPerIp: number;
  readonly globalDailyPublishes: number;
  readonly globalDailyUploadBytes: number;
  readonly otpRequestsPerEmailPerHour: number;
  readonly otpRequestsPerIpPerHour: number;
  readonly reportsPerIpPerHour: number;
  readonly autoHideUniqueReportThreshold: number;
  readonly highConfidenceAutoHideThreshold: number;
  readonly zeroToleranceAutoHideThreshold: number;
  readonly likeActionsPerAccountPerHour: number;
  readonly likeActionsPerIpPerHour: number;
  readonly viewRecordsPerIpPerHour: number;
  readonly viewRecordsPerAccountPerHour: number;
  readonly remixBundlesPerIpPerHour: number;
  readonly remixBundlesPerAccountPerHour: number;
  readonly remixFilesPerIpPerHour: number;
  readonly remixFilesPerAccountPerHour: number;
}

export interface CloudTurnstileVerifyInput {
  readonly token: string;
  readonly remoteIp: string;
  readonly secretKey: string;
  readonly verifyUrl: string;
}

export interface CloudTurnstileVerifyResult {
  readonly success: boolean;
  readonly errorCodes?: readonly string[];
}

export interface CloudEmailSendInput {
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly apiKey: string;
  readonly apiUrl: string;
}

export interface CloudGitHubProfile {
  readonly id: string;
  readonly login: string;
  readonly name?: string;
  readonly avatarUrl?: string;
  readonly email?: string;
}

export interface CloudRuntimeDeps {
  readonly waitUntil: (task: Promise<unknown>) => void;
  readonly cache: CfCache | null;
  readonly fetchImpl: typeof fetch;
  readonly now: () => Date;
  readonly verifyTurnstile?: (input: CloudTurnstileVerifyInput) => Promise<CloudTurnstileVerifyResult>;
  readonly sendEmail?: (input: CloudEmailSendInput) => Promise<void>;
  readonly exchangeGitHubCode?: (input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly tokenUrl: string;
    readonly apiBaseUrl: string;
  }) => Promise<CloudGitHubProfile>;
}

export interface ResolvedCloudConfig {
  readonly studioEnabled: boolean;
  readonly studioEnabledProviders: readonly StudioTextProvider[];
  readonly ugcStaticEnabled: boolean;
  readonly trialPercent: number;
  readonly trialOutage: boolean;
  readonly ugcTrialEnabled: boolean;
  readonly ugcOrigins: NormalizedCloudOriginConfig | null;
  readonly staticTrust: {
    publicKey: string; issuer: string; compiler: string; policy: string; review: string;
  };
  readonly official: { projects: string; certKeys: string; permitKeys: string };
  readonly playFeedEnabled: boolean;
  readonly previewDomain: string | null;
  readonly previewAllowSameSite: boolean;
  readonly previewHostPrefix: string;
  readonly runtimeDomain: string | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly quotas: ResolvedCloudQuotas;
  readonly hashPepper: string;
  readonly githubConfigured: boolean;
  readonly emailOtpConfigured: boolean;
  readonly turnstileConfigured: boolean;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes";
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function resolveCloudConfig(env: CloudWorkerEnv): ResolvedCloudConfig {
  const allowLocalhostHttp = parseBoolEnv(env.ALLOW_LOCALHOST_HTTP);
  const origins = resolveCloudOriginConfigFromEnv(
    {
      [CLOUD_ENV_VARS.portalOrigin]: env.PORTAL_ORIGIN,
      [CLOUD_ENV_VARS.sandboxHostPattern]: env.SANDBOX_HOST_PATTERN,
    },
    { allowLocalhostHttp },
  );

  const quotas: ResolvedCloudQuotas = {
    globalPublishDisabled: parseBoolEnv(env.GLOBAL_PUBLISH_DISABLED),
    dailyPublishesPerAccount: parsePositiveIntEnv(
      env.QUOTA_DAILY_PUBLISHES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.dailyPublishesPerAccount,
    ),
    activeReleasesPerAccount: parsePositiveIntEnv(
      env.QUOTA_ACTIVE_RELEASES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.activeReleasesPerAccount,
    ),
    dailyUploadBytesPerAccount: parsePositiveIntEnv(
      env.QUOTA_DAILY_UPLOAD_BYTES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.dailyUploadBytesPerAccount,
    ),
    totalStorageBytesPerAccount: parsePositiveIntEnv(
      env.QUOTA_TOTAL_STORAGE_BYTES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.totalStorageBytesPerAccount,
    ),
    dailyPublishesPerIp: parsePositiveIntEnv(
      env.QUOTA_DAILY_PUBLISHES_PER_IP,
      CLOUD_DEFAULT_QUOTAS.dailyPublishesPerIp,
    ),
    globalDailyPublishes: parsePositiveIntEnv(
      env.QUOTA_GLOBAL_DAILY_PUBLISHES,
      CLOUD_DEFAULT_QUOTAS.globalDailyPublishes,
    ),
    globalDailyUploadBytes: parsePositiveIntEnv(
      env.QUOTA_GLOBAL_DAILY_UPLOAD_BYTES,
      CLOUD_DEFAULT_QUOTAS.globalDailyUploadBytes,
    ),
    otpRequestsPerEmailPerHour: parsePositiveIntEnv(
      env.QUOTA_OTP_PER_EMAIL_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.otpRequestsPerEmailPerHour,
    ),
    otpRequestsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_OTP_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.otpRequestsPerIpPerHour,
    ),
    reportsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REPORTS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.reportsPerIpPerHour,
    ),
    autoHideUniqueReportThreshold: parsePositiveIntEnv(
      env.QUOTA_AUTO_HIDE_UNIQUE_REPORTS,
      CLOUD_DEFAULT_QUOTAS.autoHideUniqueReportThreshold,
    ),
    highConfidenceAutoHideThreshold: parsePositiveIntEnv(
      env.QUOTA_HIGH_CONFIDENCE_AUTO_HIDE,
      CLOUD_DEFAULT_QUOTAS.highConfidenceAutoHideThreshold,
    ),
    zeroToleranceAutoHideThreshold: parsePositiveIntEnv(
      env.QUOTA_ZERO_TOLERANCE_AUTO_HIDE,
      CLOUD_DEFAULT_QUOTAS.zeroToleranceAutoHideThreshold,
    ),
    likeActionsPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.likeActionsPerAccountPerHour,
    ),
    likeActionsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_LIKE_ACTIONS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.likeActionsPerIpPerHour,
    ),
    viewRecordsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.viewRecordsPerIpPerHour,
    ),
    viewRecordsPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.viewRecordsPerAccountPerHour,
    ),
    remixBundlesPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_BUNDLES_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixBundlesPerIpPerHour,
    ),
    remixBundlesPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_BUNDLES_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixBundlesPerAccountPerHour,
    ),
    remixFilesPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_FILES_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixFilesPerIpPerHour,
    ),
    remixFilesPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_FILES_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixFilesPerAccountPerHour,
    ),
  };

  const hashPepper = env.SECRET_HASH_PEPPER?.trim();
  if (!hashPepper && !origins.portalOrigin.startsWith("http://")) {
    throw new Error("SECRET_HASH_PEPPER is required for a production portal");
  }

  // Keep malformed opt-in configuration isolated from the signed portal.
  let ugcOrigins: NormalizedCloudOriginConfig | null = null;
  if (env.UGC_STATIC_PUBLISH_ENABLED === "1" && env.UGC_SANDBOX_HOST_PATTERN) {
    try {
      const candidate = resolveCloudOriginConfigFromEnv({
        [CLOUD_ENV_VARS.portalOrigin]: origins.portalOrigin,
        [CLOUD_ENV_VARS.sandboxHostPattern]: env.UGC_SANDBOX_HOST_PATTERN,
      });
      const site = (host: string) => host.split(".").slice(-2).join(".");
      if (site(candidate.sandboxParentDomain) !== site(origins.portalHostname) &&
        candidate.sandboxParentDomain !== origins.sandboxParentDomain) ugcOrigins = candidate;
    } catch { /* Disable static shares only. */ }
  }
  return {
    origins,
    ugcOrigins,
    ugcStaticEnabled: env.UGC_STATIC_PUBLISH_ENABLED === "1",
    trialPercent: trialPercent(env.UGC_TRIAL_PERCENT),
    trialOutage: env.UGC_TRIAL_OUTAGE === "1",
    ugcTrialEnabled: env.UGC_TRIAL_FEED_ENABLED === "1",
    staticTrust: {
      publicKey: env.UGC_STATIC_PUBLIC_KEY !== env.STUDIO_CHECK_PUBLIC_KEY ? env.UGC_STATIC_PUBLIC_KEY ?? "" : "",
      issuer: env.UGC_STATIC_KID ?? "", compiler: env.UGC_BUILD_TOOLCHAIN ?? "",
      policy: env.STUDIO_POLICY_VERSION ?? "", review: env.UGC_REVIEW_VERSION ?? "",
    },
    studioEnabled: env.STUDIO_ENABLED === "1",
    studioEnabledProviders: studioTextProviders(env.STUDIO_ENABLED_PROVIDERS),
    official: {projects: env.PLAY_OFFICIAL_PROJECTS ?? "{}", certKeys: env.PLAY_CERT_KEYS ?? "{}",
      permitKeys: env.PLAY_PERMIT_KEYS ?? "{}"},
    playFeedEnabled: env.PLAY_FEED_ENABLED === "1",
    previewDomain: env.PREVIEW_DOMAIN ?? null,
    previewAllowSameSite: env.PREVIEW_ALLOW_SAME_SITE === "1",
    previewHostPrefix: env.PREVIEW_HOST_PREFIX ?? "d",
    runtimeDomain: env.RUNTIME_DOMAIN ?? null,
    quotas,
    hashPepper: hashPepper || "pressmake-cloud-dev-pepper-v1",
    githubConfigured: Boolean(env.GITHUB_CLIENT_ID?.trim() && env.GITHUB_CLIENT_SECRET?.trim()),
    emailOtpConfigured: Boolean(env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim()),
    turnstileConfigured: Boolean(env.TURNSTILE_SECRET_KEY?.trim()),
  };
}

export function resolveDefaultRuntimeDeps(overrides?: Partial<CloudRuntimeDeps>): CloudRuntimeDeps {
  const globalCaches = (globalThis as unknown as { caches?: CfCacheStorage }).caches;
  const defaultCache = globalCaches?.default ?? null;
  return {
    waitUntil: overrides?.waitUntil ?? (() => { throw new Error("Missing execution context"); }),
    cache: overrides?.cache !== undefined ? overrides.cache : defaultCache,
    fetchImpl: overrides?.fetchImpl ?? globalThis.fetch.bind(globalThis),
    now: overrides?.now ?? (() => new Date()),
    ...(overrides?.verifyTurnstile ? { verifyTurnstile: overrides.verifyTurnstile } : {}),
    ...(overrides?.sendEmail ? { sendEmail: overrides.sendEmail } : {}),
    ...(overrides?.exchangeGitHubCode ? { exchangeGitHubCode: overrides.exchangeGitHubCode } : {}),
  };
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  return "127.0.0.1";
}

export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function utcHourKey(date: Date): string {
  return date.toISOString().slice(0, 13);
}

export function trialPercent(raw?: string) {
  return raw && /^\d+$/.test(raw) ? Math.min(10, Number(raw)) : 0;
}
