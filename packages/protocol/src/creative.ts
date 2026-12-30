import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";
import { classifyPromptEngineAndDimension, hasPositiveKartGameplay } from "./catalog.js";
import { CreationStageIdSchema } from "./creative-job.js";
import { creatorMediaPolicy, formatCreatorMediaLimits, readCreatorMediaLimits, type CreatorMediaPolicy } from "./creator-media.js";

/**
 * Versioned creative intent stored inside `source_rev` (`design-constraints.json`).
 * Prevents turn 10-30 edits from silently drifting core feel, rules, readability, or art direction.
 */
export const LockedRuleSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  lockedAtRevision: z.number().int().nonnegative().refine(Number.isSafeInteger),
  category: z.enum(["feel", "rule", "visual", "audio", "camera", "accessibility"]),
});
export type LockedRule = z.infer<typeof LockedRuleSchema>;

export const ART_DIRECTION_PRESET_IDS = [
  "pixel-retro",
  "cozy-watercolor",
  "neon-cyber",
  "cel-anime",
  "lowpoly-3d",
  "ink-handdrawn",
  "custom",
] as const;
export type ArtDirectionPresetId = (typeof ART_DIRECTION_PRESET_IDS)[number];

export const ArtDirectionSchema = z
  .object({
    presetId: z.enum(ART_DIRECTION_PRESET_IDS).default("custom"),
    stylePrompt: z.string().trim().max(800).default(""),
    paletteHex: z
      .array(
        z
          .string()
          .trim()
          .regex(/^#[0-9a-fA-F]{6}$/, "Palette color must be a #RRGGBB hex string")
          .transform((hex) => hex.toUpperCase()),
      )
      .max(8)
      .default([]),
    lighting: z.string().trim().max(240).default(""),
    cameraStyle: z.string().trim().max(240).default(""),
    avoidList: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
    updatedAt: z.string().datetime().optional(),
  })
  .strict();
export type ArtDirection = z.infer<typeof ArtDirectionSchema>;

export interface ArtDirectionPresetDefinition {
  id: Exclude<ArtDirectionPresetId, "custom">;
  labelZh: string;
  taglineZh: string;
  stylePrompt: string;
  paletteHex: readonly string[];
  lighting: string;
  cameraStyle: string;
  avoidList: readonly string[];
}

export const ART_DIRECTION_PRESETS: readonly ArtDirectionPresetDefinition[] = [
  {
    id: "pixel-retro",
    labelZh: "像素复古",
    taglineZh: "16-bit 清晰像素轮廓、高对比色块与复古街机氛围",
    stylePrompt: "crisp 16-bit pixel art, clean dark pixel outlines, limited cohesive color palette, readable game silhouette, zero anti-aliased blur",
    paletteHex: ["#1A1C2C", "#38B764", "#FFCD75", "#EF7D57", "#F4F4F4"],
    lighting: "flat stepped pixel shading with crisp top-left highlights",
    cameraStyle: "orthographic crisp integer-scaled 2D game view",
    avoidList: ["photorealistic", "blurry gradients", "watermark", "text"],
  },
  {
    id: "cozy-watercolor",
    labelZh: "暖调手绘",
    taglineZh: "温暖绘本水彩笔触、柔和阳光与清新治愈配色",
    stylePrompt: "cozy illustrated indie game art, soft gouache and watercolor brushwork, warm sunlit storybook charm, clean readable silhouettes",
    paletteHex: ["#264653", "#2A9D8F", "#E9C46A", "#F4A261", "#FAF3E0"],
    lighting: "warm golden-hour sunlight with gentle pastel bounce shadows",
    cameraStyle: "inviting stylized storybook 2D/isometric framing",
    avoidList: ["harsh neon", "gritty realism", "cluttered noise", "text"],
  },
  {
    id: "neon-cyber",
    labelZh: "霓虹赛博",
    taglineZh: "深空暗底 + 青粉高能霓虹发光与电音街机质感",
    stylePrompt: "sleek cyberpunk neon arcade game art, deep midnight navy backdrop, glowing cyan and magenta energy accents, bold geometric silhouettes",
    paletteHex: ["#0B1026", "#22D3EE", "#F43F5E", "#A855F7", "#F8FAFC"],
    lighting: "high-contrast rim glow and emissive neon highlights on dark matte surfaces",
    cameraStyle: "crisp high-contrast arcade viewport with dark negative space",
    avoidList: ["muddy brown", "washed-out daytime", "photorealistic", "text"],
  },
  {
    id: "cel-anime",
    labelZh: "赛璐璐动漫",
    taglineZh: "日系动画清透赛璐璐平涂、明快线条与活力高光",
    stylePrompt: "clean anime cel-shaded game illustration, crisp ink linework, vibrant two-tone cel shadows, expressive stylized forms",
    paletteHex: ["#1E293B", "#38BDF8", "#FBBF24", "#FB7185", "#FFF7ED"],
    lighting: "bright crisp key light with sharp cel shadow cutoffs",
    cameraStyle: "dynamic vibrant stylized game framing",
    avoidList: ["muddy painterly noise", "3d uncanny realism", "text", "watermark"],
  },
  {
    id: "lowpoly-3d",
    labelZh: "低多边形 3D",
    taglineZh: "明朗几何切面、清爽低模玩具质感与柔和天光",
    stylePrompt: "stylized low-poly 3D game asset art, clean faceted geometric planes, vibrant matte toy-like PBR materials, crisp readability",
    paletteHex: ["#1D4E89", "#38BDF8", "#FFD166", "#FF6B6B", "#F1F5F9"],
    lighting: "bright hemisphere sky light with soft warm directional sun",
    cameraStyle: "clean 3D isometric or chase-camera game readability",
    avoidList: ["photorealistic grime", "high-frequency micro noise", "text"],
  },
  {
    id: "ink-handdrawn",
    labelZh: "水墨国风",
    taglineZh: "宣纸留白、浓淡墨韵与朱砂鎏金点缀的东方美感",
    stylePrompt: "stylized East Asian ink wash and mineral-pigment game art, expressive brush silhouettes, clean rice-paper contrast, vermilion and gold accents",
    paletteHex: ["#1C1917", "#44403C", "#DC2626", "#D97706", "#F5F0E6"],
    lighting: "atmospheric diffused mist lighting with bold ink contrast",
    cameraStyle: "clean layered scroll composition with uncluttered negative space",
    avoidList: ["neon plastic", "3d glossy chrome", "modern UI clutter", "text"],
  },
] as const;

export function enrichImagePrompt(basePrompt: string, artDirection?: ArtDirection | null): {
  prompt: string;
  appliedArtDirection: boolean;
} {
  const cleanBase = basePrompt.trim();
  const unchanged = { prompt: cleanBase, appliedArtDirection: false };
  if (!artDirection) return unchanged;
  const segments: string[] = [];
  if (artDirection.stylePrompt.trim()) {
    segments.push(`Art style: ${artDirection.stylePrompt.trim()}`);
  }
  if (artDirection.paletteHex.length > 0) {
    segments.push(`Color palette: ${artDirection.paletteHex.join(", ")}`);
  }
  if (artDirection.lighting.trim()) {
    segments.push(`Lighting: ${artDirection.lighting.trim()}`);
  }
  if (artDirection.cameraStyle.trim()) {
    segments.push(`Framing: ${artDirection.cameraStyle.trim()}`);
  }
  if (artDirection.avoidList.length > 0) {
    segments.push(`Avoid: ${artDirection.avoidList.join(", ")}`);
  }
  if (segments.length === 0) return unchanged;
  const suffix = `[Project Art Style Bible] ${segments.join(". ")}.`;
  return { prompt: cleanBase ? `${cleanBase}\n\n${suffix}` : suffix, appliedArtDirection: true };
}

export function formatArtDirectionImagePrompt(basePrompt: string, artDirection?: ArtDirection | null): string {
  return enrichImagePrompt(basePrompt, artDirection).prompt;
}

export function inferSlotAspectRatio(slot?: {
  kind?: string | undefined;
  expectedWidth?: number | undefined;
  expectedHeight?: number | undefined;
} | null): "1:1" | "16:9" | "9:16" | "4:3" | "3:4" {
  const w = slot?.expectedWidth;
  const h = slot?.expectedHeight;
  if (w && h && w > 0 && h > 0) {
    const ratio = w / h;
    if (ratio >= 1.55) return "16:9";
    if (ratio >= 1.15) return "4:3";
    if (ratio <= 0.65) return "9:16";
    if (ratio <= 0.87) return "3:4";
    return "1:1";
  }
  if (slot?.kind === "poster" || slot?.kind === "background") return "16:9";
  return "1:1";
}

export function buildSlotImagePrompt(params: {
  basePrompt: string;
  slot?: {
    slotId: string;
    kind: string;
    label?: string | undefined;
    expectedWidth?: number | undefined;
    expectedHeight?: number | undefined;
  } | null;
  constraints?: DesignConstraints | null | undefined;
  projectName?: string | null | undefined;
}): string {
  const cleanBase = params.basePrompt.trim();
  const blocks: string[] = [];
  if (cleanBase) blocks.push(cleanBase);

  const c = params.constraints;
  const gameTitle = c?.gameTitle?.trim() || params.projectName?.trim() || "";
  const isPoster = params.slot?.kind === "poster";

  const contextParts: string[] = [];
  if (gameTitle) contextParts.push(`Game title: ${gameTitle}`);
  if (c?.engineId?.trim()) contextParts.push(`Engine: ${c.engineId.trim()}`);
  if (c?.coreFantasy?.trim()) contextParts.push(`Theme & core fantasy: ${c.coreFantasy.trim()}`);
  if (c?.coreLoop?.trim()) contextParts.push(`Gameplay: ${c.coreLoop.trim()}`);
  if (c?.visualDirection) {
    if (c.visualDirection.palette.length > 0) {
      contextParts.push(`Game color palette: ${c.visualDirection.palette.join(", ")}`);
    }
    if (c.visualDirection.readabilityHierarchy.length > 0) {
      contextParts.push(`Key visual elements: ${c.visualDirection.readabilityHierarchy.join("; ")}`);
    }
    if (c.visualDirection.camera.trim()) {
      contextParts.push(`Visual perspective: ${c.visualDirection.camera.trim()}`);
    }
    if (isPoster && c.visualDirection.uiSafeZones.trim()) {
      contextParts.push(`Title/UI safe zones: ${c.visualDirection.uiSafeZones.trim()}`);
    }
  }
  if (contextParts.length > 0) {
    blocks.push(`[Game Context] ${contextParts.join(". ")}.`);
  }

  if (params.slot) {
    const slotParts: string[] = [];
    const label = params.slot.label?.trim() || params.slot.slotId;
    slotParts.push(`Slot: ${label} (${params.slot.kind})`);
    if (params.slot.expectedWidth && params.slot.expectedHeight) {
      slotParts.push("Asset dimensions: " + params.slot.expectedWidth + " × " + params.slot.expectedHeight);
    }
    if (isPoster) {
      slotParts.push(
        "Full-bleed title artwork filling the requested aspect ratio to the edges; match the game's theme, vehicles/characters, and atmosphere faithfully; do NOT render any text, title letters, logos, UI buttons, or watermarks",
      );
    } else if (params.slot.kind === "background") {
      slotParts.push("In-game scenery at the player camera angle. Keep interactive objects separate and leave clear space behind them; match the playfield proportions and layer depth.");
    } else if (params.slot.kind === "spritesheet") {
      slotParts.push("Keep a consistent camera, scale, anchor and lighting across animation frames and match the specified grid.");
    } else if (params.slot.kind === "sprite") {
      slotParts.push("Single centered game sprite matching the game's theme and art style, clean silhouette, no text");
    }
    blocks.push(`[Target Asset] ${slotParts.join(". ")}.`);
  }

  return formatArtDirectionImagePrompt(blocks.join("\n\n"), c?.artDirection);
}

export const MAX_SKILL_FILE_BYTES = 32 * 1024;
export const SKILL_SLUG_PATTERN = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{1,47}$/;

export const PROP_3D_PRESETS = ["crate", "crystal", "tree", "spaceship", "tower", "coin"] as const;
export type Prop3DPresetId = (typeof PROP_3D_PRESETS)[number];
export const Prop3DPresetIdSchema = z.enum(PROP_3D_PRESETS);

export const PLAYABLE_AD_MODES = ["standard", "mraid"] as const;
export type PlayableAdMode = (typeof PLAYABLE_AD_MODES)[number];
export const PlayableAdModeSchema = z.enum(PLAYABLE_AD_MODES);

export const PLAYABLE_AD_BUDGET_TIERS = ["ad_ready_2mb", "ad_ready_5mb", "web_only"] as const;
export type PlayableAdBudgetTier = (typeof PLAYABLE_AD_BUDGET_TIERS)[number];
export const PlayableAdBudgetTierSchema = z.enum(PLAYABLE_AD_BUDGET_TIERS);

export const ProjectSkillScopeSchema = z.enum(["studio", "engine", "project"]);
export type ProjectSkillScope = z.infer<typeof ProjectSkillScopeSchema>;

export const ProjectSkillSummarySchema = z
  .object({
    slug: z.string().regex(SKILL_SLUG_PATTERN),
    name: z.string().min(1).max(80),
    description: z.string().max(400),
    scope: ProjectSkillScopeSchema,
    editable: z.boolean(),
    engineId: z.string().min(1).max(64).optional(),
    bodyPreview: z.string().max(280).optional(),
    content: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
    body: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
    sha256Hex: z.string().refine(isValidSha256Hex).optional(),
  })
  .strict();
export type ProjectSkillSummary = z.infer<typeof ProjectSkillSummarySchema>;

/** Validated skill instructions captured for one coding turn. The slug is the agent-facing name. */
export interface CodingSkill {
  slug: string;
  description: string;
  body: string;
  disableModelInvocation: boolean;
  /** References captured with the skill for this turn. An empty list means the skill has none. */
  references?: readonly { slug: string; body: string }[];
}

const SKILL_MENTION_REGEX =
  /(?:^|[\s(（【「『,，、;；:：])\$([a-z0-9][a-z0-9-]{1,47})(?=$|[\s)）】」』,.，。!！?？;；:：])/gi;

/**
 * Extracts explicit `$skill-slug` mentions matched against the project's available skills.
 * Ignores numeric currency (`$5`, `$100`), template tokens (`$&`), and unknown `$words`.
 */
export function parseSkillMentions(
  prompt: string,
  availableSlugs: readonly string[],
  maxSkills = 6,
): string[] {
  if (!prompt || availableSlugs.length === 0) return [];
  const canonicalByLower = new Map<string, string>();
  for (const raw of availableSlugs) {
    const clean = raw.trim().toLowerCase();
    if (SKILL_SLUG_PATTERN.test(clean)) {
      canonicalByLower.set(clean, clean);
    }
  }
  if (canonicalByLower.size === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  SKILL_MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SKILL_MENTION_REGEX.exec(prompt)) !== null) {
    const candidate = match[1]!.toLowerCase();
    const resolved = canonicalByLower.get(candidate);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    found.push(resolved);
    if (found.length >= maxSkills) break;
  }
  return found;
}

const replayRatio = z.number().finite().min(0).max(1);
const replayPoint = z.union([
  z.object({ x: replayRatio, y: replayRatio }).strict(),
  z.object({ target: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict(),
]);
const replayKeyCode = z.string().regex(
  /^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Shift(Left|Right)|Control(Left|Right)|Alt(Left|Right)|Space|Enter)$/,
);
const mouseCode = z.enum(["MouseLeft", "MouseRight", "MouseMiddle"]);
const chordCode = z.union([replayKeyCode, mouseCode]);
const chordPoint = z.object({ x: replayRatio, y: replayRatio }).strict();
const chordShape = z.object({
  codes: z.array(chordCode).min(1).max(4),
  at: chordPoint.optional(),
  downMs: z.array(z.number().int().min(0).max(4000)).max(4).optional(),
  upMs: z.array(z.number().int().min(0).max(4000)).max(4).optional(),
});

function validateChord({ codes, at, downMs, upMs }: z.infer<typeof chordShape>, duration: number,
  invalid: (message: string) => void) {
  if (new Set(codes).size !== codes.length) invalid("Use distinct chord codes");
  if (codes.some(code => code.startsWith("Mouse")) !== !!at) {
    invalid("Supply normalized at:{x,y} only for a chord containing mouse buttons");
  }
  if ((downMs && (downMs.length !== codes.length || Math.min(...downMs) !== 0)) ||
      (upMs && (upMs.length !== codes.length || Math.max(...upMs) !== duration))) {
    invalid("Use one offset per code, first press at 0 and last release at holdMs");
  }
  if (codes.some((_, i) => (downMs?.[i] ?? 0) > (upMs?.[i] ?? duration))) {
    invalid("Chord downMs cannot exceed upMs");
  }
}

// Interactive diagnostics use the same physical codes as replay for chords.
// A single key still accepts the wider set supported by the browser adapter.
const inputMs = z.number().finite().min(0).max(4000);
const inputSamples = z.array(z.object({
  phase: z.enum(["before", "held", "release", "after"]),
  offsetMs: z.number().int().min(0).max(5000).optional(),
  screenshot: z.boolean().optional(),
}).strict()).optional();
const diagnosticActionId = z.string().trim().min(1).max(96).optional();

export const InteractiveInputSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("key"), code: z.string().trim().min(1), actionId: diagnosticActionId,
    holdMs: inputMs.optional(), samples: inputSamples,
  }).strict(),
  z.object({
    type: z.literal("chord"), ...chordShape.shape, actionId: diagnosticActionId,
    holdMs: inputMs.optional(),
    samples: inputSamples,
  }).strict(),
  z.object({
    type: z.literal("tap"), x: replayRatio, y: replayRatio, actionId: diagnosticActionId,
    holdMs: inputMs.optional(), samples: inputSamples,
  }).strict(),
  z.object({
    type: z.literal("drag"), fromX: replayRatio, fromY: replayRatio, toX: replayRatio, toY: replayRatio, actionId: diagnosticActionId,
    steps: z.number().int().min(1).max(60).optional(),
    durationMs: inputMs.int().optional(), holdMs: inputMs.optional(), samples: inputSamples,
  }).strict(),
]).superRefine((step, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
  const duration = interactiveInputDuration(step);
  if (step.type === "chord") validateChord(step, duration, invalid);
  if (step.type === "key" && mouseCode.safeParse(step.code).success) invalid("Use chord for mouse buttons");
  if ((step.samples?.filter(s => s.phase === "before").length ?? 0) > 1) invalid("Use one pre-input baseline");
  for (const sample of step.samples ?? []) {
    const at = sample.offsetMs ?? 0;
    if (sample.phase === "before" && at) invalid("Before samples precede input and have no offset");
    if (sample.phase === "held" && (at >= duration || (step.type === "chord" &&
        !step.codes.some((_, i) => (step.downMs?.[i] ?? 0) <= at && at < (step.upMs?.[i] ?? duration))))) {
      invalid("held sample must fall inside a held interval");
    }
    if (sample.phase === "release" && at) invalid("For a delay after release use phase after");
  }
});

export type InteractiveInput = z.infer<typeof InteractiveInputSchema>;

/** Diagnostic samples are not formal replay or gate evidence. */
export interface InteractiveInputSample {
  phase: NonNullable<InteractiveInput["samples"]>[number]["phase"];
  offsetMs: number;
  /** Relative to the first dispatch on the monotonic input clock. */
  elapsedMs: number;
  timestampMs: number;
  heldCodes: string[];
  pointer?: { x: number; y: number; buttons?: number };
  snapshot: import("./playtest.js").GameSnapshot | null;
  frameIndex?: number;
  viewportId?: "desktop" | "mobile" | "mobile-landscape";
  sha256Hex?: string;
  captureEndMs?: number;
  /** A held capture can include a later state if composition crossed release. */
  captureCrossedRelease?: boolean;
  captureError?: string;
}

export function interactiveInputDuration(step: InteractiveInput): number {
  if (step.type === "drag") return (step.durationMs ?? 16 * (step.steps ?? 8)) + Math.round(step.holdMs ?? 0);
  return Math.round(step.holdMs ?? (step.type === "key" ? 180 : 120));
}

// Keep the existing burst budget for additional images. The final frame is independent.
export function checkInputSamples(steps: readonly { type: string; samples?: unknown }[]): void {
  let frames = 0;
  let samples = 0;
  for (const step of steps) {
    if (step.samples === undefined) continue;
    const timed = InteractiveInputSchema.parse(step);
    for (const sample of timed.samples ?? []) {
      if (++samples > 25) throw new Error("Use at most 25 input samples per act");
      if (sample.screenshot !== false && ++frames > 4) throw new Error("Use at most 4 sample images per act plus the final frame");
    }
  }
}

const replayMetricValue = z.union([z.string().max(120), z.boolean(), z.number().finite()]);
const replayCondition = z.discriminatedUnion("operator", [
  z.object({ operator: z.literal("eq"), metric: z.string().trim().min(1).max(80), value: replayMetricValue }).strict(),
  z.object({ operator: z.literal("gte"), metric: z.string().trim().min(1).max(80), value: z.number().finite() }).strict(),
  z.object({ operator: z.literal("lte"), metric: z.string().trim().min(1).max(80), value: z.number().finite() }).strict(),
  z.object({ operator: z.literal("phase"), value: z.enum(["menu", "playing", "upgrade", "cleared", "failed", "paused"]) }).strict(),
]);
const REPLAY_MAX_AGGREGATE_WAIT_MS = 12_000;
const replayUntil = z.object({
  condition: replayCondition,
  timeoutMs: z.number().int().min(100).max(5000),
}).strict();
const passiveWaitUntil = z.object({
  condition: replayCondition,
  timeoutMs: z.number().int().min(100).max(REPLAY_MAX_AGGREGATE_WAIT_MS),
}).strict();
const replayInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tap"), at: replayPoint, holdMs: z.number().int().min(0).max(1500).optional() }).strict(),
  z.object({ type: z.literal("wait"), until: passiveWaitUntil }).strict(),
  z.object({
    type: z.literal("drag"), from: replayPoint, to: replayPoint,
    holdMs: z.number().int().min(0).max(1500).optional(),
    durationMs: z.number().int().min(32).max(800).optional(),
    steps: z.number().int().min(2).max(32).optional(),
    cancel: z.literal(true).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("key"),
    code: replayKeyCode,
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("chord"),
    ...chordShape.shape,
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
  z.object({
    type: z.literal("multiTap"),
    points: z.array(replayPoint).min(1).max(3),
    holdMs: z.number().int().min(0).max(1500).optional(),
    until: replayUntil.optional(),
  }).strict(),
]).superRefine((input, ctx) => {
  if (input.type === "chord") {
    const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
    // Legacy replay allowed duplicate keys and deduplicated them on dispatch.
    if (input.at || input.downMs || input.upMs || input.codes.some(c => c.startsWith("Mouse"))) {
      validateChord(input, input.holdMs ?? 120, invalid);
    }
    if (input.until && (input.upMs || input.downMs)) invalid("Use fixed holdMs for timed chords");
  }
  if ("holdMs" in input && input.holdMs !== undefined && "until" in input && input.until) {
    ctx.addIssue({ code: "custom", message: "Use either a fixed holdMs or a bounded until condition" });
  }
});
function withinReplayBudget(inputs: readonly z.infer<typeof replayInput>[]) {
  return inputs.length <= 6 && inputs.some(input => input.type !== "wait") &&
    inputs.reduce((ms, input) => ms + ("until" in input ? input.until?.timeoutMs ?? 0 : 0), 0) <= REPLAY_MAX_AGGREGATE_WAIT_MS;
}
const replaySequence = z.array(replayInput).min(1).max(6).refine(
  withinReplayBudget,
  "Replay requires a real input and allows at most 12000 ms of conditional waits",
);
const mobileReplaySequence = replaySequence.refine(
  inputs => inputs.every(input => input.type !== "key" && input.type !== "chord"),
  "Mobile replay requires touch inputs",
);
const probeMetric = z.object({ name: z.string().trim().min(1).max(80), equals: replayMetricValue }).strict();
export const ExperienceProbeSchema = z.object({
  action: z.string().trim().min(1).max(320),
  expected: z.string().trim().min(1).max(500),
  metric: probeMetric.optional(),
  /** Additional postcondition, never a substitute for an input-driven transition. */
  finalState: probeMetric.optional(),
  // Optional diagnostic. The ordinary action and its existing verification rules stay independent.
  concurrent: z.object({
    heldCode: chordCode, actionCode: chordCode,
    heldMetric: z.string().trim().min(1).max(80),
    at: chordPoint.optional(),
  }).strict().refine(c => c.heldCode !== c.actionCode &&
    [c.heldCode, c.actionCode].some(code => code.startsWith("Mouse")) === !!c.at,
    "Use distinct controls and supply at exactly when using a mouse button").optional(),
  settleMs: z.number().int().min(0).max(1500).optional(),
  desktop: replaySequence.refine(inputs => inputs.every(input => input.type !== "drag" || !input.cancel), "Touch cancellation requires a mobile viewport"),
  mobile: mobileReplaySequence,
  "mobile-landscape": mobileReplaySequence.optional(),
}).strict();
export type ExperienceProbe = z.infer<typeof ExperienceProbeSchema>;

/** One author-selected constraint. The host builds the control path from actual
 * input steps. A declaration is not an observation or publication authority. */
const ruleQuote = z.string().trim().min(1).max(320);
export const GameplayRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open") }).strict(),
  z.object({ kind: z.literal("pending"), quote: ruleQuote }).strict(),
  z.object({
    kind: z.literal("contrast"), quote: ruleQuote,
    path: z.enum(["omit-first", "repeat", "alternative"]),
    alternative: ExperienceProbeSchema.pick({ desktop: true, mobile: true, "mobile-landscape": true }).optional(),
    expected: ExperienceProbeSchema.shape.expected,
    metric: probeMetric.optional(),
    finalState: probeMetric.optional(),
  }).strict(),
]);
export type GameplayRule = z.infer<typeof GameplayRuleSchema>;

/** Optional close inspection, independent of the mandatory playable probe.
 * Earlier inputs establish the state. The last control is the action under test.
 * Only explicitly listed viewports are authorized. */
export const ActionProbeSchema = z.object({
  id: z.string().trim().min(1).max(96),
  action: ExperienceProbeSchema.shape.action,
  expected: ExperienceProbeSchema.shape.expected,
  desktop: ExperienceProbeSchema.shape.desktop.optional(),
  mobile: mobileReplaySequence.optional(),
  "mobile-landscape": mobileReplaySequence.optional(),
  mode: z.enum(["motion", "discrete"]).optional(),
  precondition: replayCondition.optional(),
  contact: replayCondition.optional(),
  outcome: replayCondition.optional(),
  anchor: z.enum(["held", "released"]).optional(),
  peakMs: z.number().int().min(0).max(10000).optional(),
  observeMs: z.number().int().min(100).max(5000).optional(),
}).strict().superRefine((probe, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const paths = [probe.desktop, probe.mobile, probe["mobile-landscape"]].filter(Boolean);
  if (!paths.length) issue("Declare the actual input sequence for at least one viewport");
  if (paths.some(path => path?.at(-1)?.type === "wait")) issue("End with an input. Use observeMs after release");
  if (probe.mode === "discrete" && (probe.anchor || probe.contact || probe.peakMs !== undefined)) {
    issue("Discrete state changes have no intermediate pose");
  }
});
export type ActionProbe = z.infer<typeof ActionProbeSchema>;
// The sealed design file has its own byte limit. Recording a longer list
// does not authorize a larger runtime request.
export const ActionProbesSchema = z.array(ActionProbeSchema)
  .refine(items => new Set(items.map(p => p.id)).size === items.length, "Use distinct action ids");

export const TerminalOutcomeKindSchema = z.enum(["cleared", "failed"]);
export type TerminalOutcomeKind = z.infer<typeof TerminalOutcomeKindSchema>;

export const TerminalNearFinishSetupSchema = z.object({
  hookId: z.string().trim().min(1).max(80).default("near_finish"),
  params: z.record(z.union([z.string().max(120), z.boolean(), z.number().finite()])).optional(),
}).strict();
export type TerminalNearFinishSetup = z.infer<typeof TerminalNearFinishSetupSchema>;

// A named conditional wait closes a stage without changing the replay engine's
// input format. Only finite endings can opt in. Each stage retains the ordinary
// six-step/12s budget. Bound the whole run and its post-restart contact trace.
const checkpoint = z.object({
  type: z.literal("wait"), checkpoint: z.string().trim().min(1).max(80), until: passiveWaitUntil,
}).strict();
const terminalSequence = z.array(replayInput.or(checkpoint)).min(1).max(24).superRefine((steps, ctx) => {
  const stages = new Set<string>();
  let start = 0, totalWait = 0, contacts = 0;
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
  for (const [index, step] of steps.entries()) {
    if ("until" in step) totalWait += step.until?.timeoutMs ?? 0;
    contacts += step.type === "wait" ? 0 : step.type === "multiTap" ? step.points.length :
      step.type === "chord" ? new Set(step.codes).size : 1;
    if ("checkpoint" in step) {
      if (stages.has(step.checkpoint) || stages.size >= 3 || index === steps.length - 1)
        invalid("Use up to three distinct checkpoints followed by a final stage");
      stages.add(step.checkpoint);
    } else if (index !== steps.length - 1) continue;
    if (!withinReplayBudget(steps.slice(start, index + 1)))
      invalid("Each stage needs real input, at most six steps and at most 12000 ms of conditional waits");
    start = index + 1;
  }
  if (totalWait > 24_000 || contacts > 24)
    invalid("A terminal path allows at most 24000 ms of conditional waits and 24 presses or contacts");
});
const terminalTouchSequence = terminalSequence.refine(
  inputs => inputs.every(input => input.type !== "key" && input.type !== "chord"),
  "Mobile replay requires touch inputs",
);

export const TerminalOutcomeProbeSpecSchema = z.object({
  outcome: TerminalOutcomeKindSchema,
  action: z.string().trim().min(1).max(320),
  expected: z.string().trim().min(1).max(500),
  setup: TerminalNearFinishSetupSchema.optional(),
  metric: z.object({ name: z.string().trim().min(1).max(80), equals: replayMetricValue }).strict().optional(),
  settleMs: z.number().int().min(0).max(1500).optional(),
  desktop: terminalSequence.refine(inputs => inputs.every(input => input.type !== "drag" || !input.cancel), "Touch cancellation requires a mobile viewport"),
  mobile: terminalTouchSequence,
  "mobile-landscape": terminalTouchSequence.optional(),
}).strict();
export type TerminalOutcomeProbeSpec = z.infer<typeof TerminalOutcomeProbeSpecSchema>;

export const TerminalPlaytestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("endless"),
    reason: z.string().trim().min(1).max(240).optional(),
  }).strict(),
  z.object({
    kind: z.literal("finite"),
    outcomes: z.array(TerminalOutcomeProbeSpecSchema).min(1).max(2).refine(
      (list) => new Set(list.map((item) => item.outcome)).size === list.length,
      "Terminal playtest outcomes must have unique outcome kinds",
    ),
    requireRestartAfterOutcome: z.boolean().default(true),
  }).strict(),
]);
export type TerminalPlaytest = z.infer<typeof TerminalPlaytestSchema>;

const optionalProse = z.string().trim().min(1).optional();
const proseList = (max: number) => z.array(z.string().trim().min(1)).max(max);

/**
 * Genre anchor locked before implementation so an original game stays recognizable, delivers the
 * genre's native fun, and avoids defaulting to a stock loop. Every field is optional (backward compatible).
 */
export const GenreAnchorSchema = z.object({
  /** What a viewer recognizes within one second of seeing a frame. */
  firstGlance: optionalProse,
  /** The verb loop players of this genre come for. */
  nativeFun: optionalProse,
  /** The concrete win / finish / payoff state. */
  outcome: optionalProse,
  /** The stock or cliché version deliberately NOT being built. */
  rejectedCliche: optionalProse,
  /** One mechanic or presentation twist unique to this game. */
  signatureTwist: optionalProse,
  /** The peak, screenshot-worthy moment of a session. */
  peakMoment: optionalProse,
});
export type GenreAnchor = z.infer<typeof GenreAnchorSchema>;

/** Multi-genre progression arc (beats, difficulty, content inventory, win/lose loop). */
export const ProgressionArcSchema = z.object({
  /** Ordered beats such as onboarding → escalation → twist → climax → resolution. */
  beats: proseList(24).optional(),
  /** What scales over the session and by how much. */
  difficultyCurve: optionalProse,
  /** Real content counts (levels, rooms, enemies, cards, recipes...). */
  contentInventory: proseList(48).optional(),
  /** Fail state, retry cost, and what persists between attempts. */
  winLoseLoop: optionalProse,
});
export type ProgressionArc = z.infer<typeof ProgressionArcSchema>;

function isSafeAssetPlanPath(value: string): boolean {
  try {
    assertSafeRelativePosixPath(value);
    return true;
  } catch {
    return false;
  }
}

/** One planned visible asset that must be produced, reused, or explicitly replaced by its fallback. */
export const AssetPlanItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(400),
  kind: z.string().trim().min(1).max(40),
  targetPath: z.string().trim().min(1).max(260).refine(isSafeAssetPlanPath, "targetPath must be a safe workspace-relative POSIX path"),
  fallback: z.string().trim().min(1).max(600).optional(),
});
export type AssetPlanItem = z.infer<typeof AssetPlanItemSchema>;

export const MAX_ASSET_PLAN_ITEMS = 64;
export const MAX_REGRESSION_PROBES = 12;

export interface GameplayDepthFields {
  genreAnchor?: GenreAnchor | undefined;
  progressionArc?: ProgressionArc | undefined;
  assetPlan?: readonly AssetPlanItem[] | undefined;
}

/** Formats genre anchor, progression arc and asset plan as prompt lines (empty string when nothing is set). */
export function formatGameplayDepthPromptLines(fields: GameplayDepthFields): string[] {
  const lines: string[] = [];
  const anchor = fields.genreAnchor;
  if (anchor) {
    const parts = [
      anchor.firstGlance ? `  - First glance: ${anchor.firstGlance}` : "",
      anchor.nativeFun ? `  - Native fun: ${anchor.nativeFun}` : "",
      anchor.outcome ? `  - Outcome: ${anchor.outcome}` : "",
      anchor.rejectedCliche ? `  - Rejected cliché (do NOT build): ${anchor.rejectedCliche}` : "",
      anchor.signatureTwist ? `  - Signature twist: ${anchor.signatureTwist}` : "",
      anchor.peakMoment ? `  - Peak moment: ${anchor.peakMoment}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`- Genre Anchor:\n${parts.join("\n")}`);
  }
  const arc = fields.progressionArc;
  if (arc) {
    const parts = [
      arc.beats?.length ? `  - Beats: ${arc.beats.join(" → ")}` : "",
      arc.difficultyCurve ? `  - Difficulty curve: ${arc.difficultyCurve}` : "",
      arc.contentInventory?.length ? `  - Content inventory: ${arc.contentInventory.join("; ")}` : "",
      arc.winLoseLoop ? `  - Win/lose loop: ${arc.winLoseLoop}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`- Progression Arc:\n${parts.join("\n")}`);
  }
  if (fields.assetPlan?.length) {
    lines.push(`- Asset Plan (close every item: produced, reused, or explicit fallback):\n${fields.assetPlan
      .map((item) => `  - [${item.id}] ${item.kind} → ${item.targetPath}: ${item.role}${item.fallback ? ` (fallback: ${item.fallback})` : ""}`)
      .join("\n")}`);
  }
  return lines;
}

/**
 * Tolerantly extracts the optional gameplay-depth extensions (genreAnchor, progressionArc, assetPlan)
 * from untrusted tool input. Invalid items are dropped instead of failing the whole plan.
 */
export function normalizeDirectorSpecExtensions(raw: unknown): GameplayDepthFields {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: { genreAnchor?: GenreAnchor; progressionArc?: ProgressionArc; assetPlan?: AssetPlanItem[] } = {};
  const cleanRecord = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const cleaned: Record<string, string | string[]> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (typeof val === "string") {
        if (val.trim()) cleaned[key] = val.trim();
      } else if (Array.isArray(val)) {
        const list = val.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
        if (list.length) cleaned[key] = list;
      }
    }
    return Object.keys(cleaned).length ? cleaned : undefined;
  };
  const anchor = GenreAnchorSchema.safeParse(cleanRecord(rec.genreAnchor));
  if (anchor.success && Object.values(anchor.data).some((v) => v !== undefined)) out.genreAnchor = anchor.data;
  const arc = ProgressionArcSchema.safeParse(cleanRecord(rec.progressionArc));
  if (arc.success && Object.values(arc.data).some((v) => v !== undefined)) out.progressionArc = arc.data;
  if (Array.isArray(rec.assetPlan)) {
    const items = rec.assetPlan.flatMap((item) => {
      const parsed = AssetPlanItemSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }).slice(0, MAX_ASSET_PLAN_ITEMS);
    if (items.length) out.assetPlan = items;
  }
  return out;
}

/**
 * Structured Game Director Specification inspired by high-craft indie game specs.
 * Deliberately places NO artificial low character-count cap on prose fields so creators and
 * planning agents can describe opening shots, lighting, silhouettes, physics tables, and
 * game-specific verification checks in full detail.
 */
export const DirectorSpecSchema = z
  .object({
    /** Opening 2-second sightline & framing (camera angle, foreground hero, moving landmark, mobile portrait crop). */
    openingShot: z.string().trim().min(1).optional(),
    /** Sky/key-light/shadow palette triad, surface colors, dynamic lights, and shading/post-pass recipe. */
    paletteAndLighting: z.string().trim().min(1).optional(),
    /** Recognizable landmarks and living ambient motion (trains, crowds, waterfalls, windmills, birds, beacons). */
    landmarksAndLife: z.array(z.string().trim().min(1)).default([]),
    /** Distinct silhouettes for player hero, rivals/enemies, and hero back/shoulder third-person details. */
    distinctSilhouettes: z.array(z.string().trim().min(1)).default([]),
    /** Concrete feel numbers, single-table physics/visual/audio coupling, secondary inertia motion, and feedback cues. */
    feelAndSecondaryMotion: z.string().trim().min(1).optional(),
    /** Module contract (coordinate conventions, shared state/physics table, single-source event bus). */
    moduleContract: z.string().trim().min(1).optional(),
    /** Game-specific failure-mode QA checks to verify during candidate playtest. */
    verificationChecklist: z.array(z.string().trim().min(1)).default([]),
    /** Optional genre anchor (first glance, native fun, outcome, rejected cliché, twist, peak moment). */
    genreAnchor: GenreAnchorSchema.optional(),
    /** Optional multi-genre progression arc. */
    progressionArc: ProgressionArcSchema.optional(),
    /** Optional closed-loop list of visible assets to produce or reuse. */
    assetPlan: z.array(AssetPlanItemSchema).max(MAX_ASSET_PLAN_ITEMS).optional(),
  })
  .strict();
export type DirectorSpec = z.infer<typeof DirectorSpecSchema>;

export const OriginalIdeaDirectionSchema = z.object({
  dimension: z.enum(["2d", "3d"]),
  gameplay: z.enum(["kart-racing", "road-racing", "water-racing", "other"]),
  playerAction: z.string().trim().min(1),
  outcome: z.string().trim().min(1),
  requirements: z.array(z.string().trim().min(1)),
  references: z.array(z.string().trim().min(1)),
  title: z.string().trim().min(1).max(80),
  directorSpec: DirectorSpecSchema,
}).strict();
export type OriginalIdeaDirection = z.infer<typeof OriginalIdeaDirectionSchema>;

export interface FormatDirectorSpecOptions {
  /**
   * When false, renders the director spec as non-binding adjustable suggestions
   * instead of wrapping unapproved defaults in `MUST HONOR`. Defaults to true
   * for backward compatibility with approved plans and legacy callers.
   */
  approved?: boolean;
}

export function formatDirectorSpecPromptBlock(
  spec?: DirectorSpec | null,
  options?: FormatDirectorSpecOptions,
): string {
  if (!spec) return "";
  const lines: string[] = [];
  if (spec.openingShot) lines.push(`- Opening Shot (First 2 Seconds): ${spec.openingShot}`);
  if (spec.paletteAndLighting) lines.push(`- Palette & Lighting: ${spec.paletteAndLighting}`);
  if (spec.landmarksAndLife.length > 0) {
    lines.push(`- Landmarks & Living World:\n${spec.landmarksAndLife.map((item) => `  - ${item}`).join("\n")}`);
  }
  if (spec.distinctSilhouettes.length > 0) {
    lines.push(`- Distinct Silhouettes & Hero Back Details:\n${spec.distinctSilhouettes.map((item) => `  - ${item}`).join("\n")}`);
  }
  if (spec.feelAndSecondaryMotion) lines.push(`- Feel, Physics & Secondary Motion: ${spec.feelAndSecondaryMotion}`);
  if (spec.moduleContract) lines.push(`- Module Contract: ${spec.moduleContract}`);
  if (spec.verificationChecklist.length > 0) {
    lines.push(`- Game-Specific Verification Checklist:\n${spec.verificationChecklist.map((item) => `  - ${item}`).join("\n")}`);
  }
  lines.push(...formatGameplayDepthPromptLines(spec));
  if (lines.length === 0) return "";
  const header =
    options?.approved === false
      ? "[Director Suggestions — Adjustable Defaults (Unapproved)]"
      : "[Director Production Specification — MUST HONOR]";
  return [header, ...lines].join("\n");
}

/**
 * Lightweight staged creative context passed to a single creation stage.
 * - Preserves `originalPrompt` verbatim with zero truncation.
 * - Separates explicit `userHardConstraints` and `approvedConventions` from non-binding `adjustableSuggestions`.
 * - Gates optional platform tax (`uiSkinRequired`, `directEditRequired`) behind explicit opt-in flags.
 */
export const StagedCreativeContextSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    stage: CreationStageIdSchema,
    /** Verbatim original creator prompt (never truncated). */
    originalPrompt: z.string().min(1),
    userHardConstraints: z.array(z.string().trim().min(1)).default([]),
    approvedConventions: z.array(z.string().trim().min(1)).default([]),
    adjustableSuggestions: z.array(z.string().trim().min(1)).default([]),
    uiSkinRequired: z.boolean().default(false),
    directEditRequired: z.boolean().default(false),
    activeStageGoal: z.string().trim().min(1).optional(),
    relevantEvidenceSummary: z.array(z.string().trim().min(1)).default([]),
    directorSpec: DirectorSpecSchema.optional(),
    directorSpecApproved: z.boolean().default(false),
  })
  .strict();
export type StagedCreativeContext = z.infer<typeof StagedCreativeContextSchema>;

/**
 * Formats a lightweight stage-scoped creative context block without boilerplate tax.
 * Never truncates `originalPrompt`, never forces opt-in UI skin / direct-edit glue unless
 * explicitly declared, and never wraps unapproved suggestions in `MUST HONOR`.
 */
export function formatStagedCreativeContextPromptBlock(context: StagedCreativeContext): string {
  const parsed = StagedCreativeContextSchema.parse(context);
  const sections: string[] = [
    `[Original Creator Prompt (Verbatim)]\n${parsed.originalPrompt}`,
  ];
  if (parsed.userHardConstraints.length > 0) {
    sections.push(
      `[User Hard Constraints]\n${parsed.userHardConstraints.map((item) => `- ${item}`).join("\n")}`,
    );
  }
  if (parsed.approvedConventions.length > 0) {
    sections.push(
      `[Approved Conventions]\n${parsed.approvedConventions.map((item) => `- ${item}`).join("\n")}`,
    );
  }
  if (parsed.activeStageGoal) {
    sections.push(`[Stage Goal (${parsed.stage})]\n${parsed.activeStageGoal}`);
  }
  if (parsed.relevantEvidenceSummary.length > 0) {
    sections.push(
      `[Stage Evidence & Open Targets]\n${parsed.relevantEvidenceSummary.map((item) => `- ${item}`).join("\n")}`,
    );
  }
  const optInFlags: string[] = [];
  if (parsed.uiSkinRequired) optInFlags.push("- uiSkinRequired: true (author opted into custom UI skin generation)");
  if (parsed.directEditRequired) optInFlags.push("- directEditRequired: true (author opted into explicit direct-edit bindings)");
  if (optInFlags.length > 0) {
    sections.push(`[Opt-In Capabilities]\n${optInFlags.join("\n")}`);
  }
  if (parsed.adjustableSuggestions.length > 0) {
    sections.push(
      `[Adjustable Suggestions (Non-Binding Defaults)]\n${parsed.adjustableSuggestions.map((item) => `- ${item}`).join("\n")}`,
    );
  }
  if (parsed.directorSpec) {
    const formatted = formatDirectorSpecPromptBlock(parsed.directorSpec, {
      approved: parsed.directorSpecApproved,
    });
    if (formatted) sections.push(formatted);
  }
  return sections.join("\n\n");
}

export interface DirectorPromptEnhancerParams {
  rawPrompt: string;
  scope?: "first-playable" | "edit";
  preparingOriginal?: boolean;
  engineId?: string;
  projectName?: string;
  lookPreset?: string;
  worldTheme?: string;
  artDirection?: ArtDirection | null;
  existingSummary?: string;
  projectCreatorRequest?: string;
  mediaPolicy?: CreatorMediaPolicy;
}

/**
 * Heuristic deciding whether a creator's first-turn prompt on a blank project is a brief,
 * unstructured idea that benefits from automatic Director-Prompt expansion.
 * Skips direct implementation requests and prompts that are already detailed or structured.
 */
export function shouldAutoEnhancePrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  const noExpansion = /(?:^|[，。；！？,.!?;\n]\s*)(?:(?:请|please)\s*)?(?:(?:不要|不用|无需|别|不必)\s*(?:AI\s*)?扩写|按原文(?:发送|执行|实现)|(?:do not|don't|never)\s+(?:expand|rewrite|enhance)\b|use (?:my|the) (?:original|exact) (?:wording|prompt)\b)/iu;
  if (noExpansion.test(trimmed)) return false;
  const chineseBuild = /(?:^|[。！？.!?；;\n]\s*)(?:请\s*)?(?:继续\s*)?直接\s*(?:实现|实施|制作|构建|开做)\s*([^。！？.!?；;\n]*)/.exec(trimmed);
  if (chineseBuild && !/^(?:(?:一个|一份|一套)\s*)?(?:(?:实施|实现|制作|设计|开发)\s*)?(?:计划|规划|方案|提案|大纲|步骤|规格|前)/.test(chineseBuild[1]!)) {
    return false;
  }
  const englishBuild = /(?:^|[.!?;\n]\s*)(?:please\s+)?directly\s+(?:implement|build)\b\s*([^.!?;\n]*)/i.exec(trimmed);
  if (englishBuild && !/^(?:(?:an?|the)\s+)?(?:(?:implementation|production|development|design)\s+)?(?:plan|proposal|outline|specification)\b/i.test(englishBuild[1]!)) {
    return false;
  }
  if (/^\s*#{1,3}\s+/m.test(trimmed)) return false;
  if (/(?:OPENING SHOT|ART DIRECTION|GAME-SPECIFIC VERIFICATION|首帧镜头|美术方向与光影|交付前专项自检)/i.test(trimmed)) {
    return false;
  }
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const bulletLines = nonEmptyLines.filter((line) => /^\s*(?:[-*•]|\d+[.)、])\s+/.test(line));
  if (bulletLines.length >= 3 && nonEmptyLines.length >= 4) return false;
  const hasControls = /方向键|键盘|鼠标|空格键|点击|拖动|触控|长按|滑动|\b(?:WASD|arrow keys?|keyboard|tap|click|hold|swipe|drag|press|touch controls?)\b/iu.test(trimmed);
  const hasOutcome = /获胜|胜利|通关|过关|达标|游戏结束|\b(?:win|victory|game over|level complete|goal is|finish line)\b/iu.test(trimmed);
  const hasRecovery = /重开|重玩|重来|重试|复活|回到起点|回起点|\b(?:restart|replay|retry|respawn|reset)\b/iu.test(trimmed);
  return !(hasControls && hasOutcome && hasRecovery);
}

/**
 * Builds the system + user prompt pair used by PressMake's "Enhance Prompt (AI 扩写导演级 Prompt)"
 * action. Intentionally imposes NO arbitrary word/character limit so the expanded specification can
 * be as rich, concrete, and playable-game-complete as the creator's idea warrants.
 */
export function buildDirectorPromptEnhancerMessages(params: DirectorPromptEnhancerParams): {
  systemPrompt: string;
  userPrompt: string;
} {
  const raw = params.rawPrompt.trim();
  const hasCjk = /[\u4e00-\u9fff]/.test(raw);
  const smallEdit = params.scope === "edit";
  const intent = classifyPromptEngineAndDimension(raw);
  const engineId = smallEdit ? params.engineId ?? intent.engineId
    : intent.explicitEngine ?? (intent.explicitDimension || intent.excludes3D ? intent.engineId : params.engineId ?? intent.engineId);
  const firstPlayable = params.scope === "first-playable";
  const kartBrief = firstPlayable && hasPositiveKartGameplay(raw);
  const kartIs2D = engineId === "phaser-2d" || (engineId === "godot-4" && intent.dimension === "2d");
  const prior = params.mediaPolicy ?? creatorMediaPolicy(params.projectCreatorRequest ?? "");
  const mediaLimit = readCreatorMediaLimits(raw, prior);
  const imageAllowed = !mediaLimit.blocked.includes("image");
  const engineHint = params.preparingOriginal
    ? "PressMake supports 2D Phaser, 3D Three.js, and Godot when explicitly requested. Describe production requirements and controls from the primary gameplay before a runtime is selected."
    : engineId === "three-3d"
      ? "PressMake Three.js 3D TypeScript/Vite project with `@pressmake/three-runtime` (world-presentation, pixel-diorama, mirror-water, cel materials, scene-dressing, hero-presentation, rig-ik and effects) and native `.glb` support."
      : engineId === "godot-4"
        ? "PressMake Godot 4.x GDScript project with Forward+ / Web gl_compatibility rendering, structured scenes, and real 2D/3D assets."
        : "PressMake Phaser 2D TypeScript/Vite project with crisp sprite/tile pipelines, procedural audio, and responsive desktop + 9:16 mobile controls.";

  const systemPrompt = [
    "You are PressMake's Principal Game Director & Art Director Prompt Architect.",
    smallEdit
      ? "Turn the requested change into a concise implementation brief for this existing game."
      : "Turn the creator's idea into a concrete, editable production brief for a playable game in PressMake.",
    "",
    "CORE RULES:",
    formatCreatorMediaLimits([raw], prior),
    "1. NO ARTIFICIAL LENGTH LIMIT. Include the detail needed to implement and verify the request. Use concise, scannable instructions and retain the creator's exact measurements where given.",
    "2. MATCH CREATOR LANGUAGE: Write in the same primary language as the creator's prompt (" +
      (hasCjk
        ? "Simplified Chinese with clear English technical/UI terms where helpful"
        : "English") +
      "). Preserve every specific character, art style, genre, negative constraint (e.g. 'no coastal', 'not dark night'), and gameplay fantasy the creator asked for — NEVER override or drift their theme.",
    "3. TARGET PRESSMAKE'S REAL STUDIO ARCHITECTURE: " + engineHint,
    "   - NEVER ask for 'one single self-contained HTML file', 'Three.js r128 from cdnjs', or 'zero UI text / 18-second video only'. PressMake builds modular TypeScript/GDScript studio projects with `src/config.json` live tuning sliders, desktop + mobile touch controls, and playable start/restart loops.",
    ...(smallEdit ? [
      "Use three short sections in the creator's language: Change, Keep, and Verify.",
      "Change: Specify the requested change with its target, direction and exact values. Refer to the current implementation for baselines such as the button's position; never invent coordinates or settings.",
      "Keep: Preserve unaffected gameplay, art, maps, inputs and UI behavior. Add no unrelated features or assets.",
      "Verify: Give a focused check of the change against the current version, including applicable controls and viewports.",
    ] : []),
    ...(firstPlayable ? [
      "4. FIRST PLAYABLE SCOPE: Open with creator requirements only. Honor explicit scope, art and gameplay requirements. Include every explicitly requested mode with its own goals. Preserve exact numbers, units, exclusions and technical or media limits.",
      "Then label the director's proposal. Fill only gaps. Unless the creator specified otherwise, design one complete, replayable scenario. Name a concrete goal and walk from the first cue through the player's key decisions to a reachable ending and restart. Leave inferred extras for optional follow-up outside the build and its checks.",
    ] : []),
    ...(params.preparingOriginal ? [
      "Classify the player's primary action. Background art, posters, analogies, and excluded features do not define the genre or dimension. Select kart-racing only for racing karts, road-racing only for road racing, water-racing only for racing on water, and other for everything else.",
    ] : []),
    ...(kartBrief ? [
      "KART FIRST PLAYABLE: Unless the creator explicitly requested more content, design one short original circuit, one readable kart and one practice or time-trial event. Design a reachable bend that demonstrates drift → charge → exit boost with real keyboard and touch input. Verify drift and boost, a valid finish and a clean restart. Specify steering response, grip/slip, readable racing lines and boost feedback. Additional rivals and cups can be follow-up unless requested.",
      kartIs2D
        ? "Frame the road in 2D and expose a handling parameter for live tuning."
        : "Specify the chase camera and expose chaseDistance and a handling parameter for live tuning.",
    ] : []),
    ...(firstPlayable ? [
      "Weave only relevant details into that playthrough. Include AI actors or audio details where they serve the requested game. Skip unrelated mechanics, stock timers and speculative asset lists.",
      "- ART DIRECTION, PALETTE & LIGHTING: Set the opening viewpoint and place the subject and next target clear of the HUD and fingers on desktop and 9:16. Name colors, shapes and light or texture contrasts that reveal the first action. For navigation, show how the camera follows and landmarks guide the route. For close interaction, use a legible close view with clear spacing and state cues.",
      "- Controls and feel: Map exact keys or pointer actions and equivalent touch gestures. For steering, describe each axis of motion or rotation, limits, response on release and collision recovery. For choices, show how to select, cancel where applicable, commit and see the consequence. For timed actions, match the cue to the input window and judgment.",
      "- Where tuning matters, give a starting value or range with units for the most influential parameters and explain the effect on play. Keep suggested values out of creator requirements and pass criteria.",
      "- Feedback: Define what counts as progress. Tie each key event to a visible change and a distinct sound where allowed. Specify how motion, tone or rhythm distinguishes success from a miss or blocked action. Use only permitted assets and techniques.",
      "- GAME-SPECIFIC VERIFICATION CHECKLIST: Give real desktop and touch input sequences with observable results for each required mode. Check the defining interaction, relevant failure or recovery, that the ending triggers once, and that repeated restarts restore fresh state. State expected outcomes without claiming tests ran.",
    ] : []),
    ...(!smallEdit && !firstPlayable ? [
      "4. CONCRETE SECTIONS (apply the ones that serve the game's genre):",
      "   - **首帧镜头与活世界开场 / OPENING SHOT & LIVE ATTRACT SCENE**: Specify camera, focal subject, readable start cue and desktop/9:16 framing. Use moving landmarks and horizon layers when those help the game.",
      "   - **美术方向与光影配色 / ART DIRECTION, PALETTE & LIGHTING**: Concrete sky/key-light/shadow color triad, surface colors, shader/post-pass recipe (e.g. cel-shaded with ink outlines & subtle shadow halftone, 3D pixel diorama with OKLab 90-color Bayer dither & doll's-house cutaway, mirror-water planar reflections, or wet-night neon), and lighting mood.",
      "   - **世界地标与动态生机 / WORLD, TRACK / ARENA & LIVING DETAILS**: Use meaningful landmarks where spatial layout, navigation or scale matters.",
      "   - **角色/载具轮廓与背面细节 / HERO & DISTINCT SILHOUETTES**: Describe the main subject and silhouettes for the characters or vehicles the game needs.",
      "   - **题材锚点 / GENRE ANCHOR**: What a viewer recognizes at first glance, the genre's native fun, the win/finish outcome, the stock cliché you reject, one signature twist, and the peak moment. Respect the creator's genre (puzzle, rhythm, deduction, sim, sports, builder, narrative...) — never default to racing or a generic 30-second arcade loop.",
      "   - **核心玩法、物理手感与二级动态 / CORE LOOP, HANDLING, PHYSICS & SECONDARY MOTION**: Use concrete tuning values for the core interactions and meaningful audiovisual feedback. Specify actor behaviors only if these actors are part of the game.",
      "   - **玩法推进与内容清单 / PROGRESSION ARC & CONTENT INVENTORY**: Ordered beats (onboarding → escalation → twist → climax → resolution), difficulty curve, real content counts, and the win/lose/retry loop.",
      "   - **资产清单 / ASSET PLAN**: Each visible asset with id, role, kind, target path under assets/, and a fallback.",
      "   - **镜头、操作与双端适配 / CAMERA, CONTROLS & DESKTOP/MOBILE UX**: Exact keyboard/mouse bindings, responsive touch controls, camera modes/transitions, minimal high-contrast HUD, and `src/config.json` live tuning knobs.",
      "   - **合成/分层音效 / AUDIO DIRECTION**: Layered continuous ambience/engine/wind + event-driven gameplay transients (Web Audio / SFX) gated on first user interaction.",
      "   - **交付前专项自检清单 / GAME-SPECIFIC VERIFICATION CHECKLIST**: Specify real inputs and observable desktop and mobile results for the core action, recovery and restart.",
    ] : []),
    params.preparingOriginal
      ? '5. Return one JSON object with "expandedPrompt" (the production prompt as a string) and "direction". direction contains dimension ("2d" or "3d"), gameplay ("kart-racing", "road-racing", "water-racing", or "other"), playerAction, outcome, requirements (explicit requests including exclusions), references (illustrative details), title (up to 80 chars), and directorSpec. directorSpec can contain openingShot, paletteAndLighting, landmarksAndLife, distinctSilhouettes, feelAndSecondaryMotion, verificationChecklist, genreAnchor and assetPlan. Preserve the full prose in expandedPrompt. Output valid JSON with no preamble.'
      : "5. OUTPUT ONLY THE EXPANDED PROMPT TEXT ITSELF — no meta preamble ('Here is your enhanced prompt:'), no outer markdown code fence wrapping the whole reply.",
    ...(params.preparingOriginal ? [
      'Keep structural field names exact. landmarksAndLife and distinctSilhouettes are arrays of strings. genreAnchor is an object such as {"nativeFun":"the main player action","outcome":"the observable result"}.',
      firstPlayable && "Keep suggested tuning values only in the proposal within expandedPrompt. Exclude them from requirements and the binding directorSpec.",
      imageAllowed
        ? 'If a generated raster asset would help, use kind "image" with a stable .png path under assets/ and a fallback, e.g. {"id":"scene-backdrop","role":"painted backdrop","kind":"image","targetPath":"assets/director/scene-backdrop.png","fallback":"build the skyline with procedural geometry"}.'
        : 'Omit generated image entries from assetPlan.',
    ] : []),
  ].filter(Boolean).join("\n");

  const contextLines: string[] = [];
  if (params.projectName) contextLines.push(`Project Name: ${params.projectName}`);
  if (!params.preparingOriginal) contextLines.push(`Engine: ${engineId}`);
  if (params.lookPreset) contextLines.push(`Bound Look Preset: ${params.lookPreset}`);
  if (params.worldTheme) contextLines.push(`Detected World Theme: ${params.worldTheme}`);
  if (params.artDirection) {
    const ad = enrichImagePrompt("", params.artDirection).prompt;
    if (ad) contextLines.push(`Project Art Style Bible: ${ad}`);
  }
  if (params.existingSummary?.trim()) {
    contextLines.push(`Current Project Context:\n${params.existingSummary.trim()}`);
  }

  const userPrompt = [
    contextLines.length > 0 ? `[Studio Context]\n${contextLines.join("\n")}` : "",
    `[Creator's Original Idea]\n${raw}`,
    smallEdit ? "Clarify the change, what to keep, and how to verify it in the existing game."
    : firstPlayable
      ? "Expand this into a concrete PressMake Game Director Prompt for the first playable build, keeping the creator's explicit requirements."
      : "Expand this into a complete, concrete, ready-to-build PressMake Game Director Prompt.",
  ]
    .filter(Boolean)
    .join("\n\n");

  return { systemPrompt, userPrompt };
}

/** One revisable author decision, never a creator instruction or a locked rule. */
const directionNote = z.string().trim().min(1).max(240);
const implementation = z.object({
  simulation: directionNote, presentation: directionNote, reset: directionNote,
}).strict();
export const PlayDirectionSchema = z.object({
  aim: directionNote, chosen: directionNote, over: directionNote, keep: directionNote,
  keyFrame: directionNote.optional(),
  implementation: implementation.optional(),
  compare: z.enum(["repeat-first", "omit-last", "quick"]).optional(),
}).strict();
export type PlayDirection = z.infer<typeof PlayDirectionSchema>;

// A sparse author edit. Null withdraws a comparison without opening or changing a creator rule.
const hasChange = (value: object) => Object.keys(value).length > 0;
export const DirectionPatchSchema = z.object({
  coreLoop: directionNote.optional(),
  playDirection: PlayDirectionSchema.partial().extend({
    implementation: implementation.partial().refine(hasChange).optional(),
    compare: PlayDirectionSchema.shape.compare.nullable(),
  }).refine(hasChange).optional(),
}).strict().refine(hasChange);

export const DesignConstraintsSchema = z
  .object({
    schemaVersion: z.literal(1),
    gameTitle: z.string().min(1),
    engineId: z.string().min(1),
    creatorRequest: z.string().refine(value => value.trim().length > 0).optional(),
    firstPlayablePrompt: z.string().trim().min(1).optional(),
    coreFantasy: z.string().min(1),
    coreLoop: z.string().min(1),
    keyChoices: z.array(z.string().min(1)).min(1),
    lockedRules: z.array(LockedRuleSchema),
    visualDirection: z.object({
      // Blank projects leave color direction open. Authored palettes still need at least two entries.
      palette: z.array(z.string().min(1)).refine(colors => colors.length !== 1, "Leave unset as [] or specify at least two colors"),
      camera: z.string().min(1),
      readabilityHierarchy: z.array(z.string().min(1)).min(1),
      uiSafeZones: z.string().min(1),
      referenceAssetHashes: z.array(z.string().refine(isValidSha256Hex)).default([]),
    }),
    audioDirection: z.object({
      mood: z.string().min(1),
      eventCues: z.array(z.string().min(1)).default([]),
    }),
    accessibility: z
      .object({
        reducedMotionDefault: z.boolean().default(false),
        reducedFlashDefault: z.boolean().default(false),
      })
      .default({ reducedMotionDefault: false, reducedFlashDefault: false }),
    /** Optional project-level creator instructions persistently injected into AI turns. */
    customInstructions: z.string().max(4000).optional(),
    /** Optional structured Art Style Bible persistently injected into Coding Agent & Image Generation. */
    artDirection: ArtDirectionSchema.optional(),
    /** Optional gameplay archetype ID routed by PressMake's one-sentence router. */
    archetypeId: z.string().min(1).max(64).optional(),
    /** Optional signature player moment locked during Director Specification stage. */
    signatureMoment: z.string().optional(),
    /** Optional full Game Director Specification locked from Plan Mode or first-turn bootstrap. */
    directorSpec: DirectorSpecSchema.optional(),
    experienceProbe: ExperienceProbeSchema.optional(),
    gameplayRule: GameplayRuleSchema.optional(),
    playDirection: PlayDirectionSchema.optional(),
    /** Provenance only. A draft can propose this record but cannot authorize it. */
    gameplayRuleRevision: z.object({
      baseSourceRev: z.string().refine(isValidSha256Hex),
      baseRevision: z.number().int().positive().safe(),
      quote: ruleQuote,
    }).strict().optional(),
    actionProbes: ActionProbesSchema.optional(),
    /** Optional terminal reachability contract (`finite` requires real outcome + single dialog + clean restart; `endless` skips terminal probe). */
    terminalPlaytest: TerminalPlaytestSchema.optional(),
    /** Optional top-level genre anchor (mirrors directorSpec.genreAnchor for non-plan bootstraps). */
    genreAnchor: GenreAnchorSchema.optional(),
    /** Optional top-level progression arc. */
    progressionArc: ProgressionArcSchema.optional(),
    /** Optional top-level closed-loop asset plan. */
    assetPlan: z.array(AssetPlanItemSchema).max(MAX_ASSET_PLAN_ITEMS).optional(),
    /** Verified experience probes locked for regression replay. Later turns may append but never silently drop them. */
    regressionProbes: z.array(ExperienceProbeSchema).max(MAX_REGRESSION_PROBES).optional(),
    /** Optional user-declared hard constraints & exclusions persisted verbatim across stages. */
    userHardConstraints: z.array(z.string().trim().min(1)).optional(),
    /** Opt-in flag: true only when the author explicitly requests custom UI skin generation. */
    uiSkinRequired: z.boolean().optional(),
    /** Opt-in flag: true only when the author declares explicit direct-edit slots/bindings. */
    directEditRequired: z.boolean().optional(),
    /** Distinguishes user-approved director specs from unapproved default suggestions. */
    directorSpecApproved: z.boolean().optional(),
    /** A source file records progress. Verification belongs to digest-bound playtest evidence. */
    productionStage: z.enum(["director", "art-bible", "assets", "runtime", "vertical-slice", "critic-verified"])
      .transform(stage => stage === "critic-verified" ? "vertical-slice" : stage).optional(),
  })
  .superRefine((doc, ctx) => {
    const seenIds = new Set<string>();
    for (const rule of doc.lockedRules) {
      if (seenIds.has(rule.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate lockedRule id: ${rule.id}`,
        });
      }
      seenIds.add(rule.id);
    }
  });
export type DesignConstraints = z.infer<typeof DesignConstraintsSchema>;

/**
 * Structured gameplay events bridging fixed-timestep simulation and presentation/juice layers.
 */
export const CoreGameplayEventSchema = z.enum([
  "game_start",
  "boost",
  "near_miss",
  "objective_hit",
  "checkpoint_clear",
  "upgrade_offered",
  "upgrade_selected",
  "hazard_hit",
  "run_clear",
  "run_fail",
  "game_restart",
]);
export type CoreGameplayEvent = z.infer<typeof CoreGameplayEventSchema>;

export const GameplayEventPayloadSchema = z.object({
  event: z.union([CoreGameplayEventSchema, z.string().min(1)]),
  tick: z.number().int().nonnegative().refine(Number.isSafeInteger),
  sceneId: z.string().min(1),
  objectId: z.string().min(1).optional(),
  intensity: z.number().finite().min(0).max(2).optional(),
  data: z.record(z.unknown()).optional(),
});
export type GameplayEventPayload = z.infer<typeof GameplayEventPayloadSchema>;

/**
 * Typed runtime tuning specification backed by `src/config.json`.
 * Enforces unique keys, valid min<=default<=max, exact spec<->values alignment, and finite values.
 */
const TUNING_CATEGORY_ALIASES = new Map([
  ["movement", "feel"],
  ["combat", "difficulty"],
  ["weapon", "feel"],
  ["camera", "presentation"],
  ["audio", "presentation"],
]);
const TuningCategorySchema = z.preprocess(
  (value) => typeof value === "string" ? (TUNING_CATEGORY_ALIASES.get(value) ?? value) : value,
  z.enum(["feel", "difficulty", "presentation", "accessibility"]),
);

export const NumberTuningParamSpecBaseSchema = z.object({
  // Display hints only. Numeric values, step, saved patches and the live API stay unchanged.
  choices: z.array(z.object({
    value: z.number().finite(),
    label: z.string().min(1),
    labelEn: z.string().optional(),
    color: z.string().optional(),
  })).optional().catch(undefined),
  // Optional direction of a live control. The stage must independently expose
  // its owner and actual value before the editor may offer a relative change.
  liveFeel: z.object({
    axis: z.enum(["response", "vitality", "impact", "pace"]),
    higher: z.enum(["more", "less"]),
  }).strict().optional(),
  key: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1).optional(),
  type: z.literal("number"),
  unit: z.string().optional(),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().finite().positive(),
  defaultValue: z.number().finite(),
  category: TuningCategorySchema,
});

/**
 * Floating-point tolerance for tuning grid validation (`min + k * step` or `max`).
 * `step` defines the legal quantized value grid (not just a UI hint), enforced on both
 * `defaultValue` and runtime `values[key]`.
 */
export const TUNING_STEP_EPSILON = 1e-6;

export function isOnTuningStepGrid(val: number, min: number, max: number, step: number): boolean {
  if (val < min - TUNING_STEP_EPSILON || val > max + TUNING_STEP_EPSILON) return false;
  if (Math.abs(val - max) <= TUNING_STEP_EPSILON) return true;
  const steps = (val - min) / step;
  return Math.abs(steps - Math.round(steps)) <= TUNING_STEP_EPSILON;
}

function validateNumberTuningSpec(
  spec: z.infer<typeof NumberTuningParamSpecBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  if (spec.min > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": min (${spec.min}) > max (${spec.max})`,
    });
    return;
  }
  if (spec.defaultValue < spec.min || spec.defaultValue > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) outside [${spec.min}, ${spec.max}]`,
    });
  } else if (!isOnTuningStepGrid(spec.defaultValue, spec.min, spec.max, spec.step)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
    });
  }
}

export const NumberTuningParamSpecSchema = NumberTuningParamSpecBaseSchema.superRefine(
  validateNumberTuningSpec,
);

export const BooleanTuningParamSpecSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  labelEn: z.string().min(1).optional(),
  type: z.literal("boolean"),
  defaultValue: z.boolean(),
  category: TuningCategorySchema,
});

export const TuningParamSpecSchema = z
  .discriminatedUnion("type", [
    NumberTuningParamSpecBaseSchema,
    BooleanTuningParamSpecSchema,
  ])
  .superRefine((spec, ctx) => {
    if (spec.type === "number") {
      validateNumberTuningSpec(spec, ctx);
    }
  });
export type TuningParamSpec = z.infer<typeof TuningParamSpecSchema>;

export const GameConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    specs: z.array(TuningParamSpecSchema),
    values: z.record(z.union([z.number().finite(), z.boolean()])),
    touchControls: z.enum(["auto", "dpad", "none"]).optional(),
    playtestMode: z.enum(["action", "sandbox-pointer", "generic-interactive"]).optional(),
  })
  .superRefine((cfg, ctx) => {
    const specMap = new Map<string, TuningParamSpec>();
    for (const spec of cfg.specs) {
      if (specMap.has(spec.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate tuning spec key: ${spec.key}`,
        });
      }
      specMap.set(spec.key, spec);
    }

    const valueKeys = new Set(Object.keys(cfg.values));
    for (const [key, spec] of specMap) {
      if (!valueKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing tuning value for declared spec "${key}"`,
        });
        continue;
      }
      const val = cfg.values[key];
      if (spec.type === "number") {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" must be a finite number`,
          });
        } else if (val < spec.min || val > spec.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) outside [${spec.min}, ${spec.max}]`,
          });
        } else if (!isOnTuningStepGrid(val, spec.min, spec.max, spec.step)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
          });
        }
      } else if (typeof val !== "boolean") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Tuning value "${key}" must be a boolean`,
        });
      }
    }

    for (const key of valueKeys) {
      if (!specMap.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Undeclared tuning value key "${key}" not present in specs[]`,
        });
      }
    }
  });
export type GameConfig = z.infer<typeof GameConfigSchema>;

/**
 * Stable scene & gameplay object identity for "click object -> edit -> same-scene A/B playtest".
 */
export const NormalizedRectSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    w: z.number().finite().positive().max(1),
    h: z.number().finite().positive().max(1),
  })
  .strict()
  .superRefine((rect, ctx) => {
    if (rect.x + rect.w > 1.0001 || rect.y + rect.h > 1.0001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "NormalizedRect extends outside [0, 1] bounds",
      });
    }
  });
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const StableObjectRefSchema = z
  .object({
    sceneId: z.string().min(1),
    objectId: z.string().min(1),
    kind: z.string().min(1),
    label: z.string().min(1),
    screenBounds: NormalizedRectSchema.optional(),
  })
  .strict();
export type StableObjectRef = z.infer<typeof StableObjectRefSchema>;

/**
 * Structured asset slot manifest enforcing Generation != Adoption and hitbox/anchor locks.
 */
export const AssetKindSchema = z.enum([
  "sprite",
  "spritesheet",
  "background",
  "poster",
  "audio",
  "model3d",
  "font",
]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const HitboxSpecSchema = z.object({
  unit: z.enum(["px", "world"]).default("px"),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  offsetX: z.number().finite().default(0),
  offsetY: z.number().finite().default(0),
});
export type HitboxSpec = z.infer<typeof HitboxSpecSchema>;

export const AnchorSpecSchema = z.object({
  origin: z.enum(["top-left", "center", "bottom-center"]).default("top-left"),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});
export type AnchorSpec = z.infer<typeof AnchorSpecSchema>;

export const AssetProvenanceSchema = z.object({
  source: z.enum(["procedural", "generated", "library-cc0", "user-upload"]),
  license: z.string().min(1),
  provider: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().optional(),
  sourceUrl: z
    .string()
    .url()
    .max(500)
    .refine((u) => /^https?:\/\//i.test(u), "sourceUrl must use http(s) protocol")
    .optional(),
  referenceHash: z.string().refine(isValidSha256Hex).optional(),
});
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

export const AssetSlotEntrySchema = z
  .object({
    slotId: z.string().min(1),
    runtimeUsage: z.enum(["manifest-texture", "radiance-environment"]).optional(),
    audioEvent: z.object({
      cue: z.string().regex(/^[a-zA-Z][\w.-]*$/),
      bus: z.enum(["sfx", "ui"]),
      encoding: z.literal("pcm16-wav"),
      defaultSource: z.enum(["pool", "synth"]),
      defaultHash: z.string().refine(isValidSha256Hex),
    }).optional(),
    kind: AssetKindSchema,
    label: z.string().min(1),
    adoptedHash: z.string().refine(isValidSha256Hex),
    adoptedPath: z.string().min(1).superRefine((val, ctx) => {
      try {
        assertSafeRelativePosixPath(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : "Invalid relative POSIX path",
        });
      }
    }),
    expectedWidth: z.number().int().positive().optional(),
    expectedHeight: z.number().int().positive().optional(),
    maxAspectDelta: z.number().finite().min(0).max(1).default(0.15),
    hitbox: HitboxSpecSchema.optional(),
    anchor: AnchorSpecSchema.optional(),
    provenance: AssetProvenanceSchema,
  })
  .superRefine((slot, ctx) => {
    if (slot.audioEvent && (slot.kind !== "audio" || slot.runtimeUsage || !/^assets\/.+\.wav$/i.test(slot.adoptedPath))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Audio events require a WAV audio slot under assets/" });
    }
    const hasW = slot.expectedWidth !== undefined;
    const hasH = slot.expectedHeight !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Slot "${slot.slotId}": expectedWidth and expectedHeight must be provided as a pair`,
      });
    }
  });
export type AssetSlotEntry = z.infer<typeof AssetSlotEntrySchema>;

export const AssetsManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    slots: z.array(AssetSlotEntrySchema),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    const cues = new Set<string>();
    for (const slot of manifest.slots) {
      if (slot.audioEvent) {
        if (cues.has(slot.audioEvent.cue)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate audio event: " + slot.audioEvent.cue });
        cues.add(slot.audioEvent.cue);
      }
      if (seen.has(slot.slotId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate slotId in AssetsManifest: ${slot.slotId}`,
        });
      }
      seen.add(slot.slotId);
    }
  });
export type AssetsManifest = z.infer<typeof AssetsManifestSchema>;

export const AssetCandidateStatusSchema = z.enum([
  "pending",
  "ready",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateStatus = z.infer<typeof AssetCandidateStatusSchema>;

export const AssetCandidateRemoteStatusSchema = z.enum([
  "not_submitted",
  "pending",
  "completed",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateRemoteStatus = z.infer<typeof AssetCandidateRemoteStatusSchema>;

export const AssetCandidateLocalStateSchema = z.enum([
  "none",
  "fetching",
  "persisted",
  "write_failed",
]);
export type AssetCandidateLocalState = z.infer<typeof AssetCandidateLocalStateSchema>;

export const AssetCandidateSchema = z
  .object({
    candidateId: z.string().min(1),
    projectId: z.string().min(1),
    slotId: z.string().min(1),
    providerAccountId: z.string().min(1).default("default"),
    idempotencyKey: z.string().min(1),
    requestFingerprint: z.string().refine(isValidSha256Hex, "Must be SHA-256 request fingerprint"),
    status: AssetCandidateStatusSchema,
    remoteStatus: AssetCandidateRemoteStatusSchema.default("not_submitted"),
    localState: AssetCandidateLocalStateSchema.default("none"),
    version: z.number().int().positive().refine(Number.isSafeInteger).default(1),
    contentHash: z.string().refine(isValidSha256Hex).optional(),
    localPath: z.string().min(1).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    providerJobId: z.string().min(1).optional(),
    errorMessage: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((cand, ctx) => {
    if (cand.status === "ready") {
      if (!cand.contentHash || !cand.localPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "AssetCandidate with status='ready' requires both contentHash and localPath",
        });
      }
      if (cand.remoteStatus !== "completed" || cand.localState !== "persisted") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "AssetCandidate with status='ready' requires remoteStatus='completed' and localState='persisted'",
        });
      }
    }
    if (cand.localState === "persisted" && (!cand.contentHash || !cand.localPath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate with localState='persisted' requires contentHash and localPath",
      });
    }
    const hasW = cand.width !== undefined;
    const hasH = cand.height !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate width and height must be provided as a pair",
      });
    }
  });
export type AssetCandidate = z.infer<typeof AssetCandidateSchema>;
