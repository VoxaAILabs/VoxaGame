import {
  ENGINE_CORE_SKILL, parseSkillMentions, resolveArchetypeSkills, scopeMediaGuidance,
  type CreatorMediaPolicy, type StudioEngineId,
} from "@pressmake/protocol";
import reviewed from "#reviewed-skills" with { type: "json" };
import { measureUtf8Bytes } from "./prompt.js";
import {
  MAX_INVOKED_SKILLS_PROMPT_CHARS, allocateFairQuotas, automaticBriefs, referenceMatchText, selectMatchingReferences,
} from "./skill-policy.js";

const byId = new Map(reviewed.map(skill => [skill.slug, skill]));

/** Immutable source versions, without staged paths or host access. */
export const AUTHORING_SKILL_INDEX = Object.freeze(reviewed.map(skill => Object.freeze({
  id: skill.slug, sha256Hex: skill.sha256Hex,
  references: Object.freeze(skill.references.map(ref => Object.freeze({ id: ref.slug, sha256Hex: ref.sha256Hex }))),
})));

// Use the same portable craft guidance on both hosts. All tool instructions
// are emitted separately by the selected adapter, never by Markdown.
const hostOnly = /blender|sandboxed-script|parametric-library|os-sandbox|sandbox jobs|pressmake_\w+|play_session|playtest_candidate|generate_\w+|resume_media|process_3d_actor|inspect_glb|compile_environment_asset|voxa[\s-]?3d|meshy|tripo|godot|\b(?:shell|python|cli|bash|zsh|npm|pnpm|yarn|npx)\b|file:\/\/|\/(?:Users|home|tmp|private|var|opt)\/|[a-z]:[\\/]/i;
function portable(text: string, media: CreatorMediaPolicy) {
  return scopeMediaGuidance(text, [], media).split("\n")
    .filter(line => !hostOnly.test(line))
    .join("\n").trim();
}

export function selectAuthoringSkills(input: {
  prompt: string;
  engineId: StudioEngineId;
  skeletonId: string;
  hasDesignFile?: boolean;
  skillVersion: "current" | "v0.3.13-driving" | "v0.3.13" | "v0.3.12";
  archetypeId?: string;
  skills: readonly string[];
  turn: "create" | "edit" | "repair";
  artDirectionHint?: string | undefined;
  media: CreatorMediaPolicy;
}) {
  const explicit = [
    ...input.skills.map(id => id.trim().toLowerCase()),
    ...parseSkillMentions(input.prompt, [...byId.keys()], byId.size),
  ].filter(id => byId.has(id));
  const { route, skillSlugs } = resolveArchetypeSkills({
    prompt: input.prompt, engineId: input.engineId, skeletonId: input.skeletonId,
    ...(input.archetypeId ? { archetypeId: input.archetypeId } : {}),
    explicitSkills: explicit,
  });
  if (route.engineId !== input.engineId) throw new Error("Skeleton does not match the requested engine");
  const selected = skillSlugs.flatMap(id => {
    const entry = byId.get(id);
    if (!entry || (entry.scope === "engine" && id !== ENGINE_CORE_SKILL[input.engineId])) return [];
    const prior = input.skillVersion === "current" ? null
      : input.skillVersion === "v0.3.12" ? entry.v0312 : entry.v0313;
    const skill = prior ? { ...entry, ...prior } : entry;
    if (skill.disableModelInvocation && !explicit.includes(id)) return [];
    // Recover before matching so a new trigger cannot attach a reference to an old job.
    const references = skill.references.map(ref => input.skillVersion === "current" ? ref
      : input.skillVersion === "v0.3.13-driving" ? ref.v0313Driving ?? ref : ref.v0313 ?? ref);
    return [{ ...skill, references }];
  });
  const summaries = automaticBriefs(selected, explicit, input.turn, new Set());
  if (input.hasDesignFile === false && summaries.has("game-studio")) {
    summaries.set("game-studio", "Read the brief and available source first. Respect permissions. Check input, visible consequences and reset. Report unverified work.");
  }
  const references = selectMatchingReferences(selected, {
    matchText: referenceMatchText({
      prompt: input.turn === "create" ? input.prompt + " first-playable" : input.prompt,
      routeId: route.archetypeId, skeletonId: input.skeletonId, archetypeId: input.archetypeId,
      artDirectionHint: input.artDirectionHint,
    }),
  });
  const docs = selected.map(skill => {
    const summary = summaries.get(skill.slug);
    const body = summary && !hostOnly.test(summary) ? summary : skill.body;
    return { id: skill.slug, hash: skill.sha256Hex, body: portable(body, input.media) };
  });
  for (const { skillSlug, ref } of references) {
    docs.push({
      id: skillSlug + "/" + ref.slug, hash: ref.sha256Hex,
      body: portable(ref.description + "\n" + ref.body, input.media),
    });
  }
  return { route, skillIds: selected.map(s => s.slug), docs };
}

/** Share the remaining bytes fairly. Never cut a code sample or a rule in half. */
export function renderAuthoringSkills(docs: { id: string; body: string }[], remaining: number) {
  const headings = docs.map(doc => "\n\n## " + doc.id + "\n");
  const available = Math.min(MAX_INVOKED_SKILLS_PROMPT_CHARS, remaining) - measureUtf8Bytes(headings.join(""));
  if (available < 0) throw new RangeError("Authoring budget cannot fit the selected skill index");
  const quotas = allocateFairQuotas(docs.map(doc => measureUtf8Bytes(doc.body)), available);
  const indexed: string[] = [];
  const text = docs.map((doc, i) => {
    const quota = quotas[i]!;
    if (measureUtf8Bytes(doc.body) <= quota) return headings[i]! + doc.body;
    const blocks = doc.body.split(/(```[\s\S]*?```)/g)
      .flatMap((block, index) => index % 2 ? [block] : block.trim().split(/\n\n+/));
    let excerpt = "";
    for (const block of blocks) {
      const next = excerpt ? excerpt + "\n\n" + block : block;
      if (measureUtf8Bytes(next) > quota) break;
      excerpt = next;
    }
    indexed.push(doc.id);
    return headings[i]! + excerpt;
  }).join("");
  return { text, indexed };
}
