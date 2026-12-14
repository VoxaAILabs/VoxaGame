import { z } from "zod";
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


const MediaSourceSchema = z.enum(["image", "model3d", "music", "sfx", "speech", "downloads", "reference", "user", "local"]);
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
const EXTERNAL_VISUAL = ["model3d", "downloads", "image", "reference"] as const;
const NEG = /(?:不要|不想|不用|不允许|不使用|禁止|禁用|别用|无需|无|不得|不能)\s*(?:再|调用|采用|用|使用|通过|从|任何|借助|依赖|下载|生成)*\s*|\b(?:no|without|avoid|never|do not|don['’]t|must not|cannot|forbid)\s+(?:(?:use|using|any|rely on|generate|download|call|include)\s+)*/iu;
const ALLOW = /(?:允许|同意|可以用|请用|请使用|使用|启用|用)(?:使用|用)?|\b(?:allow using|allow|permit|use|using|enable|generate with|require|generate (?:a )?model with)\s+/iu;
const MODEL = /^(?:(?:外部|外接|远程|云端|在线|第三方|AI|下载|现成|生成|的|3D|\s)*模型|(?:external|downloaded|pre[- ]?made|generated|cloud|third[- ]party|AI[- ]generated|remote|stock|3d)(?:[- ](?:generated|3d|AI|external|downloaded|stock))* models?\b)/iu;
const PROVIDER = /^(voxa[\s-]?3d|meshy|tripo)\b|^(voxa[\s-]?3d|meshy|tripo)(?=[\u3400-\u9fff])/iu;
const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");

/** Merge only host-owned inputs. An allow never cancels an overlapping prohibition. */
export function creatorMediaPolicy(prompt: string, options: {
  prior?: CreatorMediaPolicy | undefined;
  origin?: Rule["origin"];
  strictZeroExternalAssets?: boolean;
  approvedRules?: readonly Rule[];
} = {}): CreatorMediaPolicy {
  const rules = [...(options.prior?.rules ?? [])];
  const add = (sources: readonly MediaSource[], evidence: string, effect: Rule["effect"] = "deny",
    scope: Pick<Rule, "slot" | "provider"> = {}, origin = options.origin ?? "creator") => {
    for (const source of sources) {
      const rule = { source, effect, origin, evidence: evidence.slice(0, 200), ...scope };
      if (!rules.some(r => r.source === source && r.effect === effect && r.origin === origin &&
          r.slot === rule.slot && r.provider === rule.provider)) rules.push(rule);
    }
  };
  for (const rule of options.approvedRules ?? []) {
    add([rule.source], rule.evidence, rule.effect,
      { ...(rule.provider ? { provider: rule.provider } : {}), ...(rule.slot ? { slot: rule.slot } : {}) }, rule.origin);
  }
  if (options.strictZeroExternalAssets) add(EXTERNAL_VISUAL, "strictZeroExternalAssets", "deny", {}, "legacy");
  // Ignore quoted examples in metalinguistic instructions, not quoted creator requirements.
  const text = prompt.normalize("NFKC")
    .replace(/(?:example|phrase|quote|label|title|示例|字样|标题|引用)\s*[:=]?\s*["“「][^"”」\n]*["”」]/giu, "")
    .replace(/\b(?:not (?:forbidden|prohibited) to use|do not (?:ban|forbid|prohibit))\b|(?:并非|不是|并不|不)(?:不要|禁止|禁用)/giu, "");
  for (const part of text.split(/[.?!;\n。！？；,，]|(?:\bbut\b|然而|但是)|\band\s+(?=(?:use|allow|avoid|no|do not|never|without)\b)/iu)) {
    const clause = part.trim();
    if (!clause) continue;
    if (NO_AI_ASSETS.test(clause)) add(GENERATED_MEDIA_KINDS, clause);
    if (PROCEDURAL_ART_ONLY.test(clause) || /纯程序化|仅用代码|纯代码绘制|只用手写几何|\b(?:purely procedural|procedural only|all visual assets? from scratch|every visual asset from scratch)\b/iu.test(clause)) {
      add(EXTERNAL_VISUAL, clause);
      add(["local"], clause, "allow");
    }
    // "For kids … no external models" and "no external models for my game"
    // are global denials. Only attach an actual media target or explicit slot.
    const slot = clause.match(/(?:\b(?:models?|images?|voxa[ -]?3d|meshy|tripo)\s+for\s+(?:slot\s+)?|\bfor slot\s+|槽位\s*[:=]?\s*)([\p{L}\d_-]+)/iu)?.[1];
    const scope = slot && !/^(?:all|any|every|the|this|my|our|a|an|your|game|anything|everything|整个|所有)$/iu.test(slot) ? { slot } : {};
    for (const [kind, pattern] of KIND_EXCLUSION_PATTERNS) {
      if (pattern.test(clause)) add([kind], clause, "deny", scope);
    }
    const matches = [...clause.matchAll(new RegExp(NEG.source, "giu"))];
    const positive = clause.match(ALLOW);
    if (!matches.length && positive) matches.push(positive as RegExpExecArray);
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
      if (/^(?:external (?:generated )?)?(?:reference |concept |AI[- ]generated )?(?:images?|pictures?|image generation)\b|^(?:外部|自动|生成|的)*(?:参考图|图片|图像|生图)/iu.test(target))
        add(["image", "reference"], clause, effect, scope);
      if (/^(?:external (?:visual )?assets?|stock environments?|asset packs?|downloads?|外部素材|外部资产|素材包|素材库|现成环境)/iu.test(target)) {
        add(/external (?:visual )?assets?(?! packs?)|外部素材(?!包)|外部资产/iu.test(target) ? EXTERNAL_VISUAL : ["downloads"], clause, effect, scope);
      }
      if (/^(?:external )?audio\b|^(?:外部)?音频/iu.test(target)) add(["music", "speech", "sfx"], clause, effect);
      if (/^(?:(?:generated|external) )?music\b|^(?:生成)?(?:音乐|配乐)/iu.test(target)) add(["music"], clause, effect);
      if (/^(?:(?:generated|external) )?(?:sfx|sound effects?)\b|^(?:生成)?音效/iu.test(target)) add(["sfx"], clause, effect);
      if (/^(?:local )?Blender\b|^本地建模/iu.test(target)) add(["local"], clause, effect);
      if (/^user[- ]provided|^自带素材/iu.test(target)) add(["user"], clause, effect);
    }
  }
  return CreatorMediaPolicySchema.parse({ version: 1, rules });
}

/** Only a successful creator settings transaction may replace settings-origin rules. */
export function withPinnedMediaRules(prior: CreatorMediaPolicy | undefined, statements: readonly string[]) {
  return creatorMediaPolicy(statements.join("\n"), {
    prior: { version: 1, rules: (prior?.rules ?? []).filter(rule => rule.origin !== "settings") },
    origin: "settings",
  });
}

export function mediaDecision(policy: CreatorMediaPolicy | undefined, source: MediaSource, scope: Scope = {}) {
  const relevant = policy?.rules.filter(rule => rule.source === source || (source === "reference" && rule.source === "image")) ?? [];
  const matches = relevant.filter(rule => {
    const providerMatches = !rule.provider || (scope.provider
      ? normalize(scope.provider).includes(normalize(rule.provider)) : rule.effect === "deny");
    const slotMatches = !rule.slot || (scope.slot
      ? scope.slot.toLowerCase().includes(rule.slot.toLowerCase()) : rule.effect === "deny");
    return providerMatches && slotMatches;
  });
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

export function blockedMediaKinds(policy?: CreatorMediaPolicy, legacy: readonly MediaOperationKind[] = []): MediaOperationKind[] {
  return GENERATED_MEDIA_KINDS.filter(kind => {
    if (legacy.includes(kind)) return true;
    if (!policy) return false;
    const rules = policy.rules.filter(r => r.source === kind);
    if (rules.some(r => !r.slot && !r.provider && r.effect === "deny")) return true;
    return rules.some(r => !r.slot && r.provider && r.effect === "deny") &&
      !rules.some(r => r.provider && r.effect === "allow" && !mediaBlocked(policy, kind, { provider: r.provider }));
  });
}

export function readCreatorMediaLimits(prompt: string, prior?: CreatorMediaPolicy) {
  const policy = creatorMediaPolicy(prompt, { prior });
  return { blocked: blockedMediaKinds(policy), proceduralArtOnly: PROCEDURAL_ART_ONLY.test(prompt) || /纯程序化|purely procedural/iu.test(prompt) };
}

export function formatCreatorMediaLimits(prompts: readonly string[], prior?: CreatorMediaPolicy): string {
  const policy = creatorMediaPolicy(prompts.join("\n"), { prior });
  const { blocked, proceduralArtOnly } = readCreatorMediaLimits(prompts.join("\n"), prior);
  return [
    blocked.length ? "Creator media requirements take precedence over all asset plans, examples and skill guidance. AI generation is prohibited for: " + blocked.join(", ") + "." : "",
    proceduralArtOnly ? "Draw the artwork in code. Use procedural shapes, textures and effects." : "",
    mediaBlocked(policy, "downloads") ? "No downloads, stock assets or external packs. Use original local assets." : "",
    ...policy.rules.filter(r => (r.slot || r.provider) && r.effect === "deny").map(r =>
      "Blocked " + r.source + " for " + [r.slot, r.provider].filter(Boolean).join("/")),
  ].filter(Boolean).join(" ");
}

export function scopeMediaGuidance(text: string, blocked: readonly MediaOperationKind[], policy?: CreatorMediaPolicy) {
  blocked = blockedMediaKinds(policy, blocked);
  return text.split("\n").filter(line =>
    !(blocked.includes("model3d") && /generate_3d_model|voxa[\s-]?3d|meshy|tripo/iu.test(line)) &&
    !(blocked.includes("image") && /generate_(?:ui_skin|image)|auto(?:matically)? generat\w* .*reference image/iu.test(line)) &&
    !(mediaBlocked(policy, "downloads") && /ambientcg|(?:search|fetch)_pbr_material/iu.test(line)) &&
    !blocked.some(k => /music|sfx|speech/.test(k) && new RegExp('action: ["\\x27]' + k + '["\\x27]').test(line))
  ).join("\n");
}
