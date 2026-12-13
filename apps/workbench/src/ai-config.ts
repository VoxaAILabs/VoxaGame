import {
  AUDIO_PROVIDER_DEFAULTS,
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  ELEVENLABS_SPEECH_VOICES,
  GEMINI_TTS_VOICES,
  MINIMAX_SPEECH_VOICES,
  OPENAI_SPEECH_VOICES,
  REFRESHED_PROVIDER_IMAGE_MODEL_LISTS,
  getDefaultCustomImageModelsForProtocol,
  getReplacementImageModel,
  isRetiredImageModel,
  isStockBuiltinImageProvider,
  migrateBuiltinImageModelRef,
  migrateDeprecatedBuiltinImageSettings,
  resolveBuiltinImageModelList,
  resolveConfiguredImageModel,
  resolveLegacyAutoGeminiModel,
  type AcpDiscoveryStatus,
  type AiSettings,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ByokThinkingLevel,
  type CapabilityModelOption,
  type CapabilityVoiceOption,
  type ClaudeCodeDiscoveryStatus,
  type CodexDiscoveryStatus,
  type CustomProviderConfig,
  type DeprecatedImageModelMigration,
  type ImageAdapterProtocol,
  type MediaCapabilitiesStatus,
  type MediaDefaults,
  type MediaModelRef,
  type Model3dAdapterProtocol,
  type MusicAdapterProtocol,
  type ProviderCapability,
  type ProviderCatalogEntry,
  type SfxAdapterProtocol,
  type SpeechAdapterProtocol,
} from "@pressmake/protocol";
import type { ByokPresetDefinition } from "./types.js";
import { isEnLocale, tr } from "./i18n/runtime-locale.js";

export {
  getReplacementImageModel,
  isRetiredImageModel,
  migrateBuiltinImageModelRef,
  migrateDeprecatedBuiltinImageSettings,
  type DeprecatedImageModelMigration,
};

export type ProviderCapabilityFilter = "all" | "llm" | "image" | "video" | "model3d" | "audio";

export type MediaDefaultCapabilityKey = "image" | "video" | "model3d" | "speech" | "sfx" | "music";

export function formatUnreadableSecretBadgeLabel(): string {
  return tr("需重新保存 Key", "Re-enter Key");
}

export function formatUnreadableSecretShortStatus(): string {
  return tr("需重新保存", "Needs Re-save");
}

export function formatUnreadableSecretHint(): string {
  return tr(
    "此前保存的 API Key 无法由当前系统钥匙串解密（常见于应用更名、签名变更或系统恢复），请重新粘贴并保存一次。",
    "Your previously saved API key can no longer be decrypted by the OS keychain (e.g. after an app rename, signing change, or OS restore). Paste and save your API key once to reconnect.",
  );
}

export interface SpeechVoicePresetOption {
  readonly id: string;
  readonly label: string;
}

export function getCuratedSpeechVoicePresets(
  protocol: SpeechAdapterProtocol | undefined,
): SpeechVoicePresetOption[] {
  if (protocol === "elevenlabs-tts") {
    return [
      { id: "JBFqnCBsd6RMkjVDRZzb", label: tr("George — 沉稳旁白（男声）", "George — Warm Narrator") },
      { id: "EXAVITQu4vr4xnSDxMaL", label: tr("Sarah — 清晰女声", "Sarah — Clear Female") },
      { id: "21m00Tcm4TlvDq8ikWAM", label: tr("Rachel — 温和叙事（女声）", "Rachel — Calm Storyteller") },
      { id: "pNInz6obpgDQGcFmaJgB", label: tr("Adam — 低沉英雄（男声）", "Adam — Deep Hero") },
      { id: "9BWtsMINqrJLrRacOk9x", label: tr("Aria — 富有表现力（女声）", "Aria — Expressive") },
      { id: "TX3LPaxmHKxFdv7VOQHJ", label: tr("Liam — 轻快男声", "Liam — Crisp Male") },
      { id: "XB0fDUnXU5powFXDhCwa", label: tr("Charlotte — 温柔女声", "Charlotte — Soft Female") },
    ];
  }
  if (protocol === "gemini-tts") {
    return [
      { id: "Sadaltager", label: tr("Sadaltager（男声 · 沉稳旁白）", "Sadaltager (Male)") },
      { id: "Leda", label: tr("Leda（女声 · 清晰自然）", "Leda (Female)") },
      { id: "Aoede", label: tr("Aoede（女声 · 温和叙事）", "Aoede (Female)") },
      { id: "Puck", label: tr("Puck（男声 · 轻快活泼）", "Puck (Male)") },
      { id: "Kore", label: tr("Kore（女声 · 干练清晰）", "Kore (Female)") },
      { id: "Fenrir", label: tr("Fenrir（男声 · 力量播报）", "Fenrir (Male)") },
      { id: "Zephyr", label: tr("Zephyr（女声 · 明亮舒展）", "Zephyr (Female)") },
      { id: "Charon", label: tr("Charon（男声 · 低沉神秘）", "Charon (Male)") },
      { id: "Orus", label: tr("Orus（男声 · 利落清晰）", "Orus (Male)") },
    ];
  }
  if (protocol === "openai-speech") {
    return [
      { id: "coral", label: tr("Coral（自然女声）", "Coral") },
      { id: "alloy", label: tr("Alloy（中性平衡）", "Alloy") },
      { id: "nova", label: tr("Nova（明快女声）", "Nova") },
      { id: "onyx", label: tr("Onyx（低沉男声）", "Onyx") },
      { id: "echo", label: tr("Echo（温和男声）", "Echo") },
      { id: "ash", label: tr("Ash（沉稳男声）", "Ash") },
      { id: "fable", label: tr("Fable（故事感中性）", "Fable") },
      { id: "sage", label: tr("Sage（知性女声）", "Sage") },
      { id: "shimmer", label: tr("Shimmer（柔和女声）", "Shimmer") },
    ];
  }
  if (protocol === "minimax-tts") {
    return [
      { id: "male-qn-qingse", label: tr("青涩青年（男声）", "Youthful Male") },
      { id: "female-shaonv", label: tr("活力少女（女声）", "Lively Female") },
      { id: "male-qn-jingying", label: tr("沉稳精英（男声）", "Calm Narrator (Male)") },
      { id: "female-yujie", label: tr("御姐音色（女声）", "Confident Female") },
      { id: "presenter_male", label: tr("播音男声", "Broadcast Male") },
      { id: "presenter_female", label: tr("播音女声", "Broadcast Female") },
    ];
  }
  return [];
}

export function isCuratedSpeechVoiceId(
  protocol: SpeechAdapterProtocol | undefined,
  voiceId: string | undefined,
): boolean {
  const trimmed = voiceId?.trim();
  if (!trimmed) return false;
  return getCuratedSpeechVoicePresets(protocol).some((v) => v.id === trimmed);
}

export function supportsProviderConnectionTest(
  provider: Pick<
    ProviderCatalogEntry,
    "id" | "capabilities" | "model3dProtocol" | "speechProtocol" | "sfxProtocol" | "musicProtocol"
  >,
): boolean {
  return (
    provider.capabilities.includes("llm") ||
    provider.model3dProtocol === "voxa-3d-mcp" ||
    provider.id === "elevenlabs" ||
    provider.speechProtocol === "elevenlabs-tts" ||
    provider.sfxProtocol === "elevenlabs-sfx" ||
    provider.musicProtocol === "elevenlabs-music"
  );
}

export function formatProviderAutoSummary(
  provider: Pick<ProviderCatalogEntry, "id" | "capabilities">,
): string {
  switch (provider.id) {
    case "elevenlabs":
      return tr(
        "已自动配置配音、音效与背景音乐默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for Voice, SFX & Music.",
      );
    case "voxa3d":
      return tr(
        "已自动配置 3D 生成模式，粘贴 Key 即可使用。",
        "3D generation modes are configured automatically.",
      );
    case "tripo":
    case "meshy":
      return tr(
        "已自动配置 3D 生成模型，粘贴 Key 即可使用。",
        "3D generation models are configured automatically.",
      );
    case "minimax":
      return tr(
        "已自动配置配音与背景音乐默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for Voice & Music.",
      );
    case "fal":
      return tr(
        "已自动配置音效与背景音乐默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for SFX & Music.",
      );
    case "openai":
      return tr(
        "已自动配置对话、图片与配音默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for Chat, Image & Voice.",
      );
    case "google":
      return tr(
        "已自动配置对话、生图与配音默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for Chat, Image & Voice.",
      );
    case "openrouter":
      return tr(
        "已自动配置对话与生图默认模型，粘贴 Key 即可使用。",
        "Models are selected automatically for Chat & Image.",
      );
    case "anthropic":
    case "deepseek":
      return tr(
        "已自动配置默认对话与编程模型，粘贴 Key 即可使用。",
        "Default chat and coding models are configured automatically.",
      );
    default: {
      const capText = provider.capabilities.map((cap) => getProviderCapabilityLabel(cap)).join(tr("、", ", "));
      return capText
        ? tr(`已自动配置${capText}默认模型，粘贴 Key 即可使用。`, `Models are selected automatically for ${capText}.`)
        : tr("已自动配置默认模型，粘贴 Key 即可使用。", "Models are configured automatically.");
    }
  }
}

export function hasBuiltinProviderAdvancedOverrides(
  provider: Pick<ProviderCatalogEntry, "capabilities" | "speechProtocol">,
  override: BuiltinProviderOverride | undefined,
): boolean {
  if (!override) return false;
  if (override.baseUrl?.trim()) return true;
  if (override.imageModels && override.imageModels.length > 0) return true;
  if (override.speechModels && override.speechModels.length > 0) return true;
  if (override.sfxModels && override.sfxModels.length > 0) return true;
  if (override.musicModels && override.musicModels.length > 0) return true;
  if (override.model3dModels && override.model3dModels.length > 0) return true;
  if (
    provider.capabilities.includes("speech") &&
    override.defaultSpeechVoice?.trim() &&
    !isCuratedSpeechVoiceId(provider.speechProtocol, override.defaultSpeechVoice)
  ) {
    return true;
  }
  return false;
}

export function resolveByokProfileForPreset(
  settings: AiSettings,
  presets: readonly ByokPresetDefinition[],
  presetId: ByokPresetId,
  drafts?: Readonly<Record<string, ByokProviderProfile>>,
): {
  modelId: string;
  baseUrl: string;
  apiProtocol: ByokApiProtocol | "";
  thinkingLevel: ByokThinkingLevel | "";
} {
  const preset = presets.find((p) => p.id === presetId);
  const draft = drafts && Object.hasOwn(drafts, presetId) ? drafts[presetId] : undefined;
  const savedProfile =
    settings.byok.providerProfiles && Object.hasOwn(settings.byok.providerProfiles, presetId)
      ? settings.byok.providerProfiles[presetId]
      : undefined;
  const isCurrentActive =
    settings.byok.presetId === presetId &&
    (!settings.byok.providerId || settings.byok.providerId === (preset?.providerId ?? presetId));

  const modelId =
    draft?.modelId ||
    savedProfile?.modelId ||
    (isCurrentActive ? settings.byok.modelId : "") ||
    preset?.defaultModelId ||
    "gpt-4.1";

  const baseUrl =
    draft?.baseUrl ??
    savedProfile?.baseUrl ??
    (isCurrentActive ? settings.byok.baseUrl ?? "" : "");

  const apiProtocol =
    draft?.apiProtocol ??
    savedProfile?.apiProtocol ??
    (isCurrentActive ? settings.byok.apiProtocol ?? "" : "");

  const thinkingLevel =
    draft?.thinkingLevel ??
    savedProfile?.thinkingLevel ??
    (isCurrentActive ? settings.byok.thinkingLevel ?? "" : "");

  return { modelId, baseUrl, apiProtocol, thinkingLevel };
}

export function resolveByokProfileStorageKey(byok: AiSettings["byok"]): string {
  return byok.providerId || byok.presetId;
}

export function isAiReadyForSettings(
  settings: AiSettings,
  configuredProviders: readonly string[],
): boolean {
  if (settings.activeEngine === "codex-cli") {
    return Boolean(settings.codex.enabled);
  }
  if (settings.activeEngine === "claude-code") {
    return Boolean(settings.claudeCode?.enabled);
  }
  if (settings.activeEngine === "acp-cli") {
    const agentId = settings.acp?.activeAgentId || "antigravity";
    return Boolean(settings.acp?.agents?.[agentId]?.enabled);
  }
  const activeProviderId = settings.byok.providerId;
  const custom = (settings.customProviders ?? []).find((c) => c.id === activeProviderId);
  if (custom) {
    return (
      custom.enabled !== false &&
      custom.capabilities.includes("llm") &&
      (configuredProviders.includes(custom.id) || isLoopbackBaseUrl(custom.baseUrl))
    );
  }
  const builtin = FALLBACK_BUILTIN_PROVIDERS.find((provider) => provider.id === activeProviderId);
  if (settings.providers?.[activeProviderId]?.enabled === false || builtin?.capabilities.includes("llm") === false) {
    return false;
  }
  return configuredProviders.includes(activeProviderId);
}

export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "openai",
  "google",
  "anthropic",
  "deepseek",
  "openrouter",
  "elevenlabs",
  "minimax",
  "fal",
  "voxa3d",
  "tripo",
  "meshy",
  "custom-openai",
  "codex-cli",
  "claude-code",
  "antigravity-cli",
  "pressmake-procedural",
] as const;

export const PROVIDER_CAPABILITY_LABELS: Record<ProviderCapability, string> = {
  llm: "语言",
  image: "图片",
  video: "视频",
  model3d: "3D",
  speech: "配音",
  sfx: "音效",
  music: "音乐",
};

const PROVIDER_CAPABILITY_LABELS_EN: Record<ProviderCapability, string> = {
  llm: "Language",
  image: "Image",
  video: "Video",
  model3d: "3D",
  speech: "Voice",
  sfx: "SFX",
  music: "Music",
};

export function getProviderCapabilityLabel(cap: ProviderCapability): string {
  return (isEnLocale() ? PROVIDER_CAPABILITY_LABELS_EN[cap] : PROVIDER_CAPABILITY_LABELS[cap]) ?? cap;
}

const AUDIO_CAPABILITIES = new Set<ProviderCapability>(["speech", "sfx", "music"]);

const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;

export function isLoopbackBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d+){3}$/.test(host) || host === "[::1]");
  } catch {
    return false;
  }
}

export function audioProviderUrlError(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (!url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === "https:" || isLoopbackBaseUrl(rawUrl))) return null;
  } catch {
    // The form reports the same correction for incomplete audio URLs.
  }
  return tr(
    "音频接口须使用 HTTPS 或本机 HTTP 地址。请在独立输入框填写 API Key，接口地址不要包含参数或账号密码。",
    "Audio endpoints must use HTTPS or a local HTTP address. Put your API key in the key field and omit query parameters or credentials from the URL.",
  );
}

export function slugifyProviderId(displayName: string): string {
  const normalized = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  let slug = normalized.replace(/^[^a-z0-9]+/, "").slice(0, 48);
  if (slug.length < 2) {
    slug = slug.length === 1 ? `${slug}-api` : "custom-provider";
  }
  return slug;
}

export function parseModelIdList(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,，;；]+/)) {
    const item = part.trim().slice(0, 160);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= 32) break;
  }
  return result;
}

export interface CustomProviderFormDraft {
  id: string;
  displayName: string;
  description?: string;
  enabled?: boolean;
  baseUrl: string;
  capabilities: readonly ProviderCapability[];
  llmProtocol?: ByokApiProtocol;
  imageProtocol?: ImageAdapterProtocol;
  speechProtocol?: SpeechAdapterProtocol;
  sfxProtocol?: SfxAdapterProtocol;
  musicProtocol?: MusicAdapterProtocol;
  model3dProtocol?: Model3dAdapterProtocol;
  llmModelsRaw?: string;
  imageModelsRaw?: string;
  speechModelsRaw?: string;
  sfxModelsRaw?: string;
  musicModelsRaw?: string;
  model3dModelsRaw?: string;
  defaultSpeechVoice?: string;
}

export function validateCustomProviderDraft(
  draft: CustomProviderFormDraft,
  existingProviderIds: readonly string[],
  editingId?: string,
): { ok: true; config: CustomProviderConfig } | { ok: false; error: string } {
  const displayName = draft.displayName.trim();
  if (!displayName || displayName.length > 80) {
    return { ok: false, error: tr("请填写 1~80 字的服务商名称", "Enter a provider name (1–80 characters)") };
  }
  const id = (draft.id.trim() || slugifyProviderId(displayName)).toLowerCase();
  if (!CUSTOM_PROVIDER_ID_RE.test(id)) {
    return { ok: false, error: tr("服务商 ID 需为 2~48 位小写字母、数字或 ._-，且以字母或数字开头", "Provider ID must be 2–48 lowercase letters, numbers, or ._- starting with a letter or digit") };
  }
  const normalizedEditing = editingId?.toLowerCase();
  if (id !== normalizedEditing) {
    if (BUILTIN_PROVIDER_IDS.includes(id)) {
      return { ok: false, error: tr(`服务商 ID「${id}」与内置服务商重名，请更换其他 ID`, `Provider ID "${id}" conflicts with a built-in provider — choose another ID`) };
    }
    if (existingProviderIds.some((existing) => existing.toLowerCase() === id)) {
      return { ok: false, error: tr(`服务商 ID「${id}」已存在，请使用唯一 ID`, `Provider ID "${id}" already exists — choose a unique ID`) };
    }
  }
  const baseUrl = draft.baseUrl.trim();
  if (!/^https?:\/\/\S+/i.test(baseUrl) || baseUrl.length > 512) {
    return { ok: false, error: tr("Base URL 必须以 http:// 或 https:// 开头", "Base URL must start with http:// or https://") };
  }
  try {
    new URL(baseUrl);
  } catch {
    return { ok: false, error: tr("Base URL 格式无效，请填写完整地址（例如 https://api.example.com/v1）", "Invalid Base URL format — enter a complete URL (e.g. https://api.example.com/v1)") };
  }
  const capabilities = Array.from(new Set(draft.capabilities));
  if (capabilities.length === 0) {
    return { ok: false, error: tr("请至少选择一项支持的能力（语言 / 3D / 图片 / 配音 / 音效 / 音乐）", "Select at least one capability (Language / 3D / Image / Voice / SFX / Music)") };
  }
  if (capabilities.some((capability) => AUDIO_CAPABILITIES.has(capability))) {
    const error = audioProviderUrlError(baseUrl);
    if (error) return { ok: false, error };
  }
  const llmModels = parseModelIdList(draft.llmModelsRaw ?? "");
  const imageModels = parseModelIdList(draft.imageModelsRaw ?? "");
  const speechModels = parseModelIdList(draft.speechModelsRaw ?? "");
  const sfxModels = parseModelIdList(draft.sfxModelsRaw ?? "");
  const musicModels = parseModelIdList(draft.musicModelsRaw ?? "");
  const model3dModels = parseModelIdList(draft.model3dModelsRaw ?? "");
  const defaultSpeechVoice = draft.defaultSpeechVoice?.trim().slice(0, 64) || undefined;
  const description = draft.description?.trim().slice(0, 200) || undefined;

  const config: CustomProviderConfig = {
    id,
    displayName,
    ...(description ? { description } : {}),
    enabled: draft.enabled ?? true,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    capabilities,
    llmProtocol: draft.llmProtocol ?? "openai-completions",
    ...(capabilities.includes("image")
      ? { imageProtocol: draft.imageProtocol ?? "openai-images" }
      : {}),
    ...(capabilities.includes("speech")
      ? { speechProtocol: draft.speechProtocol ?? "openai-speech" }
      : {}),
    ...(capabilities.includes("sfx")
      ? { sfxProtocol: draft.sfxProtocol ?? "openai-compat-sfx" }
      : {}),
    ...(capabilities.includes("music")
      ? { musicProtocol: draft.musicProtocol ?? "openai-compat-music" }
      : {}),
    ...(capabilities.includes("model3d")
      ? { model3dProtocol: draft.model3dProtocol ?? "tripo-3d" }
      : {}),
    llmModels: capabilities.includes("llm") ? llmModels : [],
    imageModels: capabilities.includes("image") ? imageModels : [],
    speechModels: capabilities.includes("speech") ? speechModels : [],
    sfxModels: capabilities.includes("sfx") ? sfxModels : [],
    musicModels: capabilities.includes("music") ? musicModels : [],
    model3dModels: capabilities.includes("model3d") ? model3dModels : [],
    ...(capabilities.includes("speech") && defaultSpeechVoice ? { defaultSpeechVoice } : {}),
  };
  return { ok: true, config };
}

export function matchesProviderCapabilityFilter(
  provider: ProviderCatalogEntry,
  filter: ProviderCapabilityFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "audio") {
    return provider.capabilities.some((cap) => AUDIO_CAPABILITIES.has(cap));
  }
  return provider.capabilities.includes(filter);
}

export function filterProvidersCatalog(
  providers: readonly ProviderCatalogEntry[],
  opts: { filter: ProviderCapabilityFilter; query?: string },
): { connected: ProviderCatalogEntry[]; available: ProviderCatalogEntry[] } {
  const q = (opts.query ?? "").trim().toLowerCase();
  const connected: ProviderCatalogEntry[] = [];
  const available: ProviderCatalogEntry[] = [];
  for (const p of providers) {
    if (!matchesProviderCapabilityFilter(p, opts.filter)) continue;
    if (q) {
      const capText = p.capabilities.map((c) => `${PROVIDER_CAPABILITY_LABELS[c] ?? c} ${PROVIDER_CAPABILITY_LABELS_EN[c] ?? c}`).join(" ");
      const haystack = [
        p.id,
        p.displayName,
        p.description,
        p.statusHint ?? "",
        capText,
        ...p.llmModels,
        ...p.imageModels,
        ...p.speechModels,
        ...(p.sfxModels ?? []),
        ...(p.musicModels ?? []),
        ...(p.model3dModels ?? []),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) continue;
    }
    if (p.connected) connected.push(p);
    else available.push(p);
  }
  return { connected, available };
}

export function encodeMediaModelRef(ref: MediaModelRef | null | undefined): string {
  if (!ref?.providerId || !ref?.modelId) return "";
  return `${ref.providerId}::${ref.modelId}`;
}

export function decodeMediaModelRef(raw: string): MediaModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf("::");
  if (idx <= 0 || idx >= trimmed.length - 2) return null;
  const providerId = trimmed.slice(0, idx).trim();
  const modelId = trimmed.slice(idx + 2).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function applyMediaDefaultChange(
  settings: AiSettings,
  capability: MediaDefaultCapabilityKey,
  ref: MediaModelRef | null,
): AiSettings {
  const prevDefaults: MediaDefaults = { ...(settings.mediaDefaults ?? {}) };
  prevDefaults[capability] = ref;
  return {
    ...settings,
    mediaDefaults: prevDefaults,
  };
}

export function removeCustomProviderFromSettings(
  settings: AiSettings,
  providerId: string,
): AiSettings {
  const nextCustom = (settings.customProviders ?? []).filter((c) => c.id !== providerId);
  const prevDefaults = settings.mediaDefaults;
  let nextDefaults: MediaDefaults | undefined = prevDefaults ? { ...prevDefaults } : undefined;
  if (nextDefaults) {
    const keys: readonly MediaDefaultCapabilityKey[] = [
      "image",
      "video",
      "model3d",
      "speech",
      "sfx",
      "music",
    ];
    for (const k of keys) {
      if (nextDefaults[k]?.providerId === providerId) {
        nextDefaults[k] = null;
      }
    }
  }
  let nextByok = settings.byok;
  if (settings.byok.providerId === providerId) {
    const nextProfiles = { ...(settings.byok.providerProfiles ?? {}) };
    delete nextProfiles[providerId];
    nextByok = {
      presetId: "openai",
      providerId: "openai",
      modelId: nextProfiles.openai?.modelId ?? "gpt-4.1",
      providerProfiles: nextProfiles,
    };
  }
  return {
    ...settings,
    byok: nextByok,
    customProviders: nextCustom,
    ...(nextDefaults ? { mediaDefaults: nextDefaults } : {}),
  };
}

export function resolveEffectiveImageModel(
  caps: MediaCapabilitiesStatus | null,
  overrideValue: string,
): CapabilityModelOption | null {
  if (!caps) return null;
  const list = caps.availableModels.image;
  const ref = decodeMediaModelRef(overrideValue);
  if (ref) {
    const matched = list.find((m) => m.providerId === ref.providerId && m.modelId === ref.modelId);
    if (matched) return matched;
    const providerEntry = caps.providers.find((p) => p.id === ref.providerId);
    if (providerEntry) {
      const provider = list.find((entry) => entry.providerId === ref.providerId);
      const endpoint = providerEntry.baseUrl ? { providers: { [ref.providerId]: { baseUrl: providerEntry.baseUrl } } } : undefined;
      if (provider && providerEntry.builtIn && isStockBuiltinImageProvider(ref.providerId, endpoint)) {
        const migrated = migrateBuiltinImageModelRef(ref, endpoint);
        if (migrated.migrated) {
          return list.find((entry) => entry.providerId === ref.providerId && entry.modelId === migrated.ref.modelId) ??
            { ...provider, modelId: migrated.ref.modelId, displayName: migrated.ref.modelId };
        }
      } else if (provider) {
        return { ...provider, modelId: ref.modelId, displayName: ref.modelId };
      }
    }
  }
  return caps.resolvedDefaults.image ?? list[0] ?? null;
}

export function resolveEffectiveSpeechModel(
  caps: MediaCapabilitiesStatus | null,
  overrideValue: string,
): CapabilityModelOption | null {
  if (!caps) return null;
  const list = caps.availableModels.speech;
  const ref = decodeMediaModelRef(overrideValue);
  if (ref) {
    const matched = list.find((m) => m.providerId === ref.providerId && m.modelId === ref.modelId);
    if (matched) return matched;
  }
  return caps.resolvedDefaults.speech ?? list[0] ?? null;
}

export function resolveSpeechVoiceOptions(model: CapabilityModelOption | null): {
  voices: readonly CapabilityVoiceOption[];
  supportsFreeform: boolean;
  defaultVoice: string;
} {
  if (!model) {
    return { voices: [], supportsFreeform: true, defaultVoice: "" };
  }
  let voices: readonly CapabilityVoiceOption[] = model.voices ?? [];
  if (voices.length === 0) {
    if (model.protocol === "gemini-tts") {
      voices = GEMINI_TTS_VOICES;
    } else if (model.protocol === "elevenlabs-tts") {
      voices = ELEVENLABS_SPEECH_VOICES;
    } else if (model.protocol === "minimax-tts") {
      voices = MINIMAX_SPEECH_VOICES;
    } else if (model.protocol === "openai-speech" && model.providerId === "openai") {
      voices = OPENAI_SPEECH_VOICES;
    }
  }
  const supportsFreeform =
    Boolean(model.supportsFreeformVoice) ||
    voices.length === 0 ||
    model.protocol === "openai-speech" ||
    model.protocol === "minimax-tts";
  const defaultVoice =
    voices[0]?.id ??
    (model.protocol === "gemini-tts"
      ? "Sadaltager"
      : model.protocol === "minimax-tts"
        ? AUDIO_PROVIDER_DEFAULTS.minimax.voice
        : model.protocol === "elevenlabs-tts"
          ? "JBFqnCBsd6RMkjVDRZzb"
          : "coral");
  return { voices, supportsFreeform, defaultVoice };
}

export const CUSTOM_SPEECH_VOICE_SENTINEL = "__custom__";

export function resolveTtsVoiceUiSelection(opts: {
  prevVoice: string;
  configuredDefaultVoice: string;
  voiceSpec: {
    voices: readonly CapabilityVoiceOption[];
    supportsFreeform: boolean;
    defaultVoice: string;
  };
}): {
  selectValue: string;
  useCustomInput: boolean;
  customInputValue?: string;
} {
  const { prevVoice, configuredDefaultVoice, voiceSpec } = opts;
  const trimmedConfigured = configuredDefaultVoice.trim();
  if (voiceSpec.voices.length === 0) {
    return {
      selectValue: "",
      useCustomInput: true,
      ...(trimmedConfigured ? { customInputValue: trimmedConfigured } : {}),
    };
  }
  if (prevVoice === CUSTOM_SPEECH_VOICE_SENTINEL && voiceSpec.supportsFreeform) {
    return { selectValue: CUSTOM_SPEECH_VOICE_SENTINEL, useCustomInput: true };
  }
  if (prevVoice && voiceSpec.voices.some((v) => v.id === prevVoice)) {
    return { selectValue: prevVoice, useCustomInput: false };
  }
  if (trimmedConfigured && voiceSpec.voices.some((v) => v.id === trimmedConfigured)) {
    return { selectValue: trimmedConfigured, useCustomInput: false };
  }
  if (trimmedConfigured && voiceSpec.supportsFreeform) {
    return {
      selectValue: CUSTOM_SPEECH_VOICE_SENTINEL,
      useCustomInput: true,
      customInputValue: trimmedConfigured,
    };
  }
  return { selectValue: voiceSpec.voices[0]!.id, useCustomInput: false };
}

export function getDefaultCustomImageModels(proto: ImageAdapterProtocol): string[] {
  return getDefaultCustomImageModelsForProtocol(proto);
}

function getDefaultCustomSpeechModels(proto: SpeechAdapterProtocol): string[] {
  if (proto === "gemini-tts") return ["gemini-3.1-flash-tts-preview"];
  if (proto === "elevenlabs-tts") return ["eleven_flash_v2_5"];
  if (proto === "minimax-tts") return [AUDIO_PROVIDER_DEFAULTS.minimax.speechModel];
  return ["tts-1"];
}

function getDefaultCustomSfxModels(proto: SfxAdapterProtocol): string[] {
  if (proto === "procedural-wav") return ["procedural-sfx"];
  if (proto === "elevenlabs-sfx") return ["eleven_text_to_sound_v3"];
  if (proto === "fal-sfx") return [AUDIO_PROVIDER_DEFAULTS.fal.model];
  return ["sfx-1"];
}

function getDefaultCustomMusicModels(proto: MusicAdapterProtocol): string[] {
  if (proto === "procedural-wav") return ["procedural-bgm"];
  if (proto === "elevenlabs-music") return ["music_v2_5"];
  if (proto === "minimax-music") return [AUDIO_PROVIDER_DEFAULTS.minimax.musicModel];
  if (proto === "fal-music") return [AUDIO_PROVIDER_DEFAULTS.fal.model];
  return ["music-1"];
}

function getDefaultCustomModel3dModels(proto: Model3dAdapterProtocol): string[] {
  if (proto === "voxa-3d-mcp") return ["textured"];
  if (proto === "meshy-3d") return ["meshy-6"];
  return ["v3.0-20250812"];
}

interface BuiltinFallbackProviderSpec {
  id: string;
  displayName: string;
  description: string;
  kind: ProviderCatalogEntry["kind"];
  requiresSecret: boolean;
  capabilities: ProviderCapability[];
  baseUrl?: string;
  llmProtocol?: ByokApiProtocol;
  imageProtocol?: ImageAdapterProtocol;
  speechProtocol?: SpeechAdapterProtocol;
  sfxProtocol?: SfxAdapterProtocol;
  musicProtocol?: MusicAdapterProtocol;
  model3dProtocol?: Model3dAdapterProtocol;
  llmModels: string[];
  imageModels: string[];
  speechModels: string[];
  sfxModels?: string[];
  musicModels?: string[];
  model3dModels?: string[];
  defaultSpeechVoice?: string;
}

const FALLBACK_BUILTIN_PROVIDERS: readonly BuiltinFallbackProviderSpec[] = [
  {
    id: "openai",
    displayName: "OpenAI",
    description: "GPT 对话、GPT Image 生图与 OpenAI 语音合成",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://api.openai.com/v1",
    llmProtocol: "openai-responses",
    imageProtocol: "openai-images",
    speechProtocol: "openai-speech",
    llmModels: ["gpt-4.1", "gpt-4.1-mini", "o3"],
    imageModels: [...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openai],
    speechModels: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
    defaultSpeechVoice: "coral",
  },
  {
    id: "google",
    displayName: "Google Gemini",
    description: "Gemini 对话、原生生图与多音色配音",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    llmProtocol: "google-generative-ai",
    imageProtocol: "gemini-image",
    speechProtocol: "gemini-tts",
    llmModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    imageModels: [...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.google],
    speechModels: ["gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"],
    defaultSpeechVoice: "Sadaltager",
  },
  {
    id: "anthropic",
    displayName: "Anthropic (Claude)",
    description: "Claude 系列编程与游戏创作模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.anthropic.com",
    llmProtocol: "anthropic-messages",
    llmModels: ["claude-sonnet-4-6", "claude-opus-4-6"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    description: "高性价比代码与逻辑推理模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.deepseek.com",
    llmProtocol: "openai-completions",
    llmModels: ["deepseek-chat", "deepseek-reasoner"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    description: "统一聚合路由，支持多家对话与生图模型",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["llm", "image"],
    baseUrl: "https://openrouter.ai/api/v1",
    llmProtocol: "openai-completions",
    imageProtocol: "openrouter-chat-image",
    llmModels: ["anthropic/claude-sonnet-4", "google/gemini-2.5-pro"],
    imageModels: [...REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openrouter],
    speechModels: [],
  },
  {
    id: "elevenlabs",
    displayName: "ElevenLabs",
    description: "高保真游戏配音（TTS）、AI 音效（SFX v3）与背景音乐（BGM）",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["speech", "sfx", "music"],
    baseUrl: "https://api.elevenlabs.io/v1",
    speechProtocol: "elevenlabs-tts",
    sfxProtocol: "elevenlabs-sfx",
    musicProtocol: "elevenlabs-music",
    llmModels: [],
    imageModels: [],
    speechModels: ["eleven_flash_v2_5", "eleven_v4"],
    sfxModels: ["eleven_text_to_sound_v3", "eleven_text_to_sound_v2"],
    musicModels: ["music_v2_5", "music_v1"],
    defaultSpeechVoice: "JBFqnCBsd6RMkjVDRZzb",
  },
  {
    id: "minimax",
    displayName: "MiniMax 音频",
    description: "支持中文和英文角色配音，以及多种风格的游戏背景音乐生成",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["speech", "music"],
    baseUrl: AUDIO_PROVIDER_DEFAULTS.minimax.baseUrl,
    speechProtocol: "minimax-tts",
    musicProtocol: "minimax-music",
    llmModels: [],
    imageModels: [],
    speechModels: [AUDIO_PROVIDER_DEFAULTS.minimax.speechModel, "speech-02-turbo"],
    musicModels: [AUDIO_PROVIDER_DEFAULTS.minimax.musicModel, "music-2.6"],
    defaultSpeechVoice: AUDIO_PROVIDER_DEFAULTS.minimax.voice,
  },
  {
    id: "fal",
    displayName: "fal.ai 音效与音乐",
    description: "用文字描述快速生成游戏音效和可循环背景音乐",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["sfx", "music"],
    baseUrl: AUDIO_PROVIDER_DEFAULTS.fal.baseUrl,
    sfxProtocol: "fal-sfx",
    musicProtocol: "fal-music",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    sfxModels: [
      AUDIO_PROVIDER_DEFAULTS.fal.model,
      AUDIO_PROVIDER_DEFAULTS.fal.sfxModel,
    ],
    musicModels: [
      AUDIO_PROVIDER_DEFAULTS.fal.model,
      AUDIO_PROVIDER_DEFAULTS.fal.musicModel,
    ],
  },
  {
    id: "voxa3d",
    displayName: "Voxa 3D (MCP)",
    description: "通过 Voxa3D MCP 生成 PBR 3D 模型 (.glb)，支持文生 3D / 图生 3D 与免费面数优化导出",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://voxa3d.ai/mcp",
    model3dProtocol: "voxa-3d-mcp",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["textured", "mesh", "lowpoly_textured", "lowpoly"],
  },
  {
    id: "tripo",
    displayName: "Tripo 3D",
    description: "文本/图片生成游戏就绪 PBR glTF (.glb) 3D 资产",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://openapi.tripo3d.ai/v3",
    model3dProtocol: "tripo-3d",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["v3.0-20250812", "v3.1-20260211", "P2-20260801"],
  },
  {
    id: "meshy",
    displayName: "Meshy 3D",
    description: "文本/图片转 3D 网格与 PBR 贴图（.glb）",
    kind: "byok-cloud",
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://api.meshy.ai/openapi/v1",
    model3dProtocol: "meshy-3d",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["meshy-6", "meshy-7", "meshy-t2.5"],
  },
  {
    id: "codex-cli",
    displayName: "Codex CLI",
    description: "复用本机已登录的 Codex CLI，免 API Key",
    kind: "local-cli",
    requiresSecret: false,
    capabilities: ["llm", "image"],
    imageProtocol: "codex-cli",
    llmModels: [],
    imageModels: ["codex-image"],
    speechModels: [],
  },
  {
    id: "claude-code",
    displayName: "Claude Code CLI",
    description: "复用本机已登录的 Claude Code CLI，免 API Key",
    kind: "local-cli",
    requiresSecret: false,
    capabilities: ["llm"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "antigravity-cli",
    displayName: "Antigravity CLI",
    description: "复用本机已登录的 Google Antigravity CLI（ACP），免 API Key",
    kind: "local-cli",
    requiresSecret: false,
    capabilities: ["llm"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "pressmake-procedural",
    displayName: "内置程序化音频",
    description: "离线零依赖实时合成游戏音效（SFX）与背景音乐（BGM）",
    kind: "local-builtin",
    requiresSecret: false,
    capabilities: ["sfx", "music"],
    sfxProtocol: "procedural-wav",
    musicProtocol: "procedural-wav",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    sfxModels: ["procedural-sfx"],
    musicModels: ["procedural-bgm"],
  },
];

export function buildFallbackMediaCapabilities(
  rawSettings: AiSettings,
  configuredProviders: readonly string[],
  codexStatus?: CodexDiscoveryStatus | null,
  claudeStatus?: ClaudeCodeDiscoveryStatus | null,
  antigravityStatus?: AcpDiscoveryStatus | null,
  unreadableSecretProviders?: readonly string[],
): MediaCapabilitiesStatus {
  const settings = migrateDeprecatedBuiltinImageSettings(rawSettings).settings;
  const configuredSet = new Set(configuredProviders);
  const unreadableSet = new Set<string>();
  for (const id of unreadableSecretProviders ?? []) {
    if (!configuredSet.has(id)) unreadableSet.add(id);
  }
  const providers: ProviderCatalogEntry[] = [];
  const availableImage: CapabilityModelOption[] = [];
  const availableSpeech: CapabilityModelOption[] = [];
  const availableSfx: CapabilityModelOption[] = [];
  const availableMusic: CapabilityModelOption[] = [];
  const availableModel3d: CapabilityModelOption[] = [];

  for (const def of FALLBACK_BUILTIN_PROVIDERS) {
    const override = settings.providers?.[def.id];
    const hasSecret = configuredSet.has(def.id);
    const secretUnreadable = !hasSecret && unreadableSet.has(def.id);
    let connected = false;
    let enabled = override?.enabled ?? true;
    let statusHint: string | undefined;

    if (def.kind === "byok-cloud") {
      const loopbackOverride = Boolean(override?.baseUrl?.trim() && isLoopbackBaseUrl(override.baseUrl.trim()));
      connected = hasSecret || loopbackOverride;
      statusHint = hasSecret
        ? tr("已存 Key", "Key saved")
        : loopbackOverride
          ? tr("本机免 Key 已连接", "Connected locally (no key)")
          : secretUnreadable
            ? formatUnreadableSecretShortStatus()
            : tr("未配置 Key", "Key not configured");
    } else if (def.id === "codex-cli") {
      const cliReady = Boolean(codexStatus?.found && codexStatus.compatible && codexStatus.signedIn);
      enabled = Boolean(settings.codex.enabled);
      connected = enabled || cliReady;
      statusHint = cliReady
        ? tr(`本机已就绪${codexStatus?.version ? ` (${codexStatus.version})` : ""}`, `Local ready${codexStatus?.version ? ` (${codexStatus.version})` : ""}`)
        : enabled
          ? tr("已启用", "Enabled")
          : tr("本机 CLI 未就绪", "Local CLI not ready");
    } else if (def.id === "claude-code") {
      const cliReady = Boolean(claudeStatus?.found && claudeStatus.compatible && claudeStatus.signedIn);
      enabled = Boolean(settings.claudeCode?.enabled);
      connected = enabled || cliReady;
      statusHint = cliReady
        ? tr(`本机已就绪${claudeStatus?.version ? ` (${claudeStatus.version})` : ""}`, `Local ready${claudeStatus?.version ? ` (${claudeStatus.version})` : ""}`)
        : enabled
          ? tr("已启用", "Enabled")
          : tr("本机 CLI 未就绪", "Local CLI not ready");
    } else if (def.id === "antigravity-cli") {
      const cliReady = Boolean(
        antigravityStatus?.found && antigravityStatus.compatible && antigravityStatus.signedIn,
      );
      enabled = Boolean(settings.acp?.agents?.antigravity?.enabled);
      connected = enabled || cliReady;
      statusHint = cliReady
        ? tr(`本机已就绪${antigravityStatus?.version ? ` (${antigravityStatus.version})` : ""}`, `Local ready${antigravityStatus?.version ? ` (${antigravityStatus.version})` : ""}`)
        : enabled
          ? tr("已启用", "Enabled")
          : tr("本机 CLI 未就绪", "Local CLI not ready");
    } else if (def.kind === "local-builtin") {
      connected = true;
      enabled = override?.enabled ?? true;
      statusHint = tr("内置离线可用", "Built-in offline");
    }

    const imageModels = resolveBuiltinImageModelList(def.id, def.imageModels, settings);
    const speechModels =
      override?.speechModels && override.speechModels.length > 0 ? override.speechModels : def.speechModels;
    const sfxModels =
      override?.sfxModels && override.sfxModels.length > 0 ? override.sfxModels : (def.sfxModels ?? []);
    const musicModels =
      override?.musicModels && override.musicModels.length > 0 ? override.musicModels : (def.musicModels ?? []);
    const model3dModels =
      override?.model3dModels && override.model3dModels.length > 0 ? override.model3dModels : (def.model3dModels ?? []);
    const baseUrl = override?.baseUrl?.trim() || def.baseUrl;
    const defaultSpeechVoice = override?.defaultSpeechVoice?.trim() || def.defaultSpeechVoice;

    const localizedDisplayName =
      def.id === "minimax"
        ? tr("MiniMax 音频", "MiniMax Audio")
        : def.id === "fal"
          ? tr("fal.ai 音效与音乐", "fal.ai SFX & Music")
          : def.id === "pressmake-procedural"
            ? tr("内置程序化音频", "Built-in Procedural Audio")
            : def.displayName;
    providers.push({
      id: def.id,
      displayName: localizedDisplayName,
      description: def.description,
      kind: def.kind,
      builtIn: true,
      connected,
      enabled,
      hasSecret,
      ...(secretUnreadable ? { secretUnreadable: true } : {}),
      requiresSecret: def.requiresSecret,
      capabilities: [...def.capabilities],
      ...(baseUrl ? { baseUrl } : {}),
      ...(def.llmProtocol ? { llmProtocol: def.llmProtocol } : {}),
      ...(def.imageProtocol ? { imageProtocol: def.imageProtocol } : {}),
      ...(def.speechProtocol ? { speechProtocol: def.speechProtocol } : {}),
      ...(def.sfxProtocol ? { sfxProtocol: def.sfxProtocol } : {}),
      ...(def.musicProtocol ? { musicProtocol: def.musicProtocol } : {}),
      ...(def.model3dProtocol ? { model3dProtocol: def.model3dProtocol } : {}),
      llmModels: [...def.llmModels],
      imageModels: [...imageModels],
      speechModels: [...speechModels],
      sfxModels: [...sfxModels],
      musicModels: [...musicModels],
      model3dModels: [...model3dModels],
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
      ...(statusHint ? { statusHint } : {}),
    });

    const codexImageAllowed = def.id !== "codex-cli" || Boolean(settings.codex.imageGenerationEnabled);
    if (connected && enabled && def.imageProtocol && codexImageAllowed) {
      for (const modelId of imageModels) {
        availableImage.push({
          providerId: def.id,
          providerName: localizedDisplayName,
          modelId,
          displayName: modelId === "codex-image" ? tr("Codex 原生生图", "Codex Native Image") : modelId,
          capability: "image",
          protocol: def.imageProtocol,
        });
      }
    }
    if (connected && enabled && def.speechProtocol) {
      const voices =
        def.speechProtocol === "gemini-tts"
          ? [...GEMINI_TTS_VOICES]
          : def.speechProtocol === "elevenlabs-tts"
            ? [...ELEVENLABS_SPEECH_VOICES]
            : def.speechProtocol === "minimax-tts"
              ? [...MINIMAX_SPEECH_VOICES]
              : [...OPENAI_SPEECH_VOICES];
      for (const modelId of speechModels) {
        availableSpeech.push({
          providerId: def.id,
          providerName: def.displayName,
          modelId,
          displayName: modelId,
          capability: "speech",
          protocol: def.speechProtocol,
          voices,
          supportsFreeformVoice:
            def.speechProtocol === "openai-speech" ||
            def.speechProtocol === "elevenlabs-tts" ||
            def.speechProtocol === "minimax-tts",
        });
      }
    }
    if (connected && enabled && def.sfxProtocol) {
      for (const modelId of sfxModels) {
        availableSfx.push({
          providerId: def.id,
          providerName: localizedDisplayName,
          modelId,
          displayName: def.id === "pressmake-procedural" ? tr("内置程序化音效", "Built-in Procedural SFX") : modelId,
          capability: "sfx",
          protocol: def.sfxProtocol,
        });
      }
    }
    if (connected && enabled && def.musicProtocol) {
      for (const modelId of musicModels) {
        availableMusic.push({
          providerId: def.id,
          providerName: localizedDisplayName,
          modelId,
          displayName: def.id === "pressmake-procedural" ? tr("内置程序化音乐", "Built-in Procedural BGM") : modelId,
          capability: "music",
          protocol: def.musicProtocol,
        });
      }
    }
    if (connected && enabled && def.model3dProtocol) {
      for (const modelId of model3dModels) {
        availableModel3d.push({
          providerId: def.id,
          providerName: def.displayName,
          modelId,
          displayName: modelId,
          capability: "model3d",
          protocol: def.model3dProtocol,
        });
      }
    }
  }

  for (const custom of settings.customProviders ?? []) {
    if (providers.some((provider) => provider.id === custom.id)) continue;
    const hasSecret = configuredSet.has(custom.id);
    const secretUnreadable = !hasSecret && unreadableSet.has(custom.id);
    const keylessLoopback = isLoopbackBaseUrl(custom.baseUrl);
    const connected = hasSecret || keylessLoopback;
    const enabled = custom.enabled !== false;
    const effectiveCapabilities = Array.from(
      new Set<ProviderCapability>([
        ...custom.capabilities,
        ...(custom.speechProtocol ? (["speech"] as const) : []),
        ...(custom.sfxProtocol ? (["sfx"] as const) : []),
        ...(custom.musicProtocol ? (["music"] as const) : []),
      ]),
    );
    const sfxProtocol = effectiveCapabilities.includes("sfx")
      ? (custom.sfxProtocol ?? "openai-compat-sfx")
      : custom.sfxProtocol;
    const musicProtocol = effectiveCapabilities.includes("music")
      ? (custom.musicProtocol ?? "openai-compat-music")
      : custom.musicProtocol;
    const imageProtocol = effectiveCapabilities.includes("image")
      ? (custom.imageProtocol ?? "openai-images")
      : custom.imageProtocol;
    const imageModels = imageProtocol && effectiveCapabilities.includes("image") && !custom.imageModels.length
      ? getDefaultCustomImageModels(imageProtocol)
      : custom.imageModels;
    providers.push({
      id: custom.id,
      displayName: custom.displayName,
      description: custom.description?.trim() || custom.baseUrl,
      kind: "custom",
      builtIn: false,
      connected,
      enabled,
      hasSecret,
      ...(secretUnreadable ? { secretUnreadable: true } : {}),
      requiresSecret: !keylessLoopback,
      capabilities: effectiveCapabilities,
      baseUrl: custom.baseUrl,
      llmProtocol: custom.llmProtocol,
      ...(imageProtocol ? { imageProtocol } : {}),
      ...(custom.speechProtocol ? { speechProtocol: custom.speechProtocol } : {}),
      ...(sfxProtocol ? { sfxProtocol } : {}),
      ...(musicProtocol ? { musicProtocol } : {}),
      ...(custom.model3dProtocol ? { model3dProtocol: custom.model3dProtocol } : {}),
      llmModels: [...(custom.llmModels ?? [])],
      imageModels: [...imageModels],
      speechModels: [...(custom.speechModels ?? [])],
      sfxModels: [...(custom.sfxModels ?? [])],
      musicModels: [...(custom.musicModels ?? [])],
      model3dModels: [...(custom.model3dModels ?? [])],
      ...(custom.defaultSpeechVoice ? { defaultSpeechVoice: custom.defaultSpeechVoice } : {}),
      statusHint: hasSecret
        ? tr("已存 Key", "Key saved")
        : keylessLoopback
          ? tr("本机免 Key", "Local (no key)")
          : secretUnreadable
            ? formatUnreadableSecretShortStatus()
            : tr("未配置 Key", "Key not configured"),
    });

    if (connected && enabled && effectiveCapabilities.includes("image") && imageProtocol) {
      for (const modelId of imageModels) {
        availableImage.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "image",
          protocol: imageProtocol,
        });
      }
    }
    if (connected && enabled && effectiveCapabilities.includes("speech")) {
      const proto = custom.speechProtocol ?? "openai-speech";
      const speeches =
        custom.speechModels.length > 0
          ? custom.speechModels
          : getDefaultCustomSpeechModels(proto);
      const voices =
        proto === "gemini-tts"
          ? [...GEMINI_TTS_VOICES]
          : proto === "elevenlabs-tts"
            ? [...ELEVENLABS_SPEECH_VOICES]
            : proto === "minimax-tts"
              ? [...MINIMAX_SPEECH_VOICES]
              : [...OPENAI_SPEECH_VOICES];
      for (const modelId of speeches) {
        availableSpeech.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "speech",
          protocol: proto,
          voices,
          supportsFreeformVoice: true,
        });
      }
    }
    if (connected && enabled && effectiveCapabilities.includes("sfx") && sfxProtocol) {
      const sfxList =
        (custom.sfxModels ?? []).length > 0
          ? custom.sfxModels
          : getDefaultCustomSfxModels(sfxProtocol);
      for (const modelId of sfxList) {
        availableSfx.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "sfx",
          protocol: sfxProtocol,
        });
      }
    }
    if (connected && enabled && effectiveCapabilities.includes("music") && musicProtocol) {
      const musicList =
        (custom.musicModels ?? []).length > 0
          ? custom.musicModels
          : getDefaultCustomMusicModels(musicProtocol);
      for (const modelId of musicList) {
        availableMusic.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "music",
          protocol: musicProtocol,
        });
      }
    }
    if (connected && enabled && effectiveCapabilities.includes("model3d")) {
      const proto = custom.model3dProtocol ?? "tripo-3d";
      const models3d =
        (custom.model3dModels ?? []).length > 0
          ? custom.model3dModels
          : getDefaultCustomModel3dModels(proto);
      for (const modelId of models3d) {
        availableModel3d.push({
          providerId: custom.id,
          providerName: custom.displayName,
          modelId,
          displayName: modelId,
          capability: "model3d",
          protocol: proto,
        });
      }
    }
  }

  const pickDefault = (
    list: readonly CapabilityModelOption[],
    configured: MediaModelRef | null | undefined,
    preferNonProcedural = false,
  ): CapabilityModelOption | null => {
    if (configured) {
      const found = list.find(
        (m) => m.providerId === configured.providerId && m.modelId === configured.modelId,
      );
      if (found) return found;
      const provider = list.find((m) => m.providerId === configured.providerId);
      if (provider && (preferNonProcedural || provider.capability === "image")) {
        return { ...provider, modelId: configured.modelId, displayName: configured.modelId };
      }
    }
    if (preferNonProcedural) {
      const external = list.find((m) => m.protocol !== "procedural-wav");
      if (external) return external;
    }
    return list[0] ?? null;
  };

  const defaults = settings.mediaDefaults ?? {};
  const configuredImage = resolveConfiguredImageModel(settings);
  let resolvedImage = pickDefault(availableImage, configuredImage);
  if (resolvedImage?.providerId === "google") {
    resolvedImage = pickDefault(availableImage, resolveLegacyAutoGeminiModel(settings) ?? configuredImage);
  }
  const resolvedSpeech = pickDefault(availableSpeech, defaults.speech);
  const resolvedSfx = pickDefault(availableSfx, defaults.sfx, true);
  const resolvedMusic = pickDefault(availableMusic, defaults.music, true);
  const resolvedModel3d = pickDefault(availableModel3d, defaults.model3d);

  return {
    providers,
    unreadableSecretProviders: [...unreadableSet].sort(),
    availableModels: {
      image: availableImage,
      video: [],
      model3d: availableModel3d,
      speech: availableSpeech,
      sfx: availableSfx,
      music: availableMusic,
    },
    resolvedDefaults: {
      image: resolvedImage,
      video: null,
      model3d: resolvedModel3d,
      speech: resolvedSpeech,
      sfx: resolvedSfx,
      music: resolvedMusic,
    },
    configuredDefaults: {
      ...defaults,
      ...(configuredImage !== undefined ? { image: configuredImage } : {}),
    },
    imageAvailable: availableImage.length > 0,
    speechAvailable: availableSpeech.length > 0,
    sfxAvailable: availableSfx.length > 0,
    musicAvailable: availableMusic.length > 0,
    videoAvailable: false,
    model3dAvailable: availableModel3d.length > 0,
  };
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  activeEngine: "pi-byok",
  byok: {
    presetId: "openai",
    providerId: "openai",
    modelId: "gpt-4.1",
    providerProfiles: {},
  },
  codex: {
    enabled: false,
    imageGenerationEnabled: true,
    webSearchMode: "cached",
    projectPermissions: {},
  },
  claudeCode: {
    ...DEFAULT_CLAUDE_CODE_SETTINGS,
  },
  acp: {
    activeAgentId: DEFAULT_ACP_SETTINGS.activeAgentId,
    agents: {
      antigravity: { ...DEFAULT_ACP_AGENT_SETTINGS },
    },
  },
  providers: {},
  customProviders: [],
  mediaDefaults: {},
};
