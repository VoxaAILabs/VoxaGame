import {
  DesignConstraintsSchema, ExperienceProbeSchema, GameplayRuleSchema,
  formatExperienceProbeSchemaHint, proceduralAudioBlocked,
  type CreatorMediaPolicy, type ExperienceProbe, type GameplayRule,
} from "@pressmake/protocol";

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
    example: { action: "playtest_candidate", gameplayCheck: JSON.stringify(sample) },
    usage: [
      "For a partial check send viewports without gameplayCheck. To save and replay omit viewports.",
      "Adapt example controls and metrics. Copy a short exact quote from creatorRequest.",
      "experienceProbe requires action, expected, desktop and mobile.", replayLimits,
      "Conditional touch example " + JSON.stringify(heldTouch) + ". A key takes code and the same until. For timed chords use holdMs.",
      "metric is optional for inspection. A contrast needs a changing metric on each path. Optional finalState:{name,equals} protects an outcome.",
      "For repeat or omit-first omit alternative.", distinctWait, observation,
    ].join(" "),
  };
}

/** Report both paths together. Do not echo raw JSON, unknown fields or nested union internals. */
export function parseGameplayCheck(raw: unknown, partial: boolean) {
  if (partial) throw new Error("Omit gameplayCheck for partial viewports. Omit viewports to save and run both paths. Nothing was written.");
  if (typeof raw !== "string" || raw.length > 16_384) throw new Error(gameplayEncoding + " Maximum 16384 characters.");
  let selection: { experienceProbe?: unknown; gameplayRule?: unknown; replaceRule?: unknown } | null;
  try { selection = JSON.parse(raw); } catch { throw new Error(gameplayEncoding); }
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
  return { experienceProbe: probe.data, gameplayRule: rule.data, replacement: selection?.replaceRule === true };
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
