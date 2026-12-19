import { z } from "zod";
import { assertTrackedSourcePath } from "./codec.js";
import type { MediaOperationKind } from "./media.js";

const GENERATED_MEDIA_KINDS: readonly MediaOperationKind[] = ["image", "model3d", "music", "sfx", "speech"];
const NO_AI_ASSETS = /(?:不要(?:用|使用)?|不用|不使用|不需要|禁止(?:使用)?|禁用|别用|不生成|无)\s*(?:任何\s*)?AI\s*(?:生成(?:的)?\s*)?(?:素材|资产|媒体)|\b(?:no|without|avoid|do not use|don't use|never use)\s+(?:any\s+)?(?:AI[- ](?:generated\s+)?(?:assets?|media)|AI to generate (?:any )?(?:assets?|media))\b/iu;
const PROCEDURAL_ART_ONLY = /(?:只(?:能|可)?|仅(?:限|用)?|全部(?:用)?)\s*(?:用|使用)?\s*(?:程序(?:化)?|代码)\s*(?:绘制|画图|画)|\b(?:only (?:use )?(?:code[- ]drawn|procedural) (?:art|visuals)|(?:draw|render) (?:all (?:art|visuals) )?(?:in|with) code only)\b/iu;
const KIND_EXCLUSIONS: Record<MediaOperationKind, string> = {
  image: "(?:AI\\s*)?生图|图像生成|AI\\s*绘画|(?:AI\\s*)?生成(?:的)?\\s*(?:图片|图像|插画|贴图)|AI\\s*(?:图片|图像|插画|贴图)|(?:AI[- ]generated |generated |AI )?(?:images?|image generation|AI art)|generat(?:e|ing) (?:any )?images?",
  model3d: "生成(?:的)?\\s*3D\\s*模型|AI\\s*(?:生成的?\\s*)?(?:3D\\s*)?模型|(?:AI[- ]generated |generated )3D models?",
  music: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)(?:音乐|配乐)|(?:AI[- ]generated |generated )music",
  sfx: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)音效|(?:AI[- ]generated |generated )sound effects?",
  speech: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)(?:语音|配音)|(?:AI[- ]generated |generated )(?:(?:voice[- ]?overs?)|(?:speech))",
};
const KIND_EXCLUSION_PATTERNS = GENERATED_MEDIA_KINDS.map(kind => [kind, new RegExp(
  `(?:不要|不(?:要)?用|不使用|禁止(?:使用)?|禁用|别(?:用)?|无需|不|无)\\s*(?:任何\\s*)?(?:${KIND_EXCLUSIONS[kind]})|\\b(?:no|without|avoid|do not use|don't use|never use|do not|don't)\\s+(?:any\\s+)?(?:${KIND_EXCLUSIONS[kind]})\\b`, "iu",
)] as const);


const MediaSourceSchema = z.enum(["image", "model3d", "music", "sfx", "speech", "downloads", "reference", "user", "local", "procedural-music", "procedural-sfx"]);
export type MediaSource = z.infer<typeof MediaSourceSchema>;
const RuleSchema = z.object({
  source: MediaSourceSchema,
  effect: z.enum(["allow", "deny"]),
  origin: z.enum(["creator", "approved", "legacy", "settings"]),
  evidence: z.string().max(200),
  provider: z.string().min(1).optional(),
  slot: z.string().min(1).optional(),
}).strict();
export const CreatorMediaPolicySchema = z.object({
  version: z.literal(1),
  rules: z.array(RuleSchema),
}).strict();
export type CreatorMediaPolicy = z.infer<typeof CreatorMediaPolicySchema>;
type Rule = z.infer<typeof RuleSchema>;
type Scope = { provider?: string | undefined; slot?: string | undefined };
const EXTERNAL_VISUAL = ["model3d", "downloads", "image"] as const;
const PROCEDURAL = /纯程序化|仅用代码|纯代码绘制|只用手写几何|\b(?:purely procedural|procedural only|all visual assets? from scratch|every visual asset from scratch)\b/iu;
const TENTATIVE = /(?:\?|是否|要不要|可能|也许|考虑|可选|酌情|优先|尽量|建议|待定|不强制|不要求)|\b(?:maybe|whether|possibly|might|may|could|consider|prefer|optional|if possible|not required)\b/iu;

/** A scoped synthesis request says nothing about the project's other media. */
function proceduralSources(clause: string): readonly MediaSource[] {
  const marker = clause.match(PROCEDURAL) ?? clause.match(PROCEDURAL_ART_ONLY);
  if (!marker) return [];
  const before = clause.slice(0, marker.index);
  if (NEG.test(before) || TENTATIVE.test(clause) ||
      /(?:并非|不是|避免|不必|别|拒绝|不$|非$)|\b(?:not|non|instead of|rather than)\b/iu.test(before)) return [];
  if (/\b(?:all visual assets?|every visual asset) from scratch\b/iu.test(marker[0])) return EXTERNAL_VISUAL;
  if (/音频|声音|\baudio\b/iu.test(clause)) return ["sfx", "music", "speech"];
  const sources: MediaSource[] = [];
  if (/音效|\b(?:sfx|sound effects?|sounds?)\b/iu.test(clause)) sources.push("sfx");
  if (/音乐|配乐|\b(?:music|soundtrack|bgm)\b/iu.test(clause)) sources.push("music");
  if (/语音|配音|\b(?:speech|voices?|voice[- ]?overs?)\b/iu.test(clause)) sources.push("speech");
  if (/图像|图片|贴图|插画|\b(?:images?|textures?|illustrations?)\b/iu.test(clause)) sources.push("image");
  if (/模型|\bmodels?\b/iu.test(clause)) sources.push("model3d");
  if (sources.length) return sources;
  if (PROCEDURAL_ART_ONLY.test(clause) ||
      /(?:全局|全项目|整个游戏|所有素材|全部素材|美术|视觉|纯程序化(?:的)?游戏)|\b(?:purely procedural (?:game|project|art|visuals?)|(?:game|project|visuals?|all assets?) (?:must be |is |are )?(?:purely procedural|procedural only))\b/iu.test(clause) ||
      /^(?:请|只|仅|全部|必须|使用|采用|用|\s)*(?:纯程序化|仅用代码|纯代码绘制|只用手写几何)(?:制作|生成|绘制|实现|建模)?$|^(?:use |make it )?(?:purely procedural|procedural only)$/iu.test(clause)) {
    return EXTERNAL_VISUAL;
  }
  return [];
}
const NEG = /(?:不要|不想|不用|不允许|不使用|禁止|禁用|别用|无需|无|不得|不能)\s*(?:再|调用|采用|用|使用|通过|从|任何|借助|依赖|下载|生成)*\s*|\b(?:no|without|avoid|never|do not|don['’]t|must not|cannot|forbid)\s+(?:(?:use|using|any|rely on|generate|download|call|include)\s+)*/iu;
const ALLOW = /(?:允许|同意|可以用|请用|请使用|使用|启用|用)(?:使用|用)?|\b(?:allow using|allow|permit|use|using|enable|generate with|require|generate (?:a )?model with)\s+/iu;
const MODEL = /^(?:(?:外部|外接|远程|云端|在线|第三方|AI|下载|现成|生成|的|3D|\s)*模型|(?:external|downloaded|pre[- ]?made|generated|cloud|third[- ]party|AI[- ]generated|remote|stock|3d)(?:[- ](?:generated|3d|AI|external|downloaded|stock))* models?\b)/iu;
const PROVIDER = /^(voxa[\s-]?3d|meshy|tripo)\b|^(voxa[\s-]?3d|meshy|tripo)(?=[\u3400-\u9fff])/iu;
const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");

// A prohibition on outside generation leaves local synthesis available. A
// prohibition on the sound itself also applies to that category of WAV presets.
// Keep the two permissions distinct when a later turn grants just one route.
const AUDIO_TARGETS: readonly [RegExp, readonly ("music" | "sfx" | "speech")[]][] = [
  [/^(?:背景音乐|音乐|配乐|(?:background )?music\b|bgm\b)/iu, ["music"]],
  [/^(?:(?:游戏)?音效|sfx\b|sound effects?\b)/iu, ["sfx"]],
  [/^(?:语音|配音|speech\b|voice(?:[- ]?overs?)?\b)/iu, ["speech"]],
  [/^(?:音频|声音|audio\b|sound\b)/iu, ["music", "sfx", "speech"]],
];
const FULL_SILENCE = /(?:全(?:程|局|部)?静音|纯静音)(?:的?游戏)?$|^(?:请|保持|游戏|要求|设为|必须|\s)*静音$|^(?:(?:keep|make) )?(?:a |it |the game )?(?:fully )?silent(?: game)?$/iu;
const ALL_AUDIO: readonly MediaSource[] = ["music", "sfx", "speech", "procedural-music", "procedural-sfx"];

function audioTargets(target: string, effect: Rule["effect"]): MediaSource[] {
  const sources = new Set<MediaSource>();
  let route: "external" | "local" | "both" = "both";
  while (target) {
    const qualifier = target.match(/^(?:((?:external|AI[- ]generated|generated)\s+|外部|外接|AI(?:生成)?|生成)|(内置|本地|程序化|(?:local|built-in|procedural)\s+))(?:的)?\s*/iu);
    if (qualifier) {
      route = qualifier[1] ? "external" : "local";
      target = target.slice(qualifier[0].length);
    }
    const entry = AUDIO_TARGETS.find(([pattern]) => pattern.test(target));
    if (!entry) break;
    for (const kind of entry[1]) {
      if (route !== "local") sources.add(kind);
      if (route !== "external" && kind !== "speech") sources.add(`procedural-${kind}`);
    }
    target = target.replace(entry[0], "").replace(/^\s*(?:和|或|与|以及|、|\/|and\b|or\b)?\s*/iu, "");
  }
  // A longer noun ("audio settings", "音乐按钮") is not a blanket ban
  // or permission. Explicit slot syntax is evaluated by the normal scope rules.
  if (target && !/^(?:for slot\s|槽位|(?:for|in) (?:this|the|my) game\b|at all$|please$|但|也不要)/iu.test(target)) {
    // Preserve pre-existing generator restrictions without inferring local ones.
    return effect === "deny" ? [...sources].filter(source => !source.startsWith("procedural-")) : [];
  }
  return [...sources];
}

/** Keep the last occurrence of each rule, including a renewed ban after a grant.
 * Stored v1 rules are chronological. A single new prompt is one batch, with
 * prohibitions last regardless of clause order. */
function mergeRules(prior: readonly Rule[], next: readonly Rule[]): Rule[] {
  const ordered = new Map<string, Rule>();
  for (const rule of [...prior, ...next]) {
    const key = JSON.stringify([rule.source, rule.effect, rule.origin, rule.slot, rule.provider]);
    ordered.delete(key);
    ordered.set(key, rule);
  }
  return [...ordered.values()];
}

export function creatorMediaPolicy(prompt: string, options: {
  prior?: CreatorMediaPolicy | undefined;
  origin?: Rule["origin"];
  strictZeroExternalAssets?: boolean;
  approvedRules?: readonly Rule[];
} = {}): CreatorMediaPolicy {
  const rules: Rule[] = [];
  const add = (sources: readonly MediaSource[], evidence: string, effect: Rule["effect"] = "deny",
    scope: Pick<Rule, "slot" | "provider"> = {}, origin = options.origin ?? "creator") => {
    for (const source of sources) {
      const rule = { source, effect, origin, evidence: evidence.slice(0, 200), ...scope };
      rules.push(rule);
    }
  };
  if (options.strictZeroExternalAssets) add(EXTERNAL_VISUAL, "strictZeroExternalAssets", "deny", {}, "legacy");
  // Ignore quoted examples in metalinguistic instructions, not quoted creator requirements.
  const text = prompt.normalize("NFKC")
    .replace(/(?:example|phrase|quote|label|title|示例|字样|标题|引用)\s*[:=]?\s*["“「][^"”」\n]*["”」]/giu, "")
    .replace(/\b(?:not (?:forbidden|prohibited) to use|do not (?:ban|forbid|prohibit))\b|(?:并非|不是|并不|不)(?:不要|禁止|禁用)/giu, "")
    .replace(/\b(music|sound effects?|sfx|speech|voice),\s*(?=(?:music|sound effects?|sfx|speech|voice)\b[ \t]*(?:[.,;!\n]|(?:or|and)\b|$))/giu, "$1 and ");
  for (const part of text.split(/\.(?!(?:[\w/-]+\.)*(?:wav|mp3|ogg|flac|m4a)\b)|[!;\n。！；,，]|(?<=\?)|(?:\bbut\b|然而|但是)|\band\s+(?=(?:use|allow|avoid|no|do not|never|without)\b)/iu)) {
    const clause = part.trim();
    if (!clause) continue;
    if (NO_AI_ASSETS.test(clause)) add(GENERATED_MEDIA_KINDS, clause);
    const procedural = proceduralSources(clause);
    if (procedural === EXTERNAL_VISUAL && !/(?:\bfor slot\b|槽位)/iu.test(clause)) {
      add(EXTERNAL_VISUAL, clause);
      add(["local"], clause, "allow");
    }
    // "For kids … no external models" and "no external models for my game"
    // are global denials. Only attach an actual media target or explicit slot.
    const slot = clause.match(/(?:\b(?:models?|images?|voxa[ -]?3d|meshy|tripo)\s+for\s+(?:slot\s+)?|\bfor slot\s+|槽位\s*[:=]?\s*)([\p{L}\d_-]+)/iu)?.[1];
    const scope = slot && !/^(?:all|any|every|the|this|my|our|a|an|your|game|anything|everything|整个|所有)$/iu.test(slot) ? { slot } : {};
    // A quoted slot or a full output path must never become an unscoped
    // exception, nor grant the first directory name as a different slot.
    const audioSlot = clause.match(/(?:\bfor slot\b|槽位)\s*[:=]?\s*(.*)$/iu);
    const audioScope = (effect: Rule["effect"]) => {
      if (!audioSlot) return scope;
      const value = audioSlot[1]!.replace(/^(?:"([^"]+)"|“([^”]+)”|'([^']+)')$/u, "$1$2$3");
      try {
        assertTrackedSourcePath(value);
        return { slot: value };
      } catch { return effect === "allow" ? undefined : scope; }
    };
    const addAudio = (target: string, effect: Rule["effect"]) => {
      const destination = audioScope(effect);
      if (destination) add(audioTargets(target, effect), clause, effect, destination);
    };
    for (const [kind, pattern] of KIND_EXCLUSION_PATTERNS) {
      if (pattern.test(clause)) add([kind], clause, "deny", ALL_AUDIO.includes(kind) ? audioScope("deny") : scope);
    }
    if (procedural !== EXTERNAL_VISUAL || scope.slot) add(procedural, clause, "deny", scope);
    if (FULL_SILENCE.test(clause) && !NEG.test(clause) && !TENTATIVE.test(clause) && !/(?:并非|不是|不必)/u.test(clause)) {
      add(ALL_AUDIO, clause, "deny", scope);
    }
    const matches = [...clause.matchAll(new RegExp(NEG.source, "giu"))];
    const positive = TENTATIVE.test(clause) || PROCEDURAL.test(clause) || PROCEDURAL_ART_ONLY.test(clause)
      ? null : clause.match(/(?:请)?(?:调用|生成)(?=\s*(?:图片|图像|参考图))|\bgenerate\s+(?=(?:an? )?(?:images?|reference images?)\b)/iu) ?? clause.match(ALLOW);
    if (!matches.length && positive) matches.push(positive as RegExpExecArray);
    if (!matches.length && !TENTATIVE.test(clause)) {
      const omit = clause.match(/不需要\s*(?:任何)?\s*/u);
      if (omit) addAudio(clause.slice(omit.index! + omit[0].length), "deny");
      const restore = clause.match(/^(?:请|现在|改为|重新|\s)*(?:恢复|打开|重新启用|restore |turn on )/iu);
      if (restore) addAudio(clause.slice(restore[0].length).trim(), "allow");
    }
    for (const match of matches) {
      const target = clause.slice(match.index + match[0].length).trim();
      const effect = positive === match ? "allow" : "deny";
      const provider = target.match(PROVIDER)?.[0];
      if (provider) {
        add(["model3d"], clause, effect, { ...scope, provider: normalize(provider) });
      } else if (MODEL.test(target) || /^(?:generat(?:e|ing) )?(?:any )?(?:3d )?models?\b/iu.test(target)) {
        add(["model3d"], clause, effect, scope);
        if (/download|stock|external models|下载|外部模型|现成/iu.test(clause)) add(["downloads"], clause, effect, scope);
      }
      if (/^(?:(?:the|an?) )?(?:external (?:generated )?)?(?:reference |concept |AI[- ]generated )?(?:images?|pictures?|image generation)\b|^(?:外部|自动|生成|的)*(?:参考图|图片|图像|生图)/iu.test(target))
        add(/reference|参考图/iu.test(target) ? ["reference"] : ["image"], clause, effect, scope);
      if (/^(?:external (?:visual )?assets?|stock environments?|asset packs?|downloads?|外部素材|外部资产|素材包|素材库|现成环境)/iu.test(target)) {
        add(/external (?:visual )?assets?(?! packs?)|外部素材(?!包)|外部资产/iu.test(target) ? EXTERNAL_VISUAL : ["downloads"], clause, effect, scope);
      }
      if (!TENTATIVE.test(clause)) addAudio(target, effect);
      if (/^(?:local )?Blender\b|^本地建模/iu.test(target)) add(["local"], clause, effect, scope);
      if (/^user[- ]provided|^自带素材/iu.test(target)) add(["user"], clause, effect, scope);
    }
  }
  const prior = [...(options.prior?.rules ?? []), ...(options.approvedRules ?? [])];
  rules.sort((a, b) => Number(a.effect === "deny") - Number(b.effect === "deny"));
  return CreatorMediaPolicySchema.parse({ version: 1, rules: mergeRules(prior, rules) });
}

/** Only a successful creator settings transaction may replace settings-origin rules. */
export function withPinnedMediaRules(prior: CreatorMediaPolicy | undefined, statements: readonly string[]) {
  return creatorMediaPolicy(statements.join("\n"), {
    prior: { version: 1, rules: (prior?.rules ?? []).filter(rule => rule.origin !== "settings") },
    origin: "settings",
  });
}

function matchesSlot(rule: Rule, slot: string | undefined): boolean {
  if (!rule.slot) return true;
  if (!slot?.trim()) return rule.effect === "deny";
  const target = slot.trim().replace(/\\/g, "/").toLowerCase();
  const id = rule.slot.toLowerCase();
  const extension = /\.(?:glb|png|webp|jpe?g|wav|mp3|ogg|flac|m4a)$/;
  if (!target.includes("/")) return target === id || (rule.effect === "deny" && target.replace(extension, "") === id);
  // A full path rule never grants another path with the same basename.
  try { assertTrackedSourcePath(target); } catch { return rule.effect === "deny"; }
  if (target === id) return true;
  const segments = target.split("/");
  const filename = segments.pop()!;
  return filename.replace(extension, "") === id ||
    (rule.effect === "deny" && segments.includes(id));
}

function matchesScope(rule: Rule, scope: Scope) {
  const providerMatches = !rule.provider || (scope.provider
    ? normalize(scope.provider).includes(normalize(rule.provider)) : rule.effect === "deny");
  return providerMatches && matchesSlot(rule, scope.slot);
}

/** Evaluate old and new v1 arrays identically. Only the creator can lift a
 * creator ban. A narrower grant applies only at its concrete destination. */
export function effectiveMediaRules(policy?: CreatorMediaPolicy, scope?: Scope) {
  const rules = policy?.rules ?? [];
  return rules.filter((rule, index) => rule.origin !== "creator" || rule.effect !== "deny" ||
    !rules.some((grant, i) => i > index && grant.origin === "creator" && grant.effect === "allow" &&
      grant.source === rule.source &&
      (!rule.slot || rule.slot.toLowerCase() === grant.slot?.toLowerCase()) &&
      (!rule.provider || normalize(rule.provider) === normalize(grant.provider ?? "")) &&
      ((!!rule.slot === !!grant.slot && !!rule.provider === !!grant.provider) || (scope && matchesScope(grant, scope)))));
}

export function mediaDecision(policy: CreatorMediaPolicy | undefined, source: MediaSource, scope: Scope = {}) {
  const relevant = effectiveMediaRules(policy, scope).filter(rule =>
    rule.source === source || (source === "reference" && rule.source === "image"));
  const matches = relevant.filter(rule => matchesScope(rule, scope));
  const allowed = matches.some(rule => rule.effect === "allow");
  if (matches.some(rule => rule.effect === "deny")) return allowed ? "conflict" : "deny";
  if (allowed) return "allow";
  // A vendor ban is not permission to silently route to another paid vendor.
  if (relevant.some(rule => rule.provider && rule.effect === "deny" && !rule.slot)) return "deny";
  return "unspecified";
}

export function mediaBlocked(policy: CreatorMediaPolicy | undefined, source: MediaSource, scope?: Scope) {
  const decision = mediaDecision(policy, source, scope);
  return decision === "deny" || decision === "conflict";
}

function unavailable(policy: CreatorMediaPolicy | undefined, effective: Rule[], source: MediaSource) {
  const rules = effective.filter(rule => rule.source === source);
  // A scoped exception keeps the tool discoverable. Dispatch still checks the destination.
  return rules.some(r => !r.slot && r.effect === "deny") &&
    !rules.some(r => r.effect === "allow" && !mediaBlocked(policy, source, r));
}

export function blockedMediaKinds(policy?: CreatorMediaPolicy, legacy: readonly MediaOperationKind[] = []): MediaOperationKind[] {
  const effective = effectiveMediaRules(policy);
  return GENERATED_MEDIA_KINDS.filter(kind => legacy.includes(kind) || unavailable(policy, effective, kind));
}

export function proceduralAudioBlocked(policy: CreatorMediaPolicy | undefined, kind: "music" | "sfx", outputPath?: string) {
  const source = `procedural-${kind}` as const;
  return outputPath === undefined ? unavailable(policy, effectiveMediaRules(policy), source)
    : mediaBlocked(policy, source, { slot: outputPath });
}

export function readCreatorMediaLimits(prompt: string, prior?: CreatorMediaPolicy) {
  const policy = creatorMediaPolicy(prompt, { prior });
  const proceduralArtOnly = mediaBlocked(policy, "image") && effectiveMediaRules(policy).some(rule => !rule.slot && !rule.provider &&
    rule.effect === "deny" && proceduralSources(rule.evidence) === EXTERNAL_VISUAL);
  return { blocked: blockedMediaKinds(policy), proceduralArtOnly };
}

export function formatCreatorMediaLimits(prompts: readonly string[], prior?: CreatorMediaPolicy): string {
  const policy = creatorMediaPolicy(prompts.join("\n"), { prior });
  const { blocked, proceduralArtOnly } = readCreatorMediaLimits(prompts.join("\n"), prior);
  const active = effectiveMediaRules(policy);
  return [
    blocked.length ? "Creator media requirements take precedence over all asset plans, examples and skill guidance. AI generation is prohibited for: " + blocked.join(", ") + "." : "",
    ...(["music", "sfx"] as const).filter(kind => proceduralAudioBlocked(policy, kind))
      .map(kind => "Local synthesis is prohibited for " + kind + "."),
    proceduralArtOnly ? "Draw the artwork in code. Use procedural shapes, textures and effects." : "",
    active.some(r => r.source === "downloads" && r.effect === "deny" && !r.slot && !r.provider)
      ? "No downloads, stock assets or external packs. Use original local assets." : "",
    ...active.filter(r => (r.slot || r.provider) && r.effect === "deny").map(r =>
      "Blocked " + r.source + " for " + [r.slot, r.provider].filter(Boolean).join("/")),
  ].filter(Boolean).join(" ");
}

export function scopeMediaGuidance(text: string, blocked: readonly MediaOperationKind[], policy?: CreatorMediaPolicy) {
  blocked = blockedMediaKinds(policy, blocked);
  const mutePresets = proceduralAudioBlocked(policy, "music") && proceduralAudioBlocked(policy, "sfx");
  return text.split("\n").filter(line =>
    !(mutePresets && /pressmake_generate_audio|action: ["\x27]procedural["\x27]/iu.test(line)) &&
    !(blocked.includes("model3d") && /generate_3d_model|voxa[\s-]?3d|meshy|tripo/iu.test(line)) &&
    !(blocked.includes("image") && /generate_(?:ui_skin|image)|auto(?:matically)? generat\w* .*reference image/iu.test(line)) &&
    !(mediaBlocked(policy, "downloads") && /ambientcg|(?:search|fetch)_pbr_material/iu.test(line)) &&
    !blocked.some(k => /music|sfx|speech/.test(k) && new RegExp('action: ["\\x27]' + k + '["\\x27]').test(line))
  ).join("\n");
}
