import { effectiveMediaRules, mediaBlocked, mediaDecision, type CreatorMediaPolicy } from "@pressmake/protocol";

/** Browser-safe. Inputs are fixed host labels and already authorized reference
 * descriptors. Never return filenames, creator prose, paths or image contents. */
export interface AuthorShot {
  label: string;
  width?: number;
  height?: number;
  role: "clean_gameplay" | "hud_overlay" | "action_burst";
  viewport?: "desktop" | "mobile" | "mobile-landscape";
  replay?: true;
  phase?: "action" | "start" | "before input" | "alternate view" | "peak" | "during" | "after";
}

export interface AuthorReference {
  number: number;
  width?: number;
  height?: number;
  name?: string;
  source?: "creator" | "generated-study";
  sha256Hex?: string;
  viewport?: AuthorShot["viewport"];
  phase?: AuthorShot["phase"];
}

function roleHint(text: string) {
  if (/\b(ui|hud|interface|menu|layout|overlay)\b|界面|菜单|面板|按钮/iu.test(text)) return "UI";
  if (/\b(world|scene|environment|landscape|composition|background)\b|场景|世界|构图|环境|背景/iu.test(text)) return "scene";
  if (/\b(3d|asset|model|prop|hero|character|object|turnaround)\b|单体|资产|角色|道具|模型|三视图/iu.test(text)) return "asset";
}

export function viewportHint(text: string): AuthorShot["viewport"] {
  if (/\b(?:mobile landscape|landscape mobile|phone landscape)\b|横屏手机|手机横屏/iu.test(text)) return "mobile-landscape";
  if (/\b(mobile|phone|portrait)\b|手机|移动端|竖屏/iu.test(text)) return "mobile";
  if (/\bdesktop\b|桌面/iu.test(text)) return "desktop";
}

function phaseHint(text: string): AuthorShot["phase"] {
  if (/\b(rear quarter|alternate view)\b|后侧视角/iu.test(text)) return "alternate view";
  if (/\bbefore (input|action)\b|操作前|输入前/iu.test(text)) return "before input";
  if (/\b(start|opening|initial)\b|开场|开局/iu.test(text)) return "start";
  if (/\bpeak\b|峰值/iu.test(text)) return "peak";
  if (/\bafter (input|action)\b|操作后|输入后/iu.test(text)) return "after";
  if (/\baction\b|动作中|操作中/iu.test(text)) return "action";
}

/** An attachment's number is its original slot, never its index after validation.
 * Match only within an indicated device, presentation and moment. Host camera
 * labels describe views, not lens intrinsics or identical game-space poses. */
export function linkAuthorShots(brief: string, shots: readonly AuthorShot[], references: readonly AuthorReference[]) {
  return references.map(({ number, name, source = "creator", sha256Hex, viewport, phase, width, height }, index) => {
    const hint = source === "creator" ? brief.match(new RegExp(
      "(?:图(?:片)?|\\b(?:image|reference|ref))\\s*#?\\s*" + number +
      "(?!\\d)([^,，。;；\\n]{1,80})", "iu",
    ))?.[1] ?? "" : "";
    const file = name?.replace(/[_-]/g, " ") ?? "";
    const role: "scene" | "asset" | "UI" | "unclassified" = source === "generated-study" ? "scene" : roleHint(hint) ?? roleHint(file) ?? "unclassified";
    viewport ??= viewportHint(hint) ?? viewportHint(file);
    phase ??= phaseHint(hint) ?? phaseHint(file);
    const applicable = shots.filter(s => s.viewport && (!viewport || s.viewport === viewport) && s.phase &&
      (phase ? s.phase === phase || (phase === "action" && (s.phase === "peak" || s.phase === "during"))
        : s.phase === "action" || s.phase === "start" || (s.replay && s.phase !== "before input")));
    const ui = (s: AuthorShot) => s.role === "hud_overlay";
    const choices = applicable.filter(s => role === "unclassified" || (role === "UI") === ui(s));
    const picks = new Map<string, AuthorShot>();
    for (const shot of choices) {
      const key = shot.viewport + "/" + (shot.replay ? shot.phase : ui(shot));
      if (!picks.has(key) || (shot.phase === "action" && picks.get(key)?.phase !== "action")) picks.set(key, shot);
    }
    // An anonymous portrait could be a tall asset or a handset screenshot.
    // Aspect is a viewing suggestion only. Never assign a role or device from it.
    const distance = (s: AuthorShot) => width && height && s.width && s.height
      ? Math.abs(Math.log((width * s.height) / (height * s.width))) : Infinity;
    const matches = [...picks.values()].sort((a, b) => distance(a) - distance(b) || Number(ui(a)) - Number(ui(b)));
    const closest = matches[0];
    const aspectHint = !viewport && closest && Number.isFinite(distance(closest))
      ? closest.label + " has the closest aspect ratio. Device and purpose are unconfirmed." : undefined;
    return { number, source, ordinal: index + 1, sha256Hex, width, height, role, viewport, phase, matches, aspectHint } as const;
  });
}

export function authorShotIndex(brief: string, shots: readonly AuthorShot[], references: readonly AuthorReference[]) {
  const replay = "Prioritize one high-impact issue. Recapture with the same seed, inputs, phase and viewport after editing.";
  const fallback = "Use the original brief and numbered gameplay baseline for any missing or unsuitable reference.";
  if (!references.length) return [fallback, replay].join(" ");
  const cues = {
    scene: "subject size, key-light direction, depth layers and readable play space",
    asset: "single-object silhouette, proportions and materials at gameplay scale",
    UI: "information hierarchy, contrast, occlusion and control readability",
    unclassified: "identify the subject first. Use HUD only for UI",
  };
  return [
    "Author-only shot index. Targets follow the baseline, in listed order. Never use targets as captures or production assets.",
    ...linkAuthorShots(brief, shots, references).map(({ number, role, source, viewport, phase, matches, aspectHint }) => {
      const target = source === "creator" ? "Reference " + number : "Generated study";
      const labels = matches.map(s => [s.viewport, s.role, s.phase, s.label].join(" "));
      const missing = "no comparable " + [viewport, phase, role === "UI" ? "HUD" : "gameplay"].filter(Boolean).join(" ") + " view. Recapture before judging.";
      return target + " (" + role + ") " + (labels.length ? "↔ " + labels.join(", ") + " — " + cues[role] + "." : missing) +
        (aspectHint ? " " + aspectHint : "");
    }),
    "Check inferred roles, angle and moment visually. Without camera intrinsics, projection is unknown. Skip mismatched views.",
    fallback, replay,
  ].join("\n");
}

/** This reserved, attempt-specific collection address denotes an observation
 * for the author. It never names a runtime file. Uses existing media identity. */
export function isAuthorStudyPath(path: string | undefined) {
  return !!path && /^art-source\/author-study\/[a-z0-9_-]+\.png$/i.test(path);
}

/** An image grant may cover existing files or just one production asset.
 * Require an affirmative generation instruction in the effective policy.
 * A more specific reference instruction takes precedence over generic art. */
export function allowsAuthorStudy(policy: CreatorMediaPolicy | undefined) {
  if (mediaBlocked(policy, "image") || mediaDecision(policy, "reference") !== "allow") return false;
  const grants = effectiveMediaRules(policy).filter(r => r.effect === "allow" && !r.provider && !r.slot);
  const references = grants.filter(r => r.source === "reference");
  if (references.length) return references.every(({ evidence }) =>
    /^(?:请?(?:做|制作|设计|创建).+并且?)?(?:请|允许|同意|先|帮我|同时|并且?)*生成\s*参考图(?=$|用于|用来|作为|再|并|来)/u.test(evidence) ||
    /^(?:please )?(?:(?:build|make|create|design) .+ and )?generate (?:a )?reference images?(?:$| (?:for|of|showing|with|to) )/iu.test(evidence));
  return grants.some(r => r.source === "image" &&
    /^(?:(?:允许|同意|启用|使用)(?:生成图片|生成图像|生图)|(?:allow|permit|enable|use) image generation\b|generate images\b)/iu.test(r.evidence));
}

export function authorStudy(policy: CreatorMediaPolicy | undefined, attemptId: string, brief: string) {
  if (!/^[a-z0-9_-]+$/i.test(attemptId) || !allowsAuthorStudy(policy)) return;
  const viewport = viewportHint(brief) ?? "desktop";
  const outputPath = "art-source/author-study/" + attemptId + ".png";
  const aspectRatio = viewport === "mobile" ? "9:16" : "16:9";
  return { viewport, outputPath, aspectRatio } as const;
}
