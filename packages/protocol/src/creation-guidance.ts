import { creatorMediaPolicy, type CreatorMediaPolicy, type MediaSource } from "./creator-media.js";
import type { CreationDepthMode } from "./deep-creation.js";
import { evaluateVisualCriticGate } from "./visual-critic.js";
import { SCENE_AUDIT_THRESHOLDS } from "./scene-audit.js";
import type { PlaytestEvidence, ViewportId } from "./playtest.js";

export function requiresExperienceProbe(input: { originalCreate: boolean; visibleTurn: boolean; baselineHasProbe: boolean }) {
  return input.originalCreate || (input.visibleTurn && input.baselineHasProbe);
}

export interface CreationRule {
  readonly id: string;
  readonly source: "core" | "director" | "tools" | "desktop" | "codex";
  readonly text: string;
}

/**
 * Each renderer owns a single request scope. Across string-only worker boundaries,
 * recognize complete generated rules in the existing system prefix. Never parse,
 * trim or deduplicate creator text, custom instructions, or evidence.
 */
export function renderCreationRules(rules: readonly CreationRule[], systemPrefix = "") {
  const seen = new Set<string>();
  const texts = new Set<string>();
  const prefix = "\n" + systemPrefix + "\n";
  const emitted = rules.filter(rule => {
    if (!rule.text || seen.has(rule.id) || texts.has(rule.text)) return false;
    seen.add(rule.id);
    texts.add(rule.text);
    return !prefix.includes("\n" + rule.text + "\n");
  });
  return {
    text: [systemPrefix, ...emitted.map(rule => rule.text)].filter(Boolean).join("\n"),
    sources: emitted.map(({ id, source }) => ({ id, source })),
  };
}

export const EXPERIENCE_PROBE_RULE = {
  id: "playable.probe",
  text: "Preserve any agreed design-constraints.json.experienceProbe or define one for a representative action before formal visual review.",
} as const;

export function playableCheckRule(surface: "unified" | "legacy") {
  const tool = surface === "unified" ? 'pressmake_verify (action: "playtest_candidate")' : "pressmake_playtest_candidate";
  return { id: "playable.check", text: "Use " + tool + " when available. Omit viewports for full verification." };
}

export const BOOTSTRAP_HEADER = "Phase 1 — playable_draft";
export function bootstrapPlayableHeader(engineId: string): string {
  return [
    BOOTSTRAP_HEADER,
    engineId === "three-3d"
      ? "Wire the creator’s defining action into the running scene first. Make a small complete loop with desktop and touch controls, a visible consequence and a way to try again. Use simple readable geometry while detailed assets are pending. Keep this build runnable as you refine it."
      : "",
  ].filter(Boolean).join("\n");
}
export const ASSET_PRIORITY = "Prioritize assets by screen coverage, close interaction risk and impact on the experience. Keep controls responsive during loading.";

const preview = "Offer an interactive preview early.";
const playableRules = {
  goal: preview,
  deepGoal: preview + " Use a soft 4–8 minute first-pass target if helpful.",
  fastGoal: "Aim for a runnable representative slice in ~60s.",
  presentation: "Choose a compatible lookSpec or author the lighting. Check local reflections, contact, material variation and exposure in motion. Use only authorized resources.",
  finish: "Keep improving the experience against the full brief. Report what you tested and what remains.",
  fastFinish: "Stop once the slice is verified. Report remaining goals.",
};

export function firstPlayablePolicy(depth: CreationDepthMode, three: boolean, prompt: string) {
  const fast = depth === "fast-prototype";
  return {
    goal: fast ? playableRules.fastGoal : depth === "deep-aaa" ? playableRules.deepGoal : playableRules.goal,
    verification: EXPERIENCE_PROBE_RULE.text,
    presentation: three && requiresRealisticLighting(prompt) ? playableRules.presentation : "",
    finish: fast ? playableRules.fastFinish : playableRules.finish,
  };
}

const ruleIds = new Map<string, string>([
  [EXPERIENCE_PROBE_RULE.text, EXPERIENCE_PROBE_RULE.id],
  [ASSET_PRIORITY, "playable.assetPriority"],
  ...Object.entries(playableRules).map(([id, text]) => [text, "playable." + id] as const),
]);

/** Only split a host-generated bootstrap scope. Other stage payloads may contain a verbatim brief. */
export function bootstrapRules(scope: string): CreationRule[] {
  const lines = scope.split("\n");
  if (!ruleIds.has(lines[0]!)) return [{ id: "stage.context", source: "director", text: scope }];
  const rules: CreationRule[] = [];
  const assetNotes: string[] = [];
  for (const text of lines) {
    const id = ruleIds.get(text);
    if (id) rules.push({ id, source: "director", text });
    else assetNotes.push(text);
  }
  if (assetNotes.length) rules.push({ id: "playable.localAssets", source: "director", text: assetNotes.join("\n") });
  return rules;
}

export function requiresRealisticLighting(prompt: string) {
  const text = prompt.normalize("NFKC").replace(/\b(?:no|without|avoid|not|non[- ]?)\s*(?:photo[- ]?)?realism|\b(?:no|without|avoid|not|non[- ]?)\s*(?:photorealistic|realistic|pbr|reflections?|dynamic shadows?)|(?:不要|非|拒绝)(?:写实|真实感|反射|动态阴影)/giu, "");
  // A prohibition on an unlit or cartoon look does not opt out of requested realism.
  const style = text.replace(/\b(?:no|without|avoid|not|non[- ]?)\s*(?:an?\s+)?(?:unlit|pixel[- ]art|cartoon|cel[- ]shaded)\b|(?:不要|非|拒绝|禁止)(?:像素|无光(?:照)?风格|卡通|赛璐璐)/giu, "");
  if (/像素|无光(?:照)?风格|卡通|赛璐璐|\b(?:unlit|pixel[- ]art|cartoon|cel[- ]shaded)\b/iu.test(style)) return false;
  return /写实|逼真|照片级|真实感|动态(?:光影|阴影)|环境反射|镜面反射|\b(?:photo[- ]?realis(?:m|tic)|realistic|PBR|physically[- ]based (?:rendering|materials?)|reflections?|dynamic (?:lighting|shadows?))\b/iu.test(text);
}

type LightingEvidence = Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex"> &
  Partial<Pick<PlaytestEvidence, "environments" | "seed" | "visualReviewManifests" | "visualCriticVerdict">>;

export type LightingFinding = {
  viewport: ViewportId | "all" | "unknown";
  status: "confirmed" | "insufficient";
  code: "probe_missing" | "viewport_missing" | "viewport_probe_missing" | "unlit_world_without_shadows_or_ibl" |
    "insufficient_lighting_or_surface_depth" | "shading_review_required" | "shadow_response_lost" | "material_layers_lost";
  message: string;
};

/** Independent review can resolve an unobservable rendering path only on the exact sampled action image. */
function reviewedShading(ev: LightingEvidence, view: NonNullable<LightingEvidence["sceneAudit"]>["viewports"][number]) {
  const verdict = ev.visualCriticVerdict;
  const action = view.actionFrame;
  if (!action || !verdict || verdict.artifactDigestHex !== ev.artifactDigestHex ||
      verdict.decision !== "visual_passed" || !verdict.blindIsolationVerified || !evaluateVisualCriticGate(verdict).passed ||
      verdict.defects.some(d => d.dimension === "lighting_pbr_reflections") ||
      !verdict.lightingObservations?.some(o => o.sha256Hex === action.sha256Hex)) return false;
  return ev.visualReviewManifests?.some(m => m.viewport.id === view.viewportId && m.artifactDigestHex === ev.artifactDigestHex &&
    m.seed === ev.seed && m.frames.some(f => f.kind === "clean_frame" && f.cameraLabel === "gameplay-action" &&
      f.tick === action.tick && f.sha256Hex === action.sha256Hex)) === true;
}

/** Shared by diagnostics, refinement and the ledger. Applicability comes from trusted project intent. */
export function assessLighting(ev: LightingEvidence, required: boolean, expected: readonly ViewportId[] = []) {
  if (!required) return { status: "not_applicable" as const, findings: [] as LightingFinding[] };
  const assessment = ev.visualAssessment?.artifactDigestHex === ev.artifactDigestHex ? ev.visualAssessment : undefined;
  const audit = ev.sceneAudit ?? assessment?.sceneAudit;
  const findings: LightingFinding[] = [];
  if (!audit?.probeDetected || !audit.viewports.length) {
    findings.push({ viewport: "all", status: "insufficient", code: "probe_missing",
      message: "Lighting pending verification: recapture the primary action view in motion on both devices." });
  } else {
    const devices = new Set([...expected, ...(ev.environments ?? []).map(e => e.viewportId)]);
    for (const viewport of devices) {
      if (audit.viewports.filter(v => v.viewportId === viewport).length !== 1) {
        findings.push({ viewport, status: "insufficient", code: "viewport_missing",
          message: "Lighting pending (" + viewport + "): recapture one unambiguous viewport audit." });
      }
    }
    for (const view of audit.viewports) {
      const viewport = view.viewportId ?? "unknown";
      const add = (status: LightingFinding["status"], code: LightingFinding["code"], detail: string) =>
        findings.push({ viewport, status, code,
          message: "Lighting " + (status === "confirmed" ? "gap" : "pending") + " (" + viewport + "): " + detail });
      if (!view.probeDetected) {
        add("insufficient", "viewport_probe_missing", "missing scene evidence. Recapture the action view.");
        continue;
      }
      const ibl = view.environmentActive ?? assessment?.viewportEvidence?.find(v => v.viewportId === viewport)?.telemetry.iblLoaded;
      const shadow = view.shadowMapEnabled && view.activeShadowLightCount > 0 &&
        view.visibleShadowCasterCount > 0 && view.visibleShadowReceiverCount > 0 &&
        (view.shadowReceiverDeltaRatio === undefined || view.shadowReceiverDeltaRatio >= SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio);
      const sample = view.shadingSample;
      const alternative = sample?.custom || sample?.bakedOrTextured;
      const flat = sample?.interiorGradientRatio === 0 && view.worldLuminanceSpreadP95P10 !== undefined &&
        view.worldLuminanceSpreadP95P10 < SCENE_AUDIT_THRESHOLDS.blockingMinWorldLuminanceSpread;
      if (flat) {
        add("confirmed", "insufficient_lighting_or_surface_depth",
          "flat action sample with no measured tonal gradients. Restore visible form, contact and surface separation in the intended palette.");
      } else if (shadow && ibl && (view.roughnessLayers ?? 0) >= 2 &&
          (!sample || (sample.interiorGradientRatio && (view.shadowReceiverDeltaRatio ?? 0) >= SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio))) {
        continue;
      } else if (alternative) {
        if (sample.interiorGradientRatio && reviewedShading(ev, view)) continue;
        add("insufficient", "shading_review_required",
          "standard light counts cannot verify this shading path. Compare the same action and camera in motion. Show local light falloff, grounded contact and distinct material highlights in a clean action capture.");
      } else if (view.unlitOpaqueWorldTriangleRatio >= 0.75 && !shadow && !ibl) {
        add("confirmed", "unlit_world_without_shadows_or_ibl", Math.round(view.unlitOpaqueWorldTriangleRatio * 100) +
          "% of opaque world triangles unlit, no verified shadows or environment. Relight the focal subject and contact surfaces, add local reflections and layered roughness.");
      } else if (!ibl || (view.roughnessLayers ?? 0) < 2 || (!shadow && !view.contactShadowObserved) ||
          (sample && !sample.interiorGradientRatio)) {
        add("insufficient", "insufficient_lighting_or_surface_depth",
          "verify local reflections, key/fill, cast or contact shadows and roughness layers in the action view.");
      }
    }
  }
  const status = findings.some(f => f.status === "confirmed") ? "confirmed" as const
    : findings.length ? "insufficient" as const : "supported" as const;
  return { status, findings };
}

export function lightingGaps(ev: LightingEvidence) {
  return assessLighting(ev, true).findings.map(f => f.message);
}

export type CreationConstraintState = "required" | "forbidden" | "preferred" | "mentioned" | "undecided";
export interface CreationConstraintEvidence {
  readonly state: CreationConstraintState;
  /** Half-open UTF-16 offsets into the original, unnormalized brief. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const targets = {
  webgpu: /\bwebgpu\b/iu,
  tsl: /\btsl\b/iu,
  blender: /\bblender\b/iu,
  externalModels: /\b(?:external|remote|cloud|downloaded|third[- ]party)(?:[- ](?:generated|3d|ai))*[- ]models?\b|(?:外部|远程|云端|第三方|下载)(?:生成|下载|的|3D|\s)*模型/iu,
  downloads: /\b(?:external\s+)?download(?:s|ed|ing)?\b|(?:外部)?下载/iu,
  paidAssets: /\b(?:paid|paywalled|premium)[- ](?:(?:3d|art|media|game)[- ])?(?:assets?|models?|content|resources?|media|downloads?)\b|(?:付费|收费|花钱)(?:的|购买的?|下载的?|外部|3D|\s)*(?:素材|资源|资产|模型|内容)|零付费|不花钱/iu,
};
type ConstraintTarget = keyof typeof targets;
type ConstraintDecision = { state: CreationConstraintState; evidence: CreationConstraintEvidence[] };
const priority: Record<CreationConstraintState, number> = {
  undecided: 0, mentioned: 1, preferred: 2, required: 3, forbidden: 4,
};

const negative = /(?:不要|不需要|不必|不采用|不依赖|不支持|不使用|不允许|不准|不可|不用|禁止|禁用|拒绝|避免|别用|不能|不得|无需|无须)|\b(?:no|without|avoid|never|forbid|exclude|cannot|can’t|can't|not|don['’]t)\b/iu;
const optional = /(?:可选|可以|酌情|非必[须需]|不强制|优先|偏好|尽量|最好|建议|可考虑|可以考虑|允许降级|可降级|不要求)|\b(?:prefer(?:red|ably)?|optional(?:ly)?|may|could|can|ideally|consider|if (?:available|possible)|not (?:required|necessary|mandatory)|fallback (?:allowed|permitted))\b/iu;
const directive = /(?:必须|务必|指定|要求|需要|只用|采用|使用|用|基于|启用|依赖)|\b(?:must|require[sd]?|mandatory|only|use|using|with|via|enable|based on|need(?:ed)?|built (?:in|on))\b/iu;
const uncertain = /(?:待定|未定|是否|也许|可能|要不要|暂不确定|看情况|酌情决定)|\b(?:maybe|undecided|possibly|whether|unsure|might)\b/iu;

function classifyMention(before: string, after: string): CreationConstraintState {
  if (/(?:示例|字样|标题|引用|提到|提及|\b(?:example|label|title|quote|phrase))\s*[:=]?\s*["“「]?\s*$/iu.test(before)) return "mentioned";
  if (/(?:并非|不是|并不|不)(?:不要|禁止|禁用)|\b(?:not (?:forbidden|prohibited)|do not (?:ban|forbid|prohibit))\b/iu.test(before)) return "undecided";
  const suffix = after.replace(/^\s*(?:(?:is|are)\s+|为|是)?/iu, "");
  if (negative.test(before.replace(/\bnot (?:required|necessary|mandatory)\b|要不要/giu, "")) ||
      /^(?:禁用|禁止|不可用|不允许|不得使用|不能用|不要用|forbidden|prohibited|banned|disallowed|not allowed|must not|shall not|[- ]free\b)/iu.test(suffix)) return "forbidden";
  if (uncertain.test(before) || /^(?:待定|未定|undecided)/iu.test(suffix)) return "undecided";
  if (optional.test(before) || optional.test(suffix)) return "preferred";
  if (directive.test(before) ||
      /\b(?:build|make|create)\s+(?:(?:a|an|the|original|aaa|3d|2d)\s+)*$/iu.test(before) ||
      /^(?:必须|必需|强制|required|mandatory|only|a must|must be used)/iu.test(suffix)) return "required";
  return "mentioned";
}

/** Evidence describes intent only. It cannot grant a download or a paid operation. */
export function parseCreationConstraints(prompt: string) {
  const result = {} as Record<ConstraintTarget, ConstraintDecision>;
  const keys = Object.keys(targets) as ConstraintTarget[];
  for (const key of keys) result[key] = { state: "undecided", evidence: [] };

  // Carry an explicit modifier through a coordinated list, never across a sentence
  // or a new instruction. Classify each occurrence before resolving conflicts.
  const terms = new RegExp(keys.map(key => targets[key].source).join("|"), "giu");
  let listState: CreationConstraintState = "mentioned";
  let listStart = 0;
  const separator = /(?:\b(?:and|or|but)\b|、|以及|和|与|或|且|但是|但|然而)/iu;
  for (const clause of prompt.matchAll(/(?:[^。.!?！？；;\n，,]|\.(?=\w))+/gu)) {
    const start = clause.index;
    const text = clause[0];
    const normalized = text.normalize("NFKC");
    const examples = [...normalized.matchAll(/(?:example|phrase|quote|label|title|示例|字样|标题|引用)\s*[:=]?\s*["“「][^"”」\n]*["”」]/giu)];
    if (!/[,，]/u.test(prompt[start - 1] ?? "")) listState = "mentioned";
    const mentions = [...normalized.matchAll(terms)];
    for (const [index, term] of mentions.entries()) {
      const prev = mentions[index - 1];
      const next = mentions[index + 1];
      const left = normalized.slice(prev ? prev.index + prev[0].length : 0, term.index);
      const right = normalized.slice(term.index + term[0].length, next?.index);
      const before = left.split(separator).at(-1)!;
      const after = right.split(separator)[0]!;
      const list = /^(?:\s|、|以及|和|与|或|及|\/|\+|&|\b(?:and|or)\b)*$/iu.test(left) ||
        /^\s*[\w.-]+\s+(?:and|or)\s+$/iu.test(left) && !directive.test(left) && !negative.test(left);
      const quoted = examples.some(item => item.index <= term.index && term.index < item.index + item[0].length);
      const local = quoted ? "mentioned" : /^(?:零付费|不花钱)$/u.test(term[0]) || /(?:零|无)\s*$/u.test(before)
        ? "forbidden" : classifyMention(before, after);
      const inherited: boolean = !quoted && list && local === "mentioned" && listState !== "mentioned";
      if (!inherited) listStart = start;
      const key = keys.find(candidate => targets[candidate].exec(term[0])?.[0] === term[0])!;
      const decision = result[key];
      const end = start + text.length;
      const proposed: CreationConstraintState = inherited ? listState : local;
      const question = /[?？]/u.test(prompt[end] ?? "") && (key === "externalModels" || key === "downloads");
      const state: CreationConstraintState = question && proposed !== "forbidden" && !quoted ? "undecided" : proposed;
      decision.evidence.push({ state, start: listStart, end, text: prompt.slice(listStart, end) });
      if (priority[state] > priority[decision.state]) decision.state = state;
      if (key === "downloads" && state === "forbidden" && /^(?:external|外部)/iu.test(term[0])) {
        result.externalModels.evidence.push(decision.evidence.at(-1)!);
        result.externalModels.state = "forbidden";
      }
      listState = state;
    }
    if (!mentions.length && !/^\s*[\w.-]+\s*$/u.test(normalized)) listState = "mentioned";
  }
  return result;
}

/** Compile creator prohibitions into the same per-operation rules enforced at dispatch and resume.
 * All remote generators may incur charges. Local production and creator files stay independent. */
export function creationMediaPolicy(prompt: string, options: Parameters<typeof creatorMediaPolicy>[1] = {}) {
  // Compile this turn independently. A historical deny must not suppress a
  // new prohibition after the creator has changed their mind twice.
  const { prior, approvedRules, ...turn } = options;
  const policy = creatorMediaPolicy(prompt, turn);
  const constraints = parseCreationConstraints(prompt);
  const deny = (key: "paidAssets" | "externalModels" | "downloads", sources: readonly MediaSource[]) => {
    for (const match of constraints[key].evidence) {
      if (match.state !== "forbidden") continue;
      // Only an explicit slot in this particular prohibition can keep it scoped.
      // An unrelated prior rule may also name a word appearing in a global instruction.
      const scoped = key !== "paidAssets" && policy.rules.some(rule => rule.slot)
        ? creatorMediaPolicy(match.text).rules.filter(rule => rule.effect === "deny" && rule.slot)
        : [];
      for (const source of sources) {
        if (policy.rules.some(rule => rule.source === source && rule.effect === "deny" &&
            !rule.provider && (!rule.slot || scoped.some(r => r.source === source && r.slot === rule.slot)))) continue;
        policy.rules.push({ source, effect: "deny", origin: options.origin ?? "creator",
          evidence: (key + " forbidden — " + match.text).slice(0, 200) });
      }
    }
  };
  deny("paidAssets", ["model3d", "image", "music", "sfx", "speech"]);
  deny("downloads", ["downloads"]);
  deny("externalModels", ["model3d"]);
  return creatorMediaPolicy("", { prior, approvedRules: [...(approvedRules ?? []), ...policy.rules] });
}

/** A sealed brief is the oldest input, including for projects whose ledger
 * only contains a subset of its restrictions. Never replay it as a new turn. */
export function projectMediaPolicy(brief?: string, stored?: CreatorMediaPolicy): CreatorMediaPolicy {
  if (!brief) return stored ?? { version: 1, rules: [] };
  return creatorMediaPolicy("", { prior: creationMediaPolicy(brief), approvedRules: stored?.rules ?? [] });
}

/** Never turn a tentative creator suggestion into an external media grant. */
export function restrictCreationMediaPolicy(policy: CreatorMediaPolicy): CreatorMediaPolicy {
  return {
    version: policy.version,
    rules: policy.rules.filter(rule => {
      if (rule.origin !== "creator" || rule.effect !== "allow" ||
          (rule.source !== "model3d" && rule.source !== "downloads")) return true;
      const evidence = rule.evidence.normalize("NFKC");
      const target = rule.source === "downloads" ? "downloads" : "externalModels";
      const decision = parseCreationConstraints(evidence)[target];
      if (decision.evidence.length) {
        return decision.state === "required" ||
          (decision.state === "mentioned" && /允许|同意|\b(?:allow|permit)\b/iu.test(evidence));
      }
      // A scoped provider grant can name just the provider.
      return !optional.test(evidence) && !uncertain.test(evidence) && !negative.test(evidence);
    }),
  };
}
