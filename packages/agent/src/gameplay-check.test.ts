import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  buildPlaytestProfileWithDesignProbes, createGameplayGuard, createRestrictedWorkspaceOps,
  LocalCasStore, LockedRuleViolationError, verifyDesignConstraintsPreserved,
} from "@pressmake/core";
import {
  DesignConstraintsSchema, ExperienceProbeSchema, boundGameplayContrast, gameplayContrastProbe, summarizeGameplayRule,
  type DesignConstraints, type GameplayRule, type PlaytestEvidence, type PlaytestProfile,
} from "@pressmake/protocol";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool } from "./host-tools.js";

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
