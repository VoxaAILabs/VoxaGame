import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  buildPlaytestProfileWithDesignProbes, createGameplayGuard, createRestrictedWorkspaceOps,
  LocalCasStore, LockedRuleViolationError, verifyDesignConstraintsPreserved,
} from "@pressmake/core";
import {
  DesignConstraintsSchema, ExperienceProbeSchema, boundGameplayContrast, canonicalJson, gameplayContrastProbe, summarizeGameplayRule,
  type DesignConstraints, type GameplayRule, type PlaytestEvidence, type PlaytestProfile,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool, type CandidatePlaytestToolOutput } from "./host-tools.js";
import { expandRoundCheck, parseRoundCheck, roundReceipt } from "./round-check.js";

const brief = "Use one charge per move. No overdraft.";
const primary = ExperienceProbeSchema.parse({
  action: "move", expected: "one charge spent", metric: { name: "moves", equals: 1 },
  desktop: [{ type: "key", code: "KeyF" }],
  mobile: [{ type: "tap", at: { target: "move" } }],
});
const rule = { kind: "contrast", quote: "No overdraft", path: "repeat", expected: "second move rejected",
  metric: { name: "rejected", equals: true }, finalState: { name: "moves", equals: 1 } } as const;
const original = DesignConstraintsSchema.parse({
  schemaVersion: 1, gameTitle: "Test", engineId: "phaser-2d", creatorRequest: brief,
  coreFantasy: "Fly", coreLoop: "move", keyChoices: ["direction"], lockedRules: [],
  visualDirection: { palette: [], camera: "overhead", readabilityHierarchy: ["ship"], uiSafeZones: "edges" },
  audioDirection: { mood: "silent" },
});
const design = { ...original, experienceProbe: primary, gameplayRule: rule };
const baseProfile: PlaytestProfile = {
  engineId: "phaser-2d", requiresWebGL: false, requiresPressMakeHook: true, bootTimeoutMs: 5000,
  defaultSeed: 42, defaultSceneId: "main", mandatoryAssertions: ["real_input_moves_player"],
  viewports: [{ id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false },
    { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true }],
};

it("accepts a semantic choice through the real verify tool, derives inputs and preserves the design on the next edit", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "rule-tool-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    await writeFile(join(workspaceDir, "design-constraints.json"), JSON.stringify({ ...original, extra: 7 }));
    const trials: DesignConstraints[] = [];
    const ctx = { workspaceDir, ops, mode: "execute" as const, toolSurface: "unified" as const, callbacks: {
      async playtestCandidate() {
        const raw = JSON.parse(await ops.readText("design-constraints.json"));
        expect(raw.extra).toBe(7);
        trials.push(DesignConstraintsSchema.parse(raw));
        return { ok: true, promotable: false, passedCount: 0, totalCount: 0, failedAssertions: [],
          consoleErrors: [], summary: "No browser in this unit test.", screenshotDataUrls: [] };
      },
    } };
    const tool = buildCodexDynamicToolSpecs(ctx).find(t => t.name === "pressmake_verify");
    expect(JSON.stringify(tool?.inputSchema)).toContain("gameplayCheck");
    const verify = (gameplayRule?: GameplayRule) => executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "playtest_candidate",
      ...(gameplayRule ? { gameplayCheck: JSON.stringify({ experienceProbe: primary, gameplayRule }) } : {}),
    });
    expect((await verify({ ...rule, quote: "not a user quote" })).ok).toBe(false);
    expect((await verify(rule)).ok).toBe(true);
    expect((await verify({ kind: "open" })).ok).toBe(false);
    expect((await verify()).ok).toBe(true);
    expect(trials).toEqual([design, design]);
    const guard = createGameplayGuard(original);
    guard(trials[0]);
    expect(() => guard(original)).toThrow(/Preserve the creator rule/);
    expect(() => guard({ ...design, gameplayRule: { ...rule, path: "omit-first" } })).toThrow();
    const profile = buildPlaytestProfileWithDesignProbes(baseProfile, trials[1]);
    expect(profile.regressionProbes).toEqual([expect.objectContaining({
      desktop: [...primary.desktop, ...primary.desktop], mobile: [...primary.mobile, ...primary.mobile],
      metric: rule.metric, finalState: rule.finalState,
    })]);
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("rejects deleting or weakening a sealed check on later edits even with unrelated schema errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "rule-edit-"));
  try {
    const store = new LocalCasStore(join(root, "cas"));
    await store.init();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    for (const changed of [
      original, { ...design, gameplayRule: { kind: "open" } },
      { ...design, gameplayRule: { ...rule, finalState: undefined } },
      { ...design, experienceProbe: { ...primary, metric: undefined }, coreLoop: 7 },
    ]) {
      await writeFile(join(workspace, "design-constraints.json"), JSON.stringify(changed));
      const { sourceRev } = await store.snapshotSource(workspace);
      await expect(verifyDesignConstraintsPreserved({ store, sourceRev, baseline: design,
        allowCustomInstructionsChange: false, allowArtDirectionChange: false })).rejects.toThrow(LockedRuleViolationError);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(["Allow a second move", "Allow a second move " + "after paying ".repeat(22) + "once"])(
  "stages a proposal only, then binds a creator-approved replacement to the edit and source (%#)", async quote => {
  const root = await mkdtemp(join(tmpdir(), "rule-change-"));
  try {
    const store = new LocalCasStore(join(root, "cas"));
    await store.init();
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir);
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    await ops.writeText("design-constraints.json", JSON.stringify(design));
    const { sourceRev: baseSourceRev } = await store.snapshotSource(workspaceDir);
    const baseRevision = 3;
    const proposal = { ...rule, quote, expected: "two moves",
      metric: { name: "moves", equals: 2 }, finalState: { name: "balance", equals: -1 } };
    let calls = 0;
    const out = await executeUnifiedHostTool({
      workspaceDir, ops, mode: "execute", baseSourceRev, baseRevision, toolSurface: "unified",
      callbacks: { playtestCandidate: async () => { calls++; throw new Error("too early"); } },
    }, "pressmake_verify", { action: "playtest_candidate",
      gameplayCheck: JSON.stringify({ replaceRule: true, gameplayRule: proposal }) });
    expect(out).toMatchObject({ ok: true, details: { promotable: false, totalCount: 0 } });
    expect(calls).toBe(0);
    const { sourceRev } = await store.snapshotSource(workspaceDir);
    const trial = { store, sourceRev, baseline: design, allowCustomInstructionsChange: false, allowArtDirectionChange: false };
    const ruleEdit = { baseSourceRev, baseRevision, request: quote + " even in debt.", approving: false };
    const authorizedRuleChangeIds = ["gameplay:" + sourceRev];
    expect(authorizedRuleChangeIds[0]!.length).toBeLessThanOrEqual(128);
    await expect(verifyDesignConstraintsPreserved({ ...trial, ruleEdit })).rejects.toMatchObject({
      canAuthorize: true, violatedRuleIds: authorizedRuleChangeIds, gameplayRuleChange: { from: "No overdraft", to: quote },
    });
    for (const stale of [undefined, { ...ruleEdit, request: "Only change the color" },
      { ...ruleEdit, baseRevision: 4 }, { ...ruleEdit, baseSourceRev: "b".repeat(64) }]) {
      await expect(verifyDesignConstraintsPreserved({ ...trial, authorizedRuleChangeIds,
        ...(stale ? { ruleEdit: stale } : {}) })).rejects.toMatchObject({ canAuthorize: false });
    }
    const confirming = { ...trial, ruleEdit: { ...ruleEdit, approving: true } };
    await expect(verifyDesignConstraintsPreserved({ ...confirming, authorizedRuleChangeIds: ["unrelated"] }))
      .rejects.toMatchObject({ code: "STALE_FAILURE_CANDIDATE" });
    const changed = await verifyDesignConstraintsPreserved({ ...confirming, authorizedRuleChangeIds });
    expect(changed?.creatorRequest).toBe(brief);
    expect(boundGameplayContrast(changed!)).toBeUndefined();
    expect(buildPlaytestProfileWithDesignProbes(baseProfile, changed).regressionProbes)
      .toEqual([expect.objectContaining({ action: proposal.quote, metric: proposal.metric })]);
    expect(() => createGameplayGuard(changed)(design)).toThrow();
    expect(() => createGameplayGuard(changed)({ ...changed!, gameplayRule: { kind: "open" } })).toThrow();
    expect(() => createGameplayGuard(changed)(changed)).not.toThrow();
    expect(() => createGameplayGuard()(changed)).toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("does not guess a rule, duplicate probes or truncate controls to fit the budget", () => {
  const extra = { ...rule, path: "alternative" as const, alternative: {
    desktop: [{ type: "key" as const, code: "KeyQ" }], mobile: [{ type: "tap" as const, at: { target: "stop" } }],
  } };
  expect(gameplayContrastProbe(extra, primary)?.desktop).toEqual(extra.alternative.desktop);
  expect(gameplayContrastProbe({ ...rule, path: "omit-first" }, {
    ...primary, desktop: [...extra.alternative.desktop, ...primary.desktop],
    mobile: [...extra.alternative.mobile, ...primary.mobile],
  })?.desktop).toEqual(primary.desktop);
  for (const choice of [{ kind: "open" }, { kind: "pending", quote: rule.quote }, { ...rule, metric: undefined },
    { ...rule, path: "omit-first" }, { ...rule, metric: primary.metric }, { ...extra, alternative: primary }] as GameplayRule[]) {
    expect(gameplayContrastProbe(choice, primary)).toBeUndefined();
  }
  expect(gameplayContrastProbe(rule, { ...primary, metric: undefined })).toBeUndefined();
  expect(gameplayContrastProbe(rule, { ...primary, desktop: Array(4).fill(primary.desktop[0]) })).toBeUndefined();
  expect(boundGameplayContrast({ ...design, creatorRequest: "different" })).toBeUndefined();
  const existing = [primary, boundGameplayContrast(design)!];
  const full = Array(12).fill(primary);
  expect(buildPlaytestProfileWithDesignProbes({ ...baseProfile, regressionProbes: full }, design).regressionProbes)
    .toEqual(full);
  expect(buildPlaytestProfileWithDesignProbes(baseProfile, { ...design, regressionProbes: existing })
    .regressionProbes).toEqual(existing);
});

it("requires matching input, result, revision and all requested views, independently of visual scores", () => {
  const viewports = ["desktop", "mobile"];
  const binding = { sourceRev: "a".repeat(64), artifactDigestHex: "b".repeat(64), design, viewports };
  const ev = {
    artifactDigestHex: binding.artifactDigestHex, verificationLevel: "gameplay_verified", verificationTrack: "full_gate",
    experienceProbe: primary, regressionProbes: [boundGameplayContrast(design)], promotable: true,
    experienceReview: { sourceRev: binding.sourceRev }, visualDeliveryStatus: "visual_passed",
    contactSheetPaths: ["desktop.png", "mobile.png"], environments: viewports.map(viewportId => ({ viewportId })),
    assertions: viewports.flatMap(viewportId => ["real_input_moves_player", "representative_action_replayed", "regression_probes_replayed"]
      .map(id => ({ id, viewportId, mandatory: true, passed: true, tick: 8, screenshotPath: viewportId + ".png" }))),
  } as unknown as PlaytestEvidence;
  const status = (override: Partial<PlaytestEvidence> = {}) => summarizeGameplayRule({ ...ev, ...override }, binding).status;
  expect(status()).toBe("passed");
  expect(status({ artifactDigestHex: "d".repeat(64) })).toBe("pending");
  expect(summarizeGameplayRule(ev, { ...binding, sourceRev: "e".repeat(64) }).status).toBe("pending");
  expect(status({ verificationTrack: "fast_tweak" })).toBe("pending");
  expect(status({ verificationTrack: undefined })).toBe("pending");
  expect(status({ assertions: ev.assertions.slice(0, 3) })).toBe("pending");
  expect(status({ assertions: [] })).toBe("pending");
  expect(status({ regressionProbes: [] })).toBe("pending");
  expect(status({ contactSheetPaths: [] })).toBe("pending");
  const failure = (message: string) => status({ assertions: ev.assertions.map(a =>
    a.id === "regression_probes_replayed" ? { ...a, passed: false, message } : a) });
  expect(failure("timeout")).toBe("pending");
  expect(failure('[#1 "No overdraft"] rejected transitioned undefined → false')).toBe("pending");
  expect(failure('[#1 "No overdraft"] rejected transitioned false → false; required a transition to true')).toBe("failed");
});

const moment = { id: "charge", action: "move", expected: "The ship advances and a charge disappears",
  mode: "discrete", observeMs: 350, quote: "one charge per move" };
const append = { desktop: [{ type: "key", code: "Space", holdMs: 90 }],
  mobile: [{ type: "tap", at: { target: "dock" } }] };
const win = { action: "Dock", expected: "The ship docks", outcome: "win", metric: { name: "docked", equals: true } };
const check = { path: "primary", moment, terminal: { ...win, append } };
const open = { experienceProbe: primary, gameplayRule: { kind: "open" } };
const noBrowser = { ok: true, promotable: false, passedCount: 0, totalCount: 0,
  summary: "No run", failedAssertions: [], consoleErrors: [], screenshotDataUrls: [] };
const manual = { id: "turn", action: " Turn ", expected: "Nose tips up", desktop: primary.desktop };
const saved = { ...original, ...open, actionProbes: [manual], regressionProbes: [primary],
  authorNotes: { untouched: ["keep", 7] } };
const file = "design-constraints.json";

async function trial(before: unknown, args: Record<string, unknown>, output: CandidatePlaytestToolOutput = noBrowser) {
  const workspaceDir = await mkdtemp(join(tmpdir(), "single-round-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const initial = JSON.stringify(before);
    await ops.writeText(file, initial);
    const calls: unknown[] = [];
    const result = await executeUnifiedHostTool({ workspaceDir, ops, mode: "execute", toolSurface: "unified",
      baseSourceRev: "d".repeat(64), baseRevision: 1,
      callbacks: { async playtestCandidate() {
        calls.push(JSON.parse(await ops.readText(file)));
        return output;
      } },
    }, "pressmake_verify", { action: "playtest_candidate", ...args });
    const text = await ops.readText(file);
    if (!result.ok) {
      expect(text).toBe(initial);
      expect(calls).toEqual([]);
    } else {
      expect(calls).toEqual([JSON.parse(text)]);
      expect(JSON.parse(result.text)).toEqual(result.details);
    }
    return { result, after: JSON.parse(text) };
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
}

it("saves one measured action and a finite path atomically without normalizing manual content", async () => {
  const { result, after } = await trial(saved, { roundCheck: JSON.stringify(check) });
  expect(result.details?.roundCheck).toMatchObject({ execution: "declared_only", projectGate: "declared_only",
    moment: { status: "declared_only" }, terminal: { scope: "start_to_win", status: "declared_only" } });
  const { quote, ...cue } = moment;
  expect(after).toEqual({ ...saved, actionProbes: [manual, {
    ...cue, desktop: primary.desktop, mobile: primary.mobile, outcome: { operator: "eq", metric: "moves", value: 1 },
  }], terminalPlaytest: { kind: "finite", requireRestartAfterOutcome: true, outcomes: [{
    ...win, outcome: "cleared", desktop: [...primary.desktop, ...append.desktop], mobile: [...primary.mobile, ...append.mobile],
  }] } });
  expect(after.regressionProbes).toEqual(saved.regressionProbes);
  const extra = await trial(after, { roundCheck: JSON.stringify({ path: "primary", moment: { ...moment, id: "again" } }) });
  expect(extra.result.ok).toBe(true);
  expect(extra.after.terminalPlaytest).toEqual(after.terminalPlaytest);
});

it("selects only a bound contrast and leaves regression ownership with the existing profile builder", async () => {
  const nested = { experienceProbe: primary, gameplayRule: rule, roundCheck: {
    path: "contrast", moment: { id: "deny", action: "Retry the move", expected: "The charge indicator blinks" },
    terminal: { ...win, outcome: "lose", action: "Run out of fuel", metric: rule.metric },
  } };
  const { result, after } = await trial(original, { gameplayCheck: JSON.stringify(nested) });
  expect(result.details?.roundCheck).toMatchObject({ path: "contrast", terminal: { scope: "lose_only" } });
  expect(after.regressionProbes).toBeUndefined();
  expect(after.actionProbes[0]).toMatchObject({
    desktop: [...primary.desktop, ...primary.desktop], mobile: [...primary.mobile, ...primary.mobile],
    action: "Retry the move", outcome: { operator: "eq", metric: "rejected", value: true },
  });
  expect(after.terminalPlaytest.outcomes[0]).toMatchObject({ outcome: "failed", mobile: after.actionProbes[0].mobile });
  expect(buildPlaytestProfileWithDesignProbes(baseProfile, after).regressionProbes).toEqual([boundGameplayContrast(design)]);
});

it("keeps settling after the original last input, honors an explicit route and never invents landscape controls", async () => {
  const current = { ...primary, "mobile-landscape": [{ type: "tap", at: { x: 0.4, y: 0.5 } }], settleMs: 330 };
  const start = { ...saved, experienceProbe: current };
  const run = (terminal: unknown) => trial(start, { roundCheck: JSON.stringify({ ...check, terminal }) });
  const unchanged = await run(win);
  expect(unchanged.after.terminalPlaytest.outcomes[0]).toMatchObject({
    settleMs: 330, desktop: current.desktop, mobile: current.mobile, "mobile-landscape": current["mobile-landscape"],
  });
  const wait = { type: "wait", until: { condition: { operator: "eq", metric: "ready", value: true }, timeoutMs: 850 } };
  const fullPath = { desktop: [...current.desktop, wait, ...append.desktop],
    mobile: [...current.mobile, wait, ...append.mobile],
    "mobile-landscape": [...current["mobile-landscape"], wait, ...append.mobile] };
  const prepared = await run({ ...win, fullPath, setup: { hookId: "last_dock" }, settleMs: 100 });
  expect(prepared.result.details?.roundCheck).toMatchObject({ terminal: { scope: "prepared_state" } });
  expect(prepared.after.terminalPlaytest.outcomes[0]).toMatchObject({ ...fullPath, settleMs: 100 });
  expect(prepared.after.actionProbes[1]["mobile-landscape"]).toEqual(current["mobile-landscape"]);
  const denied = await run({ ...win, append: { ...append, "mobile-landscape": append.mobile } });
  expect(denied.result.ok).toBe(false);
  expect(denied.result.text).toContain("fullPath");
});

const roundArgs = (value: unknown) => ({ roundCheck: JSON.stringify(value) });
const invalidCases: Array<[string, unknown, Record<string, unknown>]> = [
  ["malformed string", saved, { roundCheck: "{" }],
  ["oversize input", saved, { roundCheck: " ".repeat(16_385) }],
  ["raw non-string", saved, { roundCheck: check }],
  ["missing primary", original, roundArgs(check)],
  ["unknown wrapper field", saved, { ...roundArgs(check), view: "mobile" }],
  ["partial replay", saved, { ...roundArgs(check), viewports: ["desktop"] }],
  ["unauthorized view", saved, { ...roundArgs(check), viewports: ["tv"] }],
  ["unknown gameplay field", saved, { gameplayCheck: JSON.stringify({ ...open, extra: true }), ...roundArgs(check) }],
  ["nested and standalone", saved, { gameplayCheck: JSON.stringify({ ...open, roundCheck: check }), ...roundArgs(check) }],
  ["replacement", design, { gameplayCheck: JSON.stringify({ gameplayRule: { ...rule, quote: "Permit debt" },
    replaceRule: true }), ...roundArgs(check) }],
  ["unapproved revision", { ...design, gameplayRule: { ...rule, quote: "Permit debt" },
    gameplayRuleRevision: { quote: "Permit debt", baseSourceRev: "b".repeat(64), baseRevision: 1 } },
    roundArgs({ ...check, path: "contrast" })],
  ["locked primary change", design, { ...roundArgs(check), gameplayCheck: JSON.stringify({
    experienceProbe: { ...primary, settleMs: 980 }, gameplayRule: rule }) }],
  ["missing metric", { ...saved, experienceProbe: { ...primary, metric: undefined } }, roundArgs(check)],
  ["missing touch", saved, { ...roundArgs(check), gameplayCheck: JSON.stringify({
    ...open, experienceProbe: { ...primary, mobile: undefined } }) }],
  ["settling before append", { ...saved, experienceProbe: { ...primary, settleMs: 140 } }, roundArgs(check)],
  ["landscape omitted", { ...saved, experienceProbe: { ...primary, "mobile-landscape": primary.mobile } }, roundArgs(check)],
  ["landscape fallback on contrast", { ...design, gameplayRule: { ...rule, path: "alternative", alternative: append },
    experienceProbe: { ...primary, "mobile-landscape": primary.mobile } }, roundArgs({ ...check, path: "contrast" })],
  ["existing terminal", { ...saved, terminalPlaytest: { kind: "endless", reason: "Free building" } }, roundArgs(check)],
  ["conflicting finite declaration", { ...saved, terminalPlaytest: { kind: "finite", outcomes: [
    { ...win, ...append, outcome: "failed" },
  ] } }, roundArgs(check)],
  ["unbound contrast", original, { ...roundArgs(check), gameplayCheck: JSON.stringify({
    ...open, gameplayRule: { ...rule, quote: "not in request" } }) }],
  ["invalid contrast budget", original, { ...roundArgs(check), gameplayCheck: JSON.stringify({ gameplayRule: rule,
    experienceProbe: { ...primary, desktop: Array(4).fill(primary.desktop[0]) } }) }],
  ["trailing wait", { ...saved, experienceProbe: { ...primary, mobile: [...primary.mobile,
    { type: "wait", until: { condition: { operator: "phase", value: "playing" }, timeoutMs: 200 } }] } }, roundArgs(check)],
  ["combined wait budget", { ...saved, experienceProbe: { ...primary, desktop: [
    { type: "wait", until: { condition: { operator: "phase", value: "playing" }, timeoutMs: 10000 } }, ...primary.desktop,
  ] } }, roundArgs({ ...check, terminal: { ...win, append: { ...append, desktop: [
    { type: "key", code: "Space", until: { condition: { operator: "phase", value: "cleared" }, timeoutMs: 2001 } },
  ] } } })],
];
for (const [label, change] of Object.entries({
  "undeclared source": { path: "last" },
  "exploratory path": { path: "alternative" },
  "unknown field": { approved: true },
  "missing visual cue": { moment: undefined },
  "unknown action field": { moment: { ...moment, extra: true } },
  "empty action": { moment: { ...moment, action: " " } },
  "missing subject": { moment: { ...moment, action: undefined } },
  "missing feedback": { moment: { ...moment, expected: undefined } },
  "copied feedback": { moment: { ...moment, expected: moment.action } },
  "false citation": { moment: { ...moment, quote: "two moves" } },
  "unrelated quote": { moment: { ...moment, quote: "No overdraft" } },
  "existing id": { moment: { ...moment, id: " turn " } },
  "oversized window": { moment: { ...moment, observeMs: 5001 } },
  "contradictory mode": { moment: { ...moment, anchor: "released" } },
  "injected controls": { moment: { ...moment, desktop: append.desktop } },
  "fabricated viewport": { moment: { ...moment, "mobile-landscape": primary.mobile } },
  "unknown outcome": { terminal: { ...win, outcome: "success" } },
  "no terminal metric": { terminal: { ...win, metric: undefined } },
  "unknown setup field": { terminal: { ...win, setup: { setState: true } } },
  "skip restart": { terminal: { ...win, requireRestartAfterOutcome: false } },
  "append and full path": { terminal: { ...win, append, fullPath: append } },
  "desktop only": { terminal: { ...win, append: { desktop: append.desktop } } },
  "touch only": { terminal: { ...win, fullPath: { mobile: append.mobile } } },
  "key on touch": { terminal: { ...win, append: { ...append, mobile: append.desktop } } },
  "landscape added": { terminal: { ...win, fullPath: { ...append, "mobile-landscape": append.mobile } } },
  "unknown input field": { terminal: { ...win, append: { ...append, mobile: [{ ...append.mobile[0], bad: 1 }] } } },
  "combined overflow": { terminal: { ...win, append: { ...append, mobile: Array(6).fill(append.mobile[0]) } } },
  "missing recovery": { terminal: { outcome: "endless" } },
  "duplicate recovery": { terminal: { outcome: "endless", recovery: { ...moment, metric: primary.metric, append } } },
  "recovery omits choice": { terminal: { outcome: "endless", recovery: { ...moment, id: "undo", metric: primary.metric, fullPath: append } } },
})) invalidCases.push([label, saved, roundArgs({ ...check, ...change })]);

it.each(invalidCases)("rejects %s before writing any field or starting the browser", async (_, before, args) => {
  const { result } = await trial(before, args);
  expect(result.ok, result.text).toBe(false);
});

it("separates primary execution, selected frames, effective gate approval and terminal evidence", async () => {
  const { plan } = expandRoundCheck(parseRoundCheck(check), DesignConstraintsSchema.parse(saved));
  const sourceRev = "c".repeat(64), artifactDigestHex = "a".repeat(64);
  const requiredViewports = baseProfile.viewports.map(v => v.id);
  const output: CandidatePlaytestToolOutput = {
    ...noBrowser, candidateSourceDigest: sourceRev, preparedSourceDigest: sourceRev, artifactDigestHex,
    requiredViewports, evaluatedViewports: requiredViewports, passedCount: 7, totalCount: 7, promotable: true,
    reviewContext: { frames: [], observedActions: requiredViewports.map(viewport => ({ viewport, passed: true,
      detail: primary.action + " • Expected on screen: " + primary.expected + " • Observed moves → 1" })) },
  };
  const receipt = (patch: Partial<CandidatePlaytestToolOutput>) => roundReceipt(plan, { ...output, ...patch });
  expect((await trial(saved, roundArgs(check), output)).result.details?.roundCheck).toMatchObject({
    execution: "executed", selectedPath: "passed", projectGate: "passed",
    moment: { status: "insufficient_evidence" }, terminal: { status: "insufficient_evidence" },
  });
  expect(receipt({ partial: true })).toMatchObject({ selectedPath: "insufficient_evidence" });
  expect(receipt({ reviewContext: { frames: [], observedActions: [] } })).toMatchObject({ execution: "declared_only" });
  expect(receipt({ reviewContext: { frames: [], observedActions: output.reviewContext!.observedActions.slice(0, 1) } }))
    .toMatchObject({ selectedPath: "insufficient_evidence" });
  const planDigestHex = sha256Hex(canonicalJson({ viewport: "desktop", path: primary.desktop,
    outcome: { operator: "eq", metric: "moves", value: 1 }, mode: moment.mode, observeMs: moment.observeMs }));
  const pair = (sourceRev: string, planDigestHex: string) => receipt({ reviewContext: { ...output.reviewContext!,
    shotComparison: { sourceRev, artifactDigestHex, replay: { source: "declared replay", action: moment.action, planDigestHex } } } });
  expect(pair(sourceRev, planDigestHex)).toMatchObject({ moment: { status: "executed" } });
  expect(pair("b".repeat(64), planDigestHex)).toMatchObject({ moment: { status: "insufficient_evidence" } });
  expect(pair(sourceRev, "b".repeat(64))).toMatchObject({ moment: { status: "insufficient_evidence" } });
  const failure = (reason: string) => receipt({ promotable: false,
    gateReasons: ['Terminal reachability failed for "cleared" on "mobile": ' + reason] });
  expect(failure("Terminal outcome or scene change occurred without real gameplay input")).toMatchObject({
    projectGate: "failed", terminal: { status: "failed", scope: "timer_auto_clear" },
  });
  expect(failure("Duplicate visible outcome dialogs detected")).toMatchObject({ terminal: { status: "failed" } });
  for (const detail of ['Reached phase "cleared" but no visible outcome dialog was rendered',
    'Clicking outcome restart button did not return to playing phase (got "menu")']) {
    expect(failure(detail)).toMatchObject({ projectGate: "failed", terminal: { status: "insufficient_evidence" } });
  }
});

it("keeps a long checkpoint path confined to the finite replay and rejects invalid merged stages atomically", async () => {
  const checkpoint = { type: "wait", checkpoint: "Lap 2", until: {
    condition: { operator: "gte", metric: "lap", value: 2 }, timeoutMs: 9500,
  } };
  const route = (step: unknown) => [step, step, step, checkpoint, step, step, step];
  const fullPath = { desktop: route(primary.desktop[0]), mobile: route(primary.mobile[0]) };
  const { after, result } = await trial(saved, roundArgs({ ...check, terminal: { ...win, fullPath } }));
  expect(result.ok, result.text).toBe(true);
  expect(after.terminalPlaytest.outcomes[0]).toMatchObject(fullPath);
  expect(after.experienceProbe).toEqual(primary);
  expect(after.actionProbes[1].desktop).toEqual(primary.desktop);
  expect((await trial(saved, roundArgs({ ...check, terminal: { ...win, append: {
    desktop: [...Array(5).fill(primary.desktop[0]), checkpoint, primary.desktop[0]], mobile: fullPath.mobile,
  } } }))).result.ok).toBe(false);
  expect((await trial(saved, roundArgs({ ...check, terminal: { outcome: "endless",
    recovery: { ...moment, id: "undo", metric: primary.metric, fullPath } } }))).result.ok).toBe(false);
});
