import {
  ActionProbeSchema, ExperienceProbeSchema, TerminalOutcomeProbeSpecSchema, TerminalPlaytestSchema,
  TerminalOutcomeRunEvidenceSchema, terminalControlTicks,
  boundGameplayContrast, canonicalJson, isValidSha256Hex, type ActionProbe, type DesignConstraints, type ExperienceProbe,
  type TerminalOutcomeProbeSpec, type TerminalPlaytest, type ViewportId,
} from "@pressmake/protocol";
import type { CandidatePlaytestToolOutput } from "./host-tools.js";
import { sha256Hex } from "@pressmake/protocol/node";

// Share every nested input, condition and timing limit with the replay engine.
// A moment can select a path, never supply its own controls or authorize a device.
const paths = ExperienceProbeSchema.pick({ desktop: true, mobile: true, "mobile-landscape": true });
const terminalPaths = TerminalOutcomeProbeSpecSchema.pick({ desktop: true, mobile: true, "mobile-landscape": true });
const metric = ExperienceProbeSchema.shape.metric.unwrap();
const label = ExperienceProbeSchema.shape.action;
const moment = ActionProbeSchema.innerType().omit({
  desktop: true, mobile: true, "mobile-landscape": true, outcome: true,
}).extend({ quote: label.optional() });
const route = { append: paths.optional(), fullPath: paths.optional() };
const finish = TerminalOutcomeProbeSpecSchema.omit({
  desktop: true, mobile: true, "mobile-landscape": true,
}).extend({
  outcome: label.refine((v): v is "win" | "lose" => v === "win" || v === "lose"),
  metric, append: terminalPaths.optional(), fullPath: terminalPaths.optional(),
});
const sandbox = ExperienceProbeSchema.pick({}).extend({
  outcome: label.refine((v): v is "endless" => v === "endless"),
  recovery: moment.extend({ metric, ...route }),
});
const schema = ExperienceProbeSchema.pick({}).extend({
  path: label.refine((v): v is "primary" | "contrast" => v === "primary" || v === "contrast"),
  moment,
  terminal: finish.or(sandbox).optional(),
});
type Paths = Pick<TerminalOutcomeProbeSpec, "desktop" | "mobile" | "mobile-landscape">;
type Route = { append?: Paths | undefined; fullPath?: Paths | undefined };
type Moment = Omit<ActionProbe, keyof Paths | "outcome"> & { quote?: string | undefined };
type Measured = { metric: NonNullable<ExperienceProbe["metric"]> };
export interface RoundCheck {
  path: "primary" | "contrast";
  moment: Moment;
  terminal?: (Route & Measured & Omit<TerminalOutcomeProbeSpec, keyof Paths | "outcome"> & { outcome: "win" | "lose" })
    | { outcome: "endless"; recovery: Moment & Measured & Route } | undefined;
}

export function parseRoundCheck(raw: unknown): RoundCheck {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new Error("Invalid " + ["roundCheck", ...issue.path].join(".") +
      ". Use path primary or contrast, an explicit moment and optional win, lose or endless terminal. " +
      "Check describe_action for fields and device limits.");
  }
  return result.data;
}

function controls(probe: ExperienceProbe): Paths {
  return { desktop: probe.desktop, mobile: probe.mobile,
    ...(probe["mobile-landscape"] ? { "mobile-landscape": probe["mobile-landscape"] } : {}) };
}

function follow(probe: ExperienceProbe, { append, fullPath }: Route): Paths {
  if (append && fullPath) throw new Error("Use either append or fullPath in roundCheck.");
  if (!append && !fullPath) return controls(probe);
  if (!!(append ?? fullPath)?.["mobile-landscape"] !== !!probe["mobile-landscape"])
    throw new Error("Use exactly the devices declared on the selected path, including mobile-landscape only when declared.");
  if (!append) return fullPath!;
  if (probe.settleMs)
    throw new Error("settleMs applies after the whole path. Supply fullPath with explicit waits before further controls.");
  // The caller validates the combined path against its action or finite terminal budget.
  return {
    desktop: [...probe.desktop, ...append.desktop],
    mobile: [...probe.mobile, ...append.mobile],
    ...(probe["mobile-landscape"] ? {
      "mobile-landscape": [...probe["mobile-landscape"], ...append["mobile-landscape"]!],
    } : {}),
  };
}

function visualProbe(design: DesignConstraints, declaration: RoundCheck["moment"], steps: Paths,
  metric: NonNullable<ExperienceProbe["metric"]>): ActionProbe {
  const { quote, ...cue } = declaration;
  if (quote && (!design.creatorRequest?.includes(quote) || !quote.includes(cue.action)))
    throw new Error("Cite exact words from creatorRequest including the action, or omit quote for author intent.");
  if (cue.action === cue.expected) throw new Error("Describe the visible consequence separately from the action.");
  return ActionProbeSchema.parse({ ...cue, ...steps,
    outcome: { operator: "eq", metric: metric.name, value: metric.equals } });
}

export interface RoundPlan {
  path: RoundCheck["path"];
  selected: ExperienceProbe;
  moment: ActionProbe;
  recovery?: ActionProbe;
  terminal?: TerminalPlaytest;
}

/** Called under the design file lock. Return only new fields. Never serialize
 * the normalized design over hand-written fields, revisions or regressions. */
export function expandRoundCheck(check: RoundCheck, design: DesignConstraints): {
  plan: RoundPlan; added: ActionProbe[]; terminal: TerminalPlaytest | undefined;
} {
  // A draft revision is a proposal. It cannot authorize a new contrast inspection.
  const contrast = boundGameplayContrast(design);
  if (design.gameplayRule?.kind === "contrast" && !contrast)
    throw new Error("A round check requires a bound contrast with distinct measured paths or an open or pending rule.");
  const selected = check.path === "primary" ? design.experienceProbe : contrast;
  if (!selected?.metric) throw new Error("Select a measured primary action or a bound creator contrast.");
  // A mobile fallback is legal for ordinary replay. It does not authorize
  // a landscape action inspection on an alternative that never declared one.
  if (check.path === "contrast" && design.gameplayRule?.kind === "contrast" &&
      design.gameplayRule.path === "alternative" && selected["mobile-landscape"] &&
      !design.gameplayRule.alternative?.["mobile-landscape"])
    throw new Error("Declare the contrast landscape controls explicitly.");
  const plan: RoundPlan = { path: check.path, selected,
    moment: visualProbe(design, check.moment, controls(selected), selected.metric) };
  const end = check.terminal;
  if (end?.outcome === "endless") {
    const { append, fullPath, metric, ...cue } = end.recovery;
    if (!append && !fullPath) throw new Error("Declare the recovery input after the choice.");
    const steps = follow(selected, { append, fullPath });
    for (const view of ["desktop", "mobile", "mobile-landscape"] as const) {
      const path = selected[view];
      if (path && (!steps[view] || steps[view].length <= path.length ||
          canonicalJson(steps[view].slice(0, path.length)) !== canonicalJson(path)))
        throw new Error("Recovery must replay the choice before the recovery action.");
    }
    plan.recovery = visualProbe(design, cue, steps, metric);
    plan.terminal = { kind: "endless" };
  } else if (end) {
    const { outcome, append, fullPath, ...spec } = end;
    plan.terminal = TerminalPlaytestSchema.parse({ kind: "finite", requireRestartAfterOutcome: true, outcomes: [{
      ...(!append && !fullPath && selected.settleMs !== undefined ? { settleMs: selected.settleMs } : {}),
      ...spec, ...follow(selected, { append, fullPath }), outcome: outcome === "win" ? "cleared" : "failed",
    }] });
  }
  const previous = design.terminalPlaytest;
  if (previous && plan.terminal && !(previous.kind === "endless" && plan.terminal.kind === "endless") &&
      canonicalJson(previous) !== canonicalJson(plan.terminal))
    throw new Error("Preserve the existing terminalPlaytest. Omit terminal to inspect just the action.");
  const added = [plan.moment, ...(plan.recovery ? [plan.recovery] : [])];
  const ids = new Set(design.actionProbes?.map(p => p.id));
  for (const item of added) {
    if (ids.has(item.id)) throw new Error("Use a distinct action id. Omit the declaration to replay saved checks.");
    ids.add(item.id);
  }
  return { plan, added, terminal: previous ? undefined : plan.terminal };
}

// Same executable fingerprint as the playtest kernel's actionPlanDigest.
function digest(probe: ActionProbe, viewport: ViewportId) {
  const { desktop, mobile, "mobile-landscape": landscape, id, action, expected, ...conditions } = probe;
  return sha256Hex(canonicalJson({ viewport, path: probe[viewport], ...conditions }));
}

// The host has already checked actual inputs and screenshot bindings with
// evaluatePromotionGate. Recheck the projected observations against this plan.
const hash = TerminalOutcomeRunEvidenceSchema.shape.outcomeScreenshotSha256Hex.unwrap();
const proofSchema = TerminalOutcomeRunEvidenceSchema.pick({ seed: true, sceneId: true }).extend({
  artifactDigestHex: hash, sourceRev: hash, contractDigestHex: hash,
  runs: TerminalOutcomeRunEvidenceSchema.array().min(1).max(12),
});

function verifiedTerminal(plan: RoundPlan, out: CandidatePlaytestToolOutput, views: ViewportId[]) {
  const context = out.reviewContext;
  if (plan.terminal?.kind !== "finite" || !context || !("terminalEvidence" in context)) return false;
  const parsed = proofSchema.safeParse(context.terminalEvidence);
  if (!parsed.success) return false;
  const proof = parsed.data;
  if (proof.artifactDigestHex !== out.artifactDigestHex || proof.sourceRev !== out.preparedSourceDigest ||
      proof.contractDigestHex !== sha256Hex(canonicalJson(plan.terminal)) ||
      new Set(views).size !== views.length || proof.runs.length !== views.length * plan.terminal.outcomes.length)
    return false;
  return plan.terminal.outcomes.every(spec => views.every(view => {
    const runs = proof.runs.filter(run => run.viewportId === view && run.outcome === spec.outcome);
    const [run] = runs;
    const replay = run?.postRestartReplay;
    if (runs.length !== 1 || !run?.passed || run.failureReason || !replay || !run.restartedCleanly ||
        run.seed !== proof.seed || run.postRestartSeed !== proof.seed || replay.seed !== proof.seed ||
        run.sceneId !== proof.sceneId || replay.sceneId !== proof.sceneId ||
        run.setupHookUsed !== spec.setup?.hookId || run.reachedPhase !== spec.outcome ||
        replay.phase !== spec.outcome || run.transitionTick <= run.baselineTick ||
        !run.outcomeRestartClickable || run.visibleOutcomeDialogCount !== 1 ||
        run.pageErrorCount || run.consoleErrorCount ||
        !run.beforeScreenshotSha256Hex || !run.outcomeScreenshotSha256Hex || !run.postRestartScreenshotSha256Hex ||
        run.outcomeScreenshotSha256Hex === run.beforeScreenshotSha256Hex ||
        run.outcomeScreenshotSha256Hex === run.postRestartScreenshotSha256Hex) return false;
    const reset = run.postRestartTickAfterReset, advanced = run.postRestartAdvancedTick;
    return reset !== undefined && advanced !== undefined && reset <= 12 && reset < run.transitionTick &&
      advanced > reset && replay.startTick >= advanced && replay.inputTick >= replay.startTick &&
      replay.endTick > replay.startTick && replay.inputs.length > 0 &&
      replay.inputs.every((input, i) => input.tick >= (replay.inputs[i - 1]?.tick ?? replay.inputTick) &&
        input.tick <= replay.endTick) &&
      !!spec.metric && replay.metric?.name === spec.metric.name && replay.metric.after === spec.metric.equals &&
      typeof replay.metric.before === typeof spec.metric.equals && replay.metric.before !== spec.metric.equals &&
      (run.idleComparedTicks ?? 0) >= terminalControlTicks(spec, run.baselineTick, run.transitionTick, replay);
  }));
}

/** Studio reports a gate verdict and representative assertions. A passed
 * gate covers the effective project profile, which can override the draft
 * terminal contract. It is never a verdict on an individual visual cue. */
export function roundReceipt(plan: RoundPlan, out: CandidatePlaytestToolOutput) {
  const views = out.requiredViewports ?? [];
  const bound = isValidSha256Hex(out.artifactDigestHex ?? "") && isValidSha256Hex(out.candidateSourceDigest ?? "") &&
    out.totalCount > 0;
  const complete = bound && !out.partial && views.includes("desktop") && views.includes("mobile") &&
    views.every(view => out.evaluatedViewports?.includes(view));
  const observed = out.reviewContext?.observedActions ?? [];
  const primary = plan.selected;
  const expected = primary.action + " • Expected on screen: " + primary.expected +
    " • Observed " + primary.metric!.name + " → " + JSON.stringify(primary.metric!.equals);
  // The regression assertion aggregates unrelated paths. Do not attribute
  // that aggregate to any particular contrast.
  const matched = plan.path === "primary" && complete && views.every(view =>
    observed.some(item => item.viewport === view && item.passed && item.detail === expected));
  const spec = plan.terminal?.kind === "finite" ? plan.terminal.outcomes[0] : undefined;
  // Only attribute failures bound to this outcome and viewport. Never infer
  // specific endings from the aggregate verdict or free-form notes.
  const failures = (out.gateReasons ?? []).filter(reason => bound && spec && views.some(view =>
    out.evaluatedViewports?.includes(view) &&
    reason.startsWith(`Terminal reachability failed for "${spec.outcome}" on "${view}": `)));
  const hasProof = complete && !!spec && verifiedTerminal(plan, out, views);
  const reported = !!spec && !!out.reviewContext && "terminalEvidence" in out.reviewContext;
  const ran = bound && (observed.length > 0 || failures.length > 0 || reported);
  const pending = ran ? "insufficient_evidence" : "declared_only";
  const blocked = out.failedAssertions.length || out.consoleErrors.length || out.pageErrors?.length || out.gateReasons?.length;
  const gate = !complete || !ran ? pending : blocked ? "failed" :
    out.ok && out.promotable && out.totalCount === out.passedCount ? "passed" : "insufficient_evidence";
  const comparison = out.reviewContext?.shotComparison;
  const replay = comparison?.replay;
  function inspection(probe: ActionProbe) {
    const paired = complete && !!out.preparedSourceDigest && comparison?.sourceRev === out.preparedSourceDigest &&
      comparison?.artifactDigestHex === out.artifactDigestHex && replay?.source === "declared replay" &&
      replay.action === probe.action && views.some(view => probe[view] && digest(probe, view) === replay.planDigestHex);
    return { id: probe.id, action: probe.action, expected: probe.expected, status: paired ? "executed" : pending,
      ...(paired ? { planDigestHex: replay.planDigestHex, detail: "Inspect the replay pair for the intended cue." } : {}) };
  }
  const receipt = {
    path: plan.path, execution: ran ? "executed" : "declared_only", projectGate: gate,
    selectedPath: matched ? "passed" : pending,
    moment: inspection(plan.moment),
  };
  if (plan.terminal?.kind === "endless") return { ...receipt,
    terminal: { scope: "endless_sandbox", recovery: inspection(plan.recovery!) } };
  if (!spec) return receipt;
  const idle = spec.outcome === "cleared" && failures.some(reason =>
    /without (real gameplay )?input$/.test(reason));
  const adapter = failures.length && failures.every(reason =>
    /no visible outcome dialog was rendered|restart button is not clickable|did not return to playing phase \(got "menu"\)/.test(reason));
  const status = adapter ? "insufficient_evidence" : failures.length ? "failed" :
    hasProof && gate === "passed" ? "verified" : pending;
  return { ...receipt, terminal: {
    scope: idle ? "timer_auto_clear" : spec.setup ? "prepared_state" :
      spec.outcome === "failed" ? "lose_only" : "start_to_win",
    requested: spec.outcome === "cleared" ? "win" : "lose", restartRequired: true, status,
    ...(adapter ? { detail: "Inspect canvas outcomes or menu restart manually. The DOM adapter could not verify recovery." } :
      status === "insufficient_evidence" ? { detail: "Need matching outcome, restart replay and no-input evidence for every required viewport." } : {}),
  } };
}
