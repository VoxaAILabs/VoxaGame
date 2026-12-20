import {
  ACTION_BATCH_SIZE, ActionProbeSchema, canonicalJson, type ActionEvidence, type ActionProbe, type ExperienceProbe,
  type ExperienceReview, type ExperienceReviewRequest, type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { TerminalProbeSession } from "./terminal-probe.js";
import { resolveExperienceProbeSequence } from "./experience-replay.js";

export type Path = ExperienceProbe["desktop"];
export type ActionPlan = { probe: ActionProbe; basis: ActionEvidence["basis"]; path: Path; hintMetric?: string };

// Include the executable plan, not author wording or display labels in the
// comparison key. Keep the full intent and source in the receipt digest below.
export function actionPlanDigest(probe: ActionProbe, viewport: ActionEvidence["viewportId"]) {
  const { desktop, mobile, "mobile-landscape": landscape, id, action, expected, ...conditions } = probe;
  // Match the serialized design, where optional fields are absent (including
  // inside individual steps) even when a typed caller supplied undefined.
  return sha256Hex(canonicalJson(JSON.parse(JSON.stringify({ viewport, path: probe[viewport], ...conditions }))));
}

/** Only the host-relative directory is movable on cache adoption. */
export function actionReviewDigest(r: Pick<ExperienceReview, "artifactDigestHex" | "sourceRev" |
  "intentDigestHex" | "seed" | "sceneId" | "actions" | "mappedPhrases">) {
  const { artifactDigestHex, sourceRev, intentDigestHex, seed, sceneId } = r;
  return sha256Hex(canonicalJson({
    artifactDigestHex, sourceRev: sourceRev ?? null, intentDigestHex, seed, sceneId,
    ...(r.mappedPhrases ? { mappedPhrases: r.mappedPhrases } : {}),
    actions: r.actions?.map(({ frames, ...a }) => ({ ...a, frames: frames.map(({ path, crop, ...f }) => {
      if (!crop) return f;
      const { path: cropPath, ...region } = crop;
      return { ...f, crop: region };
    }) })),
  }));
}

export type Legend = { label: string; code: string; id: string; target: string };
/** Only the intersection of a visible binding, a unique labelled control and
 * the user's words may suggest a legacy action. Never enumerate keys by trial. */
export async function readLegends(session: Pick<TerminalProbeSession, "evaluate">) {
  return session.evaluate<Legend[]>(String.raw`(() => {
    const codes = new Map([["左键","MouseLeft"],["右键","MouseRight"],["中键","MouseMiddle"],
      ["LMB","MouseLeft"],["RMB","MouseRight"],["MMB","MouseMiddle"],
      ["LEFT MOUSE","MouseLeft"],["RIGHT MOUSE","MouseRight"],["MIDDLE MOUSE","MouseMiddle"]]);
    const controls = Array.from(document.querySelectorAll("button[aria-label], [data-pm-action][aria-label]"));
    return Array.from(document.querySelectorAll("kbd")).slice(0,64).flatMap(el => {
      const key = el.innerText.trim().toUpperCase();
      const code = codes.get(key) || (/^[A-Z]$/.test(key) ? "Key"+key : /^[0-9]$/.test(key) ? "Digit"+key : "");
      const r = el.getBoundingClientRect();
      if (!code || !el.checkVisibility({opacityProperty:true, visibilityProperty:true}) ||
          !r.width || !r.height || r.right<=0 || r.left>=innerWidth || r.bottom<=0 || r.top>=innerHeight) return [];
      const label = el.nextSibling?.nodeType === 3 && el.nextSibling.textContent.trim();
      const matches = controls.filter(b => label && b.getAttribute("aria-label").trim() === label);
      const control = matches.length === 1 && matches[0];
      return [{code, label: label || "", target:control?.dataset?.pmAction || "", id:control?.id || ""}];
    });
  })()`);
}

export function legacyBindings(legends: Legend[], probe: ExperienceProbe, intent: string) {
  const tap = probe.mobile[0];
  if (probe.mobile.length !== 1 || tap?.type !== "tap" || !("target" in tap.at)) return [];
  const primary = tap.at.target;
  if (legends.filter(l => l.target === primary).length !== 1) return [];
  return legends.filter(l => l.target !== primary && /^[\w-]{1,64}$/.test(l.id) &&
    l.label && l.label.length <= 80 && intent.includes(l.label) &&
    legends.filter(b => b.label === l.label || b.code === l.code || b.id === l.id).length === 1).slice(0, 2);
}

/** Preserve an independently visible binding even when another author plan
 * consumes the whole budget. Never dispatch additional controls here. */
export function uncoveredBindings(request: ExperienceReviewRequest, primary: ExperienceProbe, legends: Legend[]) {
  if (!request.discoverActions || !request.intent || !request.actionProbes?.length) return [];
  const planned = [...request.actionProbes, ...request.actionBatches?.flat() ?? []];
  return legacyBindings(legends, primary, request.intent).map(b => b.label)
    .filter(label => !planned.some(p => p.action.includes(label) && request.intent!.includes(p.action)));
}

export function actionPlans(request: ExperienceReviewRequest, vp: ViewportPreset,
  primary: ExperienceProbe | undefined, regressions: readonly ExperienceProbe[], legends: Legend[]) {
  const plans: ActionPlan[] = [];
  const add = (candidate: unknown, basis: ActionPlan["basis"], hintMetric?: string) => {
    const probe = ActionProbeSchema.safeParse(candidate).data;
    const path = probe?.[vp.id];
    if (probe && path && plans.length < ACTION_BATCH_SIZE) plans.push({ probe, basis, path, ...(hintMetric ? { hintMetric } : {}) });
  };
  for (const probe of request.actionProbes ?? []) add(probe, "declared");
  if (!request.discoverActions || request.actionProbes?.length || !request.intent) return plans;
  for (const r of regressions) {
    const path = resolveExperienceProbeSequence(r, vp);
    if (primary && canonicalJson(path) === canonicalJson(resolveExperienceProbeSequence(primary, vp))) continue;
    add({ id: "regression-" + sha256Hex(r.action).slice(0, 16), action: r.action, expected: r.expected,
      [vp.id]: path, ...(r.metric ? { outcome: { operator: "eq", metric: r.metric.name, value: r.metric.equals } } : {}),
    }, "regression");
  }
  if (!primary) return plans;
  for (const binding of legacyBindings(legends, primary, request.intent)) {
    const { code, label } = binding;
    // Use a single already-verified control as preparation. A visible label is
    // not evidence that this precondition is necessary or sufficient.
    const setup = resolveExperienceProbeSequence(primary, vp);
    if (setup.length !== 1 || !primary.metric || setup[0]?.type === "wait") continue;
    const step = vp.hasTouch ? { type: "tap", at: { target: binding.id }, holdMs: 200 } :
      code.startsWith("Mouse") ? { type: "chord", codes: [code], at: { x: 0.5, y: 0.5 }, holdMs: 540 } :
      { type: "key", code, holdMs: 200 };
    const id = "mapped-" + sha256Hex(label).slice(0, 16);
    add({ id, action: label, expected: "Inspect the labelled control. Its intended consequence is undeclared.",
      [vp.id]: [...setup, step], observeMs: 2200,
      precondition: { operator: "eq", metric: primary.metric.name, value: primary.metric.equals } }, "mapped", binding.id);
  }
  return plans;
}
