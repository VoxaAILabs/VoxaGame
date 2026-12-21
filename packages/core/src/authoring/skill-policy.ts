/** Total prompt budget for invoked skill bodies plus attached on-demand references. */
export const MAX_INVOKED_SKILLS_PROMPT_CHARS = 34_000;
export const MAX_ATTACHED_REFERENCES_PER_SKILL = 2;

// Automatic guidance is self-contained on every turn, including a cold resume.
// Keep the complete current files in the staged directory. Never infer that a
// provider retained developer instructions, paths or permissions from a fork.
const bundledEssentials = new Map([
  ["studio/game-studio", "Read the brief, design-constraints.json and existing play first. Respect sources and permissions. Show consequences, recovery and restart. Report unverified work."],
  ["engine/three-3d-creator", "Use one Three core. For native WebGPU, registerSceneProbe with the real renderer, scene and camera, await renderSceneFrame around each draw and unregister on teardown. Verify the active backend. See three-3d-creator/references/three-runtime-api.md for APIs and offline loaders. For close-view forms, articulated joints, grips and local surfaces see three-3d-creator/references/live-growth-workflow.md for createProfileGeometry, createProceduralSculptBuilder (addChain), createHingeChain, measureMeshClearance, syncSkinnedMeshWorld, createTwoBoneContact, createSocketFollower, createSurfaceStudy, retargetMotionClip and createAssetStudy."],
  ["engine/phaser-2d", "Separate seeded simulation from rendering. Keep window.__PRESSMAKE__ observable, align sprites with collisions and reset transient state. Optional createAudioDirector and createJuice2D handle cues. For sprite contact, createMotionTimeline and pinAnchor2D see phaser-2d/references/live-growth-workflow.md."],
  ["engine/godot-4-creator", "Keep .uid files, Web gl_compatibility, thread_support=false and the snapshot bridge. Never edit .godot/ or use JavaScriptBridge.eval. Run headless checks and Web export through host tools only. Check native frames and touch controls."],
  ["studio/game-ui-frontend", "Match the creator’s style, including monochrome. Check contrast, safe areas and reachable 44×44 CSS px targets at 390×844 and 1280×720. Release on cancellation, blur and restart. Respect reduced motion and flash."],
  ["studio/game-playtest-qa", "Where available use play_session to open, act, capture and close. Check failedStep, firstError and real frames. Recheck the same seed and inputs after edits. Screenshots alone cannot prove playability."],
  ["studio/sprite-2d-pipeline", "Check alpha, pivots and hitboxes at play scale. Preserve assetSlotId, licensed originals and reversible swaps."],
  ["studio/3d-asset-pipeline", "For strict-original use only original offline work. Check permissions, license and provenance before sourcing. Keep masters in art-source/. Check blender_capabilities first. Only run_blender_asset_job through the host, sandboxed-script only after os-sandbox-verified. Never launch Python or Blender directly. Inspect GLBs, scale, joints and pivots with inspect_glb and process_3d_actor (legacy pressmake_process_3d_actor)."],
  ["studio/visual-juice-vfx", "Drive cues once per event. Keep feedback legible with reduced motion and flash. Dispose resources on reset."],
  ["studio/game-juice-tuning", "Compare timing at matched inputs and frames. Preserve cancellation, reduced motion and mute. Unlock audio on input."],
]);

export function automaticBriefs(
  invoked: readonly { scope: string; slug: string; body: string }[],
  explicit: readonly string[],
  turn: "create" | "edit" | "repair",
  indexed: ReadonlySet<string>,
): Map<string, string> {
  const briefs = new Map<string, string>();
  for (const skill of invoked) {
    if (skill.scope === "project" || explicit.includes(skill.slug)) continue;
    if (indexed.has(skill.slug)) continue;
    const key = skill.scope + "/" + skill.slug;
    const brief = turn !== "create" && key === "studio/game-studio"
      ? "Check the current game, design-constraints.json, permissions and restart."
      : turn !== "create" && key === "engine/three-3d-creator"
        ? "One Three core; bind via registerSceneProbe and await renderSceneFrame for WebGPU. For close views, joints or grips see three-3d-creator/references/live-growth-workflow.md (createProfileGeometry, addChain, createHingeChain, measureMeshClearance, syncSkinnedMeshWorld, createSocketFollower, createSurfaceStudy)."
        : bundledEssentials.get(key);
    if (brief && brief.length < skill.body.length) briefs.set(skill.slug, brief);
  }
  return briefs;
}

export function allocateFairQuotas(lengths: readonly number[], budget: number): number[] {
  const n = lengths.length;
  const quotas = new Array<number>(n).fill(0);
  if (n === 0 || budget <= 0) return quotas;
  const order = lengths.map((len, idx) => ({ len, idx })).sort((a, b) => a.len - b.len || a.idx - b.idx);
  let remainingBudget = budget;
  let remainingCount = n;
  for (let i = 0; i < n; i++) {
    const item = order[i]!;
    const share = Math.floor(remainingBudget / remainingCount);
    if (item.len <= share) {
      quotas[item.idx] = item.len;
      remainingBudget -= item.len;
      remainingCount -= 1;
    } else {
      const rem = remainingBudget % remainingCount;
      for (let j = i; j < n; j++) {
        const rest = order[j]!;
        quotas[rest.idx] = share + (j - i < rem ? 1 : 0);
      }
      break;
    }
  }
  return quotas;
}

const GENERIC_MATCH_TOKENS = new Set(["custom-3d-runtime", "custom-2d-runtime", "blank"]);

export function referenceMatchText(input: {
  prompt: string;
  skeletonId: string;
  routeId: string;
  archetypeId?: string | undefined;
  lookPreset?: string | undefined;
  worldTheme?: string | undefined;
  artDirectionHint?: string | undefined;
}) {
  const nonGenericToken = (value?: string): string | undefined => {
    const trimmed = value?.trim();
    if (!trimmed || GENERIC_MATCH_TOKENS.has(trimmed.toLowerCase())) return undefined;
    return trimmed;
  };
  return [
    input.prompt,
    nonGenericToken(input.archetypeId),
    nonGenericToken(input.skeletonId),
    input.lookPreset,
    input.worldTheme,
    nonGenericToken(input.routeId),
    input.artDirectionHint,
  ].filter(Boolean).join(" ");
}

const NEGATED_CJK_PREFIX_RE = /(?:\u65e0|\u6ca1\u6709|\u6ca1|\u65e0\u9700|\u4e0d\u9700\u8981?|\u4e0d\u8981\u7528|\u4e0d\u8981|\u4e0d\u7528|\u4e0d\u542b|\u975e|\u52ff\u7528)\s*$/;
const NEGATED_ASCII_PREFIX_RE = /(?:^|[\s,.;:()[\]/-])(?:no|without|non|not|never)(?:\s+(?:any|a|an))?(?:\s+|-)$/i;

function isNegatedTriggerMatch(matchText: string, index: number): boolean {
  const before = matchText.slice(Math.max(0, index - 24), index);
  return NEGATED_ASCII_PREFIX_RE.test(before) || NEGATED_CJK_PREFIX_RE.test(before);
}

function matchesReferenceTrigger(matchText: string, trigger: string): boolean {
  const normalized = trigger.trim().toLowerCase();
  if (!normalized) return false;
  if (/^[a-z0-9]+(?:[ -][a-z0-9]+)*$/.test(normalized)) {
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gi");
    for (const match of matchText.matchAll(re)) {
      if (match.index !== undefined && !isNegatedTriggerMatch(matchText, match.index)) return true;
    }
    return false;
  }
  let pos = matchText.indexOf(normalized);
  while (pos !== -1) {
    if (!isNegatedTriggerMatch(matchText, pos)) return true;
    pos = matchText.indexOf(normalized, pos + normalized.length);
  }
  return false;
}

export function selectMatchingReferences<R extends { slug: string; triggers: readonly string[] }>(
  skills: readonly { slug: string; references?: readonly R[] }[],
  options?: { matchText?: string; maxReferencesPerSkill?: number },
): Array<{ skillIndex: number; skillSlug: string; ref: R }> {
  const matchText = options?.matchText?.toLowerCase();
  const maxPerSkill = options?.maxReferencesPerSkill ?? MAX_ATTACHED_REFERENCES_PER_SKILL;
  if (!matchText?.trim() || maxPerSkill <= 0) return [];
  const picked: Array<{ skillIndex: number; skillSlug: string; ref: R }> = [];
  for (let skillIndex = 0; skillIndex < skills.length; skillIndex++) {
    const skill = skills[skillIndex]!;
    if (!skill.references?.length) continue;
    const scored = skill.references
      .map((ref) => ({
        ref,
        score: ref.triggers.reduce((sum, trigger) => sum + (matchesReferenceTrigger(matchText, trigger) ? 1 : 0), 0),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.ref.slug.localeCompare(b.ref.slug))
      .slice(0, maxPerSkill);
    for (const entry of scored) {
      picked.push({ skillIndex, skillSlug: skill.slug, ref: entry.ref });
    }
  }
  return picked;
}
