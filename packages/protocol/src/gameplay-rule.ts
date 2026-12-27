import { canonicalJson } from "./codec.js";
import { ExperienceProbeSchema, MAX_REGRESSION_PROBES, type DesignConstraints, type ExperienceProbe, type GameplayRule } from "./creative.js";
import { PlaytestEvidenceSchema, type PlaytestEvidence } from "./playtest.js";
import type { ExperienceReviewView } from "./experience-review.js";

type RuleDesign = Pick<DesignConstraints, "creatorRequest" | "gameplayRule" | "gameplayRuleRevision" | "experienceProbe" | "regressionProbes">;
type Sequence = ExperienceProbe["desktop"];

/** Preserve actual controls and timing, including a separate landscape path.
 * Never truncate waits or inputs to fit the replay budget. */
export function gameplayContrastProbe(rule?: GameplayRule, primary?: ExperienceProbe, allowSameOutcome = false): ExperienceProbe | undefined {
  if (rule?.kind !== "contrast" || !primary?.metric || !rule.metric ||
      (!allowSameOutcome && canonicalJson(primary.metric) === canonicalJson(rule.metric)) ||
      Boolean(rule.alternative) !== (rule.path === "alternative")) return;
  const paths: Record<string, Sequence> = {};
  for (const view of ["desktop", "mobile", "mobile-landscape"] as const) {
    if (view === "mobile-landscape" && !primary[view] && !rule.alternative?.[view]) continue;
    const seq = primary[view] ?? primary.mobile;
    const other = rule.path === "repeat" ? [...seq, ...seq] : rule.path === "omit-first"
      ? seq.slice(seq.findIndex(step => step.type !== "wait") + 1)
      : rule.alternative?.[view] ?? rule.alternative?.mobile;
    if (!other || canonicalJson(other) === canonicalJson(seq)) return;
    paths[view] = other;
  }
  return ExperienceProbeSchema.safeParse({
    ...paths, action: rule.quote, expected: rule.expected, metric: rule.metric,
    ...(rule.finalState ? { finalState: rule.finalState } : {}),
    ...(primary.settleMs !== undefined ? { settleMs: primary.settleMs } : {}),
  }).data;
}

/** Only a host that checks the revision against its own authorizations can
 * accept a later quote. The portable/cloud default never trusts draft metadata. */
export function boundGameplayContrast(design: RuleDesign, options?: { acceptRevision: true }) {
  const rule = design.gameplayRule;
  if (rule?.kind !== "contrast") return;
  const revised = !!options?.acceptRevision && design.gameplayRuleRevision?.quote === rule.quote;
  if (!revised && !design.creatorRequest?.includes(rule.quote)) return;
  const probe = gameplayContrastProbe(rule, design.experienceProbe, revised);
  if (!probe) return;
  const previous = design.regressionProbes ?? [];
  if (previous.length < MAX_REGRESSION_PROBES || previous.some(p => canonicalJson(p) === canonicalJson(probe))) return probe;
}

export type GameplayRuleSummary = {
  status: "passed" | "failed" | "pending" | "open";
  quote?: string | undefined;
  detail: string;
};

export interface RuleEvidenceBinding {
  design: RuleDesign;
  acceptRevision?: true;
  sourceRev: string;
  artifactDigestHex: string;
  viewports: readonly string[];
}

/** Optional observations may explain a pending result, never change it.
 * Require the corresponding controls and state transition on both runs. */
function observedPath(view: ExperienceReviewView, run: "primary" | "alternative", probe: ExperienceProbe) {
  const sequence = probe[view.viewportId] ?? probe.mobile;
  const before = view.frames.find(f => f.run === run && f.role === "before");
  const after = view.frames.find(f => f.run === run && f.role === (run === "primary" ? "after" : "alternative"));
  const metric = probe.metric;
  if (!metric || before?.tick == null || before.phase !== "playing" || before.atMs > before.uncertaintyMs ||
      after?.tick == null || !after.phase || after.tick <= before.tick || after.atMs <= before.atMs ||
      (after.changedFraction ?? 0) <= 0 || before.sha256Hex === after.sha256Hex ||
      !after.changes.some(c => c.name === metric.name && c.from !== null && c.from !== c.to && c.to === metric.equals) ||
      after.changes.some(c => c.name === probe.finalState?.name && c.to !== probe.finalState.equals)) return false;
  return sequence.every((step, index) => {
    if (step.type === "wait") return true;
    const controls = step.type === "key" ? [step.code] : step.type === "chord" ? step.codes :
      [view.viewportId === "desktop" ? "MouseLeft" : "touch"];
    return controls.every(control => view.inputs.some(i => i.run === run && i.step === index &&
      i.control === control && i.atMs >= 0 && i.atMs <= after.atMs + after.uncertaintyMs));
  });
}

/** Read-only summary. Only host code can pair a revision with its sealed design.
 * Do not turn an unrelated regression failure or a successful startup into a rule verdict. */
export function summarizeGameplayRule(ev: PlaytestEvidence, binding?: RuleEvidenceBinding): GameplayRuleSummary {
  if (!binding) {
    const report = ev.gameplayRuleCheck;
    if (report && report.artifactDigestHex === ev.artifactDigestHex && report.evidenceId === ev.evidenceId &&
        (!ev.experienceReview?.sourceRev || report.sourceRev === ev.experienceReview.sourceRev)) return report.summary;
    return { status: "pending", detail: "No bound gameplay rule evidence." };
  }
  const { design, viewports } = binding;
  const rule = design.gameplayRule;
  const pending = (detail: string): GameplayRuleSummary => ({ status: "pending", detail,
    ...(rule && rule.kind !== "open" ? { quote: rule.quote } : {}) });
  if (ev.artifactDigestHex !== binding.artifactDigestHex || !binding.sourceRev ||
      (ev.experienceReview?.sourceRev && ev.experienceReview.sourceRev !== binding.sourceRev))
    return pending("Evidence belongs to a different revision.");
  if (rule?.kind === "open") return { status: "open", detail: "No exclusive outcome requested." };
  if (!rule) return pending("No rule selected. Check whether the brief requires a different outcome.");
  const probe = boundGameplayContrast(design, binding.acceptRevision ? { acceptRevision: true } : undefined);
  if (!probe) return pending("Need an exact creator quote, distinct playable paths and measurable state transitions.");
  const index = ev.regressionProbes?.findIndex(p => canonicalJson(p) === canonicalJson(probe)) ?? -1;
  if (index < 0 || !ev.experienceProbe || canonicalJson(ev.experienceProbe) !== canonicalJson(design.experienceProbe) ||
      !viewports.length || ev.verificationLevel === "boot_smoke_only" || ev.verificationTrack !== "full_gate")
    return pending("The selected paths have not been replayed together.");
  for (const view of viewports) {
    const pass = (id: string) => ev.assertions.filter(a => a.viewportId === view && a.id === id && a.mandatory);
    const results = pass("regression_probes_replayed");
    if (!ev.environments.some(e => e.viewportId === view) || results.length !== 1 ||
        !["real_input_moves_player", "representative_action_replayed"].every(id => pass(id).length === 1 && pass(id)[0]!.passed))
      return pending("Missing verified primary or contrast input on " + view);
    const result = results[0]!;
    if (!result.screenshotPath || !ev.contactSheetPaths.includes(result.screenshotPath) ||
        pass("real_input_moves_player")[0]!.tick === undefined)
      return pending("Missing input timing or a bound replay frame on " + view);
    if (!result.passed) {
      const failure = result.message?.split(`[#${index + 1} "${probe.action}"] `)[1]?.split(" | ")[0];
      if (!failure || failure.includes("undefined") || !(failure.startsWith(probe.metric!.name + " transitioned ") ||
          (probe.finalState && failure.startsWith(probe.finalState.name + " final state "))))
        return pending("Replay was inconclusive on " + view);
      return { status: "failed", quote: probe.action, detail: view + " " + failure.slice(0, 320) };
    }
  }
  if (!ev.promotable || ev.verificationLevel !== "gameplay_verified" || ev.needsFullShipCheck) {
    const blockers = ev.qualityAssessment?.checks?.filter(c => c.required && !c.passed).map(c => c.id);
    const review = ev.experienceReview;
    if (blockers?.length && !ev.promotable && ev.verificationLevel === "failed" && ev.hookDetected &&
        review?.sourceRev === binding.sourceRev && PlaytestEvidenceSchema.safeParse(ev).success &&
        !ev.consoleErrors.length && !ev.pageErrors.length && ev.assertions.every(a => !a.mandatory || a.passed) &&
        viewports.every(id => {
          const view = review.views.find(v => v.viewportId === id);
          const primary = ev.assertions.find(a => a.viewportId === id && a.id === "representative_action_replayed" && a.mandatory);
          return view?.alternative === probe.action && primary?.screenshotPath && ev.contactSheetPaths.includes(primary.screenshotPath) &&
            observedPath(view, "primary", ev.experienceProbe!) && observedPath(view, "alternative", probe);
        })) {
      return pending("Both gameplay paths matched the expected states on all required devices. Overall verification is still blocked by " +
        [...new Set(blockers)].join(", ") + ".");
    }
    return pending("A complete gameplay check is still required.");
  }
  return { status: "passed", quote: probe.action, detail: probe.expected };
}

export const GAMEPLAY_RULE_GUIDANCE = [
  "Before the full playtest, select one decisive creator rule by meaning in design-constraints.json. Test the normal choice with experienceProbe.metric and real inputs on both devices.",
  'For a required different outcome set gameplayRule={kind:"contrast",quote:<exact words from creatorRequest>,path:"omit-first"|"repeat"|"alternative",expected:<visible consequence>,metric:{name,equals}}. The host derives the controls. Only alternative needs alternative:{desktop,mobile}.',
  "Choose a real game state changing only on the contrasting path. Add finalState:{name,equals} to check a protected resource or outcome too. Never infer success from motion. Preserve the rule unless the creator explicitly changes it.",
  'If unclear use {kind:"pending",quote}. For allowed shortcuts, multiple valid solutions without an exclusive constraint or purely visual work use {kind:"open"}. Never invent a restriction or claim unexecuted checks passed.',
].join(" ");

export * from "./play-direction.js";
