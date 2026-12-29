import {
  DesignConstraintsSchema, ExperienceProbeSchema, GameConfigSchema, GameplayRuleSchema,
  formatExperienceProbeSchemaHint, proceduralAudioBlocked,
  type CreatorMediaPolicy, type ExperienceProbe, type GameConfig, type GameplayRule,
} from "@pressmake/protocol";
import { parseRoundCheck, type RoundCheck } from "./round-check.js";

// A config example is source data. Only the values patch is a tool invocation.
const tuningExample = {
  schemaVersion: 1,
  specs: [
    { key: "kick", label: "回弹幅度", labelEn: "Recoil", type: "number", category: "feel",
      min: 0, max: 30, step: 1, defaultValue: 10, liveFeel: { axis: "impact", higher: "more" } },
    { key: "gap", label: "节拍间隔", labelEn: "Beat interval", type: "number", category: "feel",
      min: 200, max: 800, step: 20, defaultValue: 500, liveFeel: { axis: "pace", higher: "less" } },
  ],
  values: { kick: 10, gap: 500 },
} satisfies GameConfig;

function bindingHelp(engineId: string, keys: string) {
  const owner = 'objectId:"pad",kind:"prop",label:"Pad",tuningKeys:[' + keys + ']';
  return [
    "One stable visible owner per key. Same-axis controls on that owner move together.",
    engineId === "three-3d"
      ? 'Pass config to mountOriginalThreeGame, use ctx.tuning in play and include {' + owner + ',object3d:mesh} in getState(ctx).objects for automatic screenBounds.'
      : 'Bridge getObjects() example: {sceneId:"main",' + owner + ',screenBounds:{x,y,w,h}}.',
    "For picking use current screenBounds {x,y,w,h} in 0–1. Keep tuningSpecs, apply onLiveTuningPatch without restart, return actual state via getTuning.",
  ].join(" ");
}

export function tuningHelp(engineId?: string) {
  if (engineId !== "three-3d" && engineId !== "phaser-2d") return;
  return {
    example: { patch: { kick: 14 } },
    configExample: structuredClone(tuningExample),
    usage: [
      "Pass patch only for existing values. Edit src/config.json specs directly to declare optional liveFeel. Adapt to the creator's main cue.",
      'For named alternatives like finishes, keep the numeric control and supply choices for every value, e.g. [{"value":0,"label":"海蓝","labelEn":"Ocean","color":"#1967cf"},{"value":1,"label":"珊瑚红","labelEn":"Coral","color":"#fe5252"}]. Match swatches to actual materials. Omit color for non-color choices.',
      "higher describes increasing the number. More recoil gives more impact (更有冲击力一点), a longer interval gives less pace (节奏快一点 shortens it). Other axes are response and vitality.",
      bindingHelp(engineId, '"kick","gap"'),
      "Compare the same action at two legal values and undo. A config write or readback alone cannot verify the effect.",
    ].join(" "),
  };
}

export function stageTuningHint(engineId: string | undefined, config: unknown, configKey?: string) {
  if (engineId !== "three-3d" && engineId !== "phaser-2d") return;
  const parsed = GameConfigSchema.safeParse(config);
  const controls = parsed.data?.specs.filter(s => s.type === "number" && s.max > s.min && s.category !== "accessibility" &&
    (configKey === undefined || configKey === s.key));
  if (configKey !== undefined && !controls?.length) return;
  if (controls?.some(s => s.type === "number" && s.liveFeel)) return;
  return [
    !controls ? "Check src/config.json before tuning." : controls.length
      ? "For numbers without liveFeel, prioritize the one driving the requested cue."
      : "If useful, expose the main cue as a number in src/config.json specs (key, label, type, category feel, min/max/step/defaultValue) with matching values.",
    'Optional on that spec: "liveFeel":' + JSON.stringify(tuningExample.specs[0]!.liveFeel) +
      ' for stronger hits as recoil grows, or "liveFeel":' + JSON.stringify(tuningExample.specs[1]!.liveFeel) +
      " when longer intervals slow play. Other axes: response, vitality. Omit if unclear.",
    bindingHelp(engineId, '"yourKey"'),
    "Compare the actual cue before claiming it works.",
  ].join(" ");
}

// Returned on demand. Never expand the transport catalog or the caller's input schema.
const sample = {
  experienceProbe: {
    action: "Select left", expected: "Red lights up", metric: { name: "selected", equals: "red" },
    desktop: [{ type: "key", code: "ArrowLeft", holdMs: 120 }],
    mobile: [{ type: "tap", at: { x: 0.25, y: 0.8 } }],
  },
  gameplayRule: {
    kind: "contrast", quote: "right selects blue", expected: "Blue lights up",
    path: "alternative", alternative: {
      desktop: [{ type: "key", code: "ArrowRight" }],
      mobile: [{ type: "tap", at: { x: 0.75, y: 0.8 } }],
    },
    metric: { name: "selected", equals: "blue" },
  },
} satisfies { experienceProbe: ExperienceProbe; gameplayRule: GameplayRule };

export const gameplayEncoding = "Send gameplayCheck as one JSON string encoding {experienceProbe,gameplayRule}.";
const sampleRound = {
  path: "primary",
  moment: { id: "red-pad", action: "Select left", expected: "The left pad lights up red", mode: "discrete" },
  terminal: {
    outcome: "win", action: "Confirm red", expected: "The red gate opens and the round clears",
    metric: { name: "gatesOpened", equals: 1 },
    append: { desktop: [{ type: "key", code: "Space" }], mobile: [{ type: "tap", at: { target: "confirm" } }] },
  },
} satisfies RoundCheck;
const wait: ExperienceProbe["desktop"][number] = {
  type: "wait", until: { condition: { operator: "eq", metric: "finished", value: true }, timeoutMs: 10000 },
};
// On-demand only. The same sequence schema applies to both the primary and
// the alternative, including steps and timeout sums after path expansion.
const heldTouch: ExperienceProbe["mobile"][number] = {
  type: "multiTap", points: [{ target: "pad" }],
  until: { condition: { operator: "gte", metric: "charge", value: 1 }, timeoutMs: 2000 },
};
const replayLimits = [
  "Each experienceProbe and gameplayRule.alternative device path takes 1–6 steps including waits and at least one real input. Mobile requires touch.",
  "Fixed holdMs 0–1500. Instead, key/chord/drag/multiTap can hold until a condition (timeoutMs 100–5000).",
  "tap takes at:{x,y} ratios 0–1 or at:{target} and optional holdMs only. For a conditional touch hold use multiTap with one point.",
  "After release use a separate wait (until.timeoutMs 100–12000). Sum all until timeouts ≤12000 per path. Keep game timing.",
].join(" ");
const observation = "actionProbes[].observeMs (100–5000 ms) samples a short response. Keep game timing. " +
  "For later outcomes append this after real input in each experienceProbe path (12000 ms total waits per path) " +
  JSON.stringify(wait);
const distinctWait = 'omit-first keeps later waits. For success-only waits use path="alternative" with independent desktop/mobile steps and conditions.';

export function playtestHelp() {
  return {
    example: { action: "playtest_candidate", gameplayCheck: JSON.stringify(sample), roundCheck: JSON.stringify(sampleRound) },
    usage: [
      "For a partial check send viewports without gameplayCheck. To save and replay omit viewports.",
      "Adapt example controls and metrics. Copy a short exact quote from creatorRequest.",
      "Optional roundCheck uses a saved or same-call measured primary or bound contrast. Send as one JSON string or nest the object inside gameplayCheck. No viewports or replaceRule.",
      "Name the last input and visible consequence in moment. Optional quote must contain action verbatim in creatorRequest. Use motion with optional contact, anchor, peakMs and observeMs, or discrete. End each path on an input.",
      "Omit terminal for action inspection alone. For win or lose give action, expected and a changing game metric. Restart is checked. Reuse controls, append on every declared device, or give fullPath with explicit waits if the source has settleMs. Optional setup only verifies a prepared state.",
      "For open play use no terminal or {outcome:'endless',recovery:{id,action,expected,mode,metric,append}} to inspect recovery after the choice. Preserve valid shortcuts. A saved plan does not prove execution.",
      "experienceProbe requires action, expected, desktop and mobile.", replayLimits,
      "Conditional touch example " + JSON.stringify(heldTouch) + ". A key takes code and the same until. For timed chords use holdMs.",
      "roundCheck needs a changing metric on the selected path. A contrast needs one on each path. Optional finalState:{name,equals} protects an outcome.",
      "For repeat or omit-first omit alternative.", distinctWait, observation,
    ].join(" "),
  };
}

/** Report both paths together. Do not echo raw JSON, unknown fields or nested union internals. */
export function parseGameplayCheck(raw: unknown, partial: boolean, standalone?: unknown): {
  experienceProbe?: ExperienceProbe | undefined; gameplayRule?: GameplayRule; replacement: boolean;
  roundCheck?: RoundCheck | undefined;
} {
  if (partial) throw new Error("Omit gameplayCheck and roundCheck for partial viewports. Omit viewports to save and run both paths. Nothing was written.");
  let roundCheck: RoundCheck | undefined;
  if (standalone !== undefined) {
    const hint = "Send roundCheck as one JSON string of at most 16384 characters.";
    if (typeof standalone !== "string" || standalone.length > 16_384) throw new Error(hint);
    let value: unknown;
    try { value = JSON.parse(standalone); } catch { throw new Error(hint); }
    roundCheck = parseRoundCheck(value);
    if (raw === undefined) return { roundCheck, replacement: false };
  }
  if (typeof raw !== "string" || raw.length > 16_384) throw new Error(gameplayEncoding + " Maximum 16384 characters.");
  let selection: { experienceProbe?: unknown; gameplayRule?: unknown; replaceRule?: unknown; roundCheck?: unknown } | null;
  try { selection = JSON.parse(raw); } catch { throw new Error(gameplayEncoding); }
  if (selection?.roundCheck !== undefined) {
    if (roundCheck) throw new Error("Supply roundCheck only once.");
    roundCheck = parseRoundCheck(selection.roundCheck);
  }
  if (roundCheck && Object.keys(selection ?? {}).some(k => !["experienceProbe", "gameplayRule", "roundCheck"].includes(k)))
    throw new Error("Unknown gameplayCheck field or rule replacement. Send roundCheck separately from proposals.");
  const probe = ExperienceProbeSchema.optional().safeParse(selection?.experienceProbe);
  const rule = GameplayRuleSchema.safeParse(selection?.gameplayRule);
  if (!probe.success || !rule.success) {
    const issues = [
      ...(probe.error?.issues ?? []).map(i => ({ ...i, field: ["experienceProbe", ...i.path].join(".") })),
      ...(rule.error?.issues ?? []).map(i => ({ ...i, field: ["gameplayRule", ...i.path].join(".") })),
    ];
    const fields = new Set(issues.map(i => i.field));
    const paths = [...fields].filter(f => !fields.has(f + ".code") && !fields.has(f + ".at"));
    const timing = issues.some(i => /\.(holdMs|until|steps|durationMs)(\.|$)/.test(i.field) ||
      (i.code === "unrecognized_keys" && i.keys.includes("until")) ||
      (/\.(desktop|mobile|mobile-landscape)$/.test(i.field) && ["too_big", "too_small", "custom"].includes(i.code)));
    const hints = [
      paths.some(f => /\.(action|expected)$/.test(f)) && "Use non-empty action and expected strings.",
      paths.some(f => /^gameplayRule(\.(kind|quote|path))?$/.test(f)) &&
        "Use kind contrast with exact quote, path and expected, or pending with quote, or open.",
      timing && replayLimits,
      !timing && paths.some(f => /\.(desktop|mobile)/.test(f)) &&
        'Use arrays of {"type":"key","code":"KeyA","holdMs":120} or {"type":"tap","at":{"x":0.25,"y":0.8}}. Keys take holdMs or until.',
      paths.some(f => /\.(metric|finalState)/.test(f)) && 'Use {"name":"score","equals":1}.',
      issues.find(i => i.code === "too_small" || i.code === "too_big" || i.code === "custom")?.message,
    ];
    throw new Error("Invalid gameplayCheck at " + paths.slice(0, 6).join(", ") + ". " +
      (hints.filter(Boolean).join(" ") || "Check the playtest_candidate example in describe_action."));
  }
  return { experienceProbe: probe.data, gameplayRule: rule.data, replacement: selection?.replaceRule === true, roundCheck };
}

export function readGameplayDesign(raw: unknown) {
  const result = DesignConstraintsSchema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues.find(i => i.path[0] === "actionProbes" && i.path[2] === "observeMs");
  if (issue) throw new Error("design-constraints.json actionProbes[" + issue.path[1] + "].observeMs. " + observation + " " + distinctWait);
  const replayIssue = result.error.issues.find(i => i.path[0] === "experienceProbe" ||
    (i.path[0] === "gameplayRule" && i.path[1] === "alternative"));
  if (replayIssue) throw new Error("design-constraints.json " + replayIssue.path.join(".") + ". " + replayLimits);
  throw result.error;
}

export function playtestFeedback(summary: string, failedAssertions: string[]) {
  if (failedAssertions.some(s => s.includes("locked regression probe") && s.includes("Replay condition timed out"))) {
    return { summary: summary + " | " + distinctWait, failedAssertions };
  }
  // The host repeats the same example for every invalid path, then repeats it
  // in the summary. Keep the first example and all path-specific diagnostics.
  if (summary.startsWith("Candidate validation failed: SCHEMA_INVALID")) {
    if (/experienceProbe|gameplayRule\.alternative/.test(summary)) summary += " | " + replayLimits;
    const example = " — " + formatExperienceProbeSchemaHint();
    const parts = summary.split(example);
    if (parts.length > 2) return {
      summary: parts[0] + example + parts.slice(1).join(""),
      failedAssertions: failedAssertions.map(s => s.replaceAll(example, "")),
    };
  }
  return { summary, failedAssertions };
}

/** A typechecked quick reference for the mounted shell, not a second render loop. */
export function threeStageReference(engineId?: string, policy?: CreatorMediaPolicy) {
  if (engineId !== "three-3d") return {};
  const audio = !proceduralAudioBlocked(policy, "sfx");
  return { runtimeApi: [
    'import { mountOriginalThreeGame } from "@pressmake/three-runtime";',
    "// The shell renders and observes. Supply lights, materials and camera framing.",
    "const game = await mountOriginalThreeGame({ container, title, selfManagedWorld: true,",
    "  onInit(ctx) { ctx.camera.lookAt(ctx.scene.position); /* PerspectiveCamera, Scene */ },",
    "  onReset(ctx, seed) {}, onStart(ctx) {}, onTouchAction(id, active) {},",
    "  onFixedStep(ctx, dt, elapsed) { /* simulation */ }, onInterpolate(ctx, alpha, dt, elapsed) {},",
    "  onFrame(ctx, dt, elapsed) { /* presentation */ },",
    "  getState(ctx) { return { metrics: { /* real scalar state */ } }; },",
    audio && "  starterAudio: true, // opt in for built-in effects and telemetry. Omit for silence.",
    "});",
    "// In selfManagedWorld, call ctx.setFocalObject(subject) with the real visual focus (Object3D or Group). Frame it clearly across viewports, even in scenes without a player character.",
    "// selfManagedWorld keeps the default HUD. In play, reuse the top-right #btn-hud-restart.",
    audio && "// starterAudio adds #btn-mute beside it (at least 44 CSS px plus an 8 px gap).",
    "// On the next frame after start and on resize, measure visible buttons with getBoundingClientRect().",
    "// Keep custom counters clear. Avoid fixed offsets and duplicate restart controls.",
    "// uiSurface replaces the default HUD. Optional data-pm-hud marks custom DOM for audit only.",
    '// Only for a genuinely soundless game, report audioMode: "silent" in getState().metrics on every device.',
    "// No music, initial mute and Voxa Play hasAudio alone do not declare silence for ordinary playtests.",
    "// Required audio needs real input-driven sound and measured telemetry. Never fabricate readings.",
    audio && "// Call on user input. ctx.audioContext may be null.",
    audio && 'function cue() { const ctx = game.context; ctx.unlockAudio(); return !ctx.isMuted() && ctx.triggerAudioEvent("action", { intensity: 1, pitchScale: 1 }); }',
    audio && "// Custom audioTelemetry() supplies measured audioMuted, audioUnlocked, audioContextState, audioCueCount, audioPeakDelta, audioOutputPeak.",
    "// Use game.dispose() on teardown. Only native loops need registerSceneProbe({renderer,scene,camera}) and renderSceneFrame. See three-3d-creator/references/three-runtime-api.md if staged.",
  ].filter(Boolean).join("\n") };
}
