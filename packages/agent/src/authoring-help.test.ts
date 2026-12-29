import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  ActionProbeSchema, DesignConstraintsSchema, ExperienceProbeSchema, GameConfigSchema, GameplayRuleSchema, boundGameplayContrast,
  creatorMediaPolicy, formatExperienceProbeSchemaHint,
} from "@pressmake/protocol";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool } from "./host-tools.js";
import { playtestFeedback, playtestHelp } from "./authoring-help.js";
import { createStage1WorkspaceTools } from "./tools.js";

const help = { action: "describe_action", tool: "pressmake_verify", targetAction: "playtest_candidate" };
const action = "playtest_candidate";

it.each(["phaser-2d", "three-3d"])("shows optional directions and real %s bindings only on demand", async engineId => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "tuning-help-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const ctx = { workspaceDir, ops, engineId, mode: "execute" as const, toolSurface: "unified" as const };
    const lookup = { action: "describe_action", tool: "pressmake_tuning", targetAction: "update" };
    const describe = await executeUnifiedHostTool(ctx, "pressmake_context", lookup);
    const { example, configExample, usage } = JSON.parse(describe.text);
    expect(await ops.listFiles()).toEqual([]);
    expect(JSON.stringify(buildCodexDynamicToolSpecs(ctx))).not.toContain("liveFeel");
    expect((await executeUnifiedHostTool({ ...ctx, mode: "plan" }, "pressmake_context", lookup)).ok).toBe(false);
    expect((await executeUnifiedHostTool({ ...ctx, engineId: "godot-4" }, "pressmake_context", lookup)).text)
      .not.toContain("liveFeel");
    expect(GameConfigSchema.parse(configExample)).toMatchObject({ specs: [
      { liveFeel: { axis: "impact", higher: "more" } }, { liveFeel: { axis: "pace", higher: "less" } },
    ] });
    const legacy = createStage1WorkspaceTools(workspaceDir, undefined, { engineId }).find(t => t.name === "get_stage_context")!;
    const file = "src/config.json";
    const checkHints = async (config: unknown) => {
      await ops.writeText(file, JSON.stringify(config));
      const current = await executeUnifiedHostTool(ctx, "pressmake_context", { action: "stage_context" });
      const other = await legacy.execute("lookup", {}, undefined, undefined, {} as never);
      const hint = JSON.parse(current.text).tuningHint;
      expect(JSON.parse((other.content[0] as { text: string }).text).tuningHint).toEqual(hint);
      return hint;
    };
    const number = { key: "abc", label: "A", category: "feel", type: "number", min: 2, max: 8, step: 1, defaultValue: 4 };
    const plain = { schemaVersion: 1, values: { abc: 4 }, specs: [number] };
    const hint = await checkHints(plain);
    for (const word of ["tuningKeys", "screenBounds", "onLiveTuningPatch", "getTuning",
      engineId === "three-3d" ? "object3d:mesh" : "getObjects()"]) {
      expect(usage).toContain(word);
      expect(hint).toContain(word);
    }
    expect(hint).toContain("without liveFeel");
    expect(await checkHints({ ...plain, specs: [{ ...number, min: 4, max: 4 }] })).toContain("If useful");
    await checkHints({ ...configExample, specs: [...configExample.specs, number], values: { ...configExample.values, abc: 4 } });
    const focused = async (configKey: string) => JSON.parse((await executeUnifiedHostTool(
      ctx, "pressmake_context", { action: "stage_context", focus: { configKey } },
    )).text).tuningHint;
    expect(await focused("abc")).toContain("without liveFeel");
    expect(await focused("kick")).toBeUndefined();
    expect(await focused("unknown")).toBeUndefined();
    expect(await checkHints(configExample)).toBeUndefined();
    expect((await executeUnifiedHostTool(ctx, "pressmake_tuning", example)).ok).toBe(true);
    expect(JSON.parse(await ops.readText(file))).toEqual({
      ...configExample, values: { ...configExample.values, ...example.patch },
    });
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("exposes a runnable check on demand without expanding the catalog or writing during discovery", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "check-help-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const playtestCandidate = vi.fn(async () => ({
      ok: true, promotable: false, passedCount: 0, totalCount: 0, summary: "test callback",
      failedAssertions: [], consoleErrors: [], screenshotDataUrls: [],
    }));
    const ctx = { workspaceDir, ops, mode: "execute" as const, engineId: "phaser-2d", toolSurface: "unified" as const,
      callbacks: { playtestCandidate } };
    const describe = await executeUnifiedHostTool(ctx, "pressmake_context", help);
    const { example, usage } = JSON.parse(describe.text);
    const round = JSON.parse(example.roundCheck);
    expect(round.terminal.outcome).toBe("win");
    expect(usage).toContain("fullPath");
    expect(usage).toContain("endless");
    const verify = buildCodexDynamicToolSpecs(ctx).find(t => t.name === help.tool);
    const transport = JSON.stringify(verify);
    expect(transport).toContain("roundCheck");
    expect(transport).not.toContain(round.moment.id);
    expect(transport).not.toContain("fullPath");
    // Byte budgets from the original single-callback projection and first-create hint.
    expect(Buffer.byteLength(transport)).toBeLessThanOrEqual(1886);
    const host = await readFile(new URL("../../studio-host/src/host/turn-helpers/agent-turn.ts", import.meta.url), "utf8");
    const hint = host.split("\n").find(line => line.includes("playtest_candidate") && line.includes("roundCheck"));
    expect(Buffer.byteLength(JSON.parse(hint!.trim().slice(0, -1)))).toBeLessThanOrEqual(168);
    expect(usage).toContain("omit-first");
    expect(usage).toContain("success-only waits");
    for (const limit of ["1–6", "0–1500", "100–5000", "100–12000", "After release", "multiTap"])
      expect(usage).toContain(limit);
    expect(JSON.stringify(buildCodexDynamicToolSpecs(ctx))).not.toContain("success-only waits");
    expect((await executeUnifiedHostTool({ ...ctx, mode: "plan" }, "pressmake_context", help)).ok).toBe(false);
    expect((await executeUnifiedHostTool({ ...ctx, callbacks: {} }, "pressmake_context", help)).ok).toBe(false);
    expect(playtestCandidate).not.toHaveBeenCalled();
    const selection = JSON.parse(example.gameplayCheck);
    const primary = ExperienceProbeSchema.parse(selection.experienceProbe);
    const rule = GameplayRuleSchema.parse(selection.gameplayRule);
    expect(rule.kind).toBe("contrast");
    const design = DesignConstraintsSchema.parse({
      schemaVersion: 1, gameTitle: "Test", engineId: ctx.engineId, creatorRequest: "Left selects red, right selects blue.",
      coreLoop: "Choose", coreFantasy: "Color", keyChoices: ["left", "right"], lockedRules: [],
      visualDirection: { palette: [], camera: "fixed", readabilityHierarchy: ["buttons"], uiSafeZones: "center" },
      audioDirection: { mood: "silent" },
    });
    const file = "design-constraints.json";
    const initial = JSON.stringify(design);
    await ops.writeText(file, initial);
    const submit = (args: Record<string, unknown>) => executeUnifiedHostTool(ctx, help.tool, { action, ...args });
    const bad = { desktop: [{ type: "key", key: "KeyA", durationMs: 120 }], mobile: [{ type: "tap", x: 0.2, y: 0.9 }] };
    const malformed = await submit({ gameplayCheck: JSON.stringify({
      experienceProbe: { ...bad, expected: "chosen" }, gameplayRule: { ...rule, alternative: bad },
    }) });
    expect(malformed.ok).toBe(false);
    for (const item of ["experienceProbe.action", "desktop.0.code", "mobile.0.at", "gameplayRule.alternative", "holdMs"])
      expect(malformed.text).toContain(item);
    expect(malformed.text).not.toContain("unionErrors");
    expect(malformed.text.length).toBeLessThan(420);
    expect((await submit({ ...example, viewports: ["desktop"] })).text).toContain("Omit gameplayCheck");
    expect((await submit({ gameplayCheck: selection })).text).toContain("one JSON string");
    expect((await submit({ gameplayCheck: "{broken" })).text).toContain("one JSON string");
    expect(await ops.readText(file)).toBe(initial);
    expect(playtestCandidate).not.toHaveBeenCalled();

    const detail = { id: "move", action: primary.action, expected: primary.expected, desktop: primary.desktop, observeMs: 5001 };
    expect(ActionProbeSchema.safeParse({ ...detail, observeMs: 5000 }).success).toBe(true);
    expect(ActionProbeSchema.safeParse(detail).success).toBe(false);
    const invalid = JSON.stringify({ ...design, actionProbes: [detail] });
    await ops.writeText(file, invalid);
    const windowError = await submit(example);
    expect(windowError.ok).toBe(false);
    expect(windowError.text).toContain("actionProbes[0].observeMs");
    expect(windowError.text).toContain("Keep game timing");
    expect(await ops.readText(file)).toBe(invalid);
    expect(playtestCandidate).not.toHaveBeenCalled();
    await ops.writeText(file, initial);
    const tooLong = { ...primary, desktop: [{ type: "key", code: "ArrowLeft", holdMs: 3000 }] };
    const overrun = await submit({ gameplayCheck: JSON.stringify({ ...selection, experienceProbe: tooLong }) });
    expect(overrun.text).toContain("1500");
    const held = JSON.parse(usage.split("Conditional touch example ")[1].split(". A key takes")[0]);
    const wait = JSON.parse(usage.slice(usage.indexOf('{"type":"wait"')));
    expect(ExperienceProbeSchema.safeParse({ ...primary, mobile: [held, wait] }).success).toBe(true);
    const invalidSteps = await submit({ gameplayCheck: JSON.stringify({
      experienceProbe: { ...primary,
        desktop: [{ type: "key", code: "KeyA", until: { ...held.until, timeoutMs: 5001 } }],
        mobile: [{ type: "tap", at: { target: "pad" }, until: held.until }] },
      gameplayRule: { ...rule, alternative: { ...selection.gameplayRule.alternative,
        desktop: Array(7).fill(primary.desktop[0]) } },
    }) });
    expect(invalidSteps.ok).toBe(false);
    for (const fragment of ["desktop.0.until.timeoutMs", "mobile.0", "gameplayRule.alternative.desktop",
      "1–6", "1500", "5000", "12000", "tap takes at", "multiTap", "After release"]) {
      expect(invalidSteps.text).toContain(fragment);
    }
    expect(playtestCandidate).not.toHaveBeenCalled();
    expect(await ops.readText(file)).toBe(initial);
    expect((await submit(example)).ok).toBe(true);
    expect(playtestCandidate).toHaveBeenCalledTimes(1);
    const saved = DesignConstraintsSchema.parse(JSON.parse(await ops.readText(file)));
    expect(saved.experienceProbe).toEqual(primary);
    expect(boundGameplayContrast(saved)).toMatchObject(selection.gameplayRule.alternative);
    expect(saved.actionProbes).toMatchObject([round.moment]);
    expect(saved.terminalPlaytest).toMatchObject({ kind: "finite", requireRestartAfterOutcome: true,
      outcomes: [{ outcome: "cleared", desktop: [...primary.desktop, ...round.terminal.append.desktop],
        mobile: [...primary.mobile, ...round.terminal.append.mobile] }] });
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("retains long waits on the main path and keeps independent alternatives free of success-only waits", () => {
  const { usage, example } = playtestHelp();
  const { experienceProbe, gameplayRule } = JSON.parse(example.gameplayCheck);
  const wait = JSON.parse(usage.slice(usage.indexOf('{"type":"wait"')));
  const primary = ExperienceProbeSchema.parse({ ...experienceProbe,
    desktop: [...experienceProbe.desktop, wait], mobile: [...experienceProbe.mobile, wait] });
  const other = boundGameplayContrast({ experienceProbe: primary, gameplayRule, creatorRequest: gameplayRule.quote });
  expect(other?.mobile).toEqual(gameplayRule.alternative.mobile);
  expect(other?.desktop).toEqual(gameplayRule.alternative.desktop);
  const failures = ["Replay 1 locked regression probe(s): Replay condition timed out after 11150 ms"];
  expect(playtestFeedback("failed", failures)).toMatchObject({ summary: expect.stringContaining("alternative"), failedAssertions: failures });
  const errors = ["action", "expected"].map(field =>
    "SCHEMA_INVALID (design-constraints.json): Required — " + formatExperienceProbeSchemaHint(["experienceProbe", field]));
  const output = playtestFeedback("Candidate validation failed: " + errors.join("; "), errors);
  expect(output.summary.match(/Minimal experienceProbe/g)).toHaveLength(1);
  expect(output.failedAssertions).toEqual([expect.stringContaining("experienceProbe.action"), expect.stringContaining("experienceProbe.expected")]);
});

it("scopes runtime signatures to Three and follows the same audio policy in both stage readers", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "runtime-help-"));
  try {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    for (const engineId of ["three-3d", "phaser-2d"]) {
      for (const silent of [true, false]) {
        const stage = { engineId, mediaPolicy: creatorMediaPolicy(silent ? "No audio, no sound effects" : "Use sound effects") };
        const ctx = { workspaceDir, ops, mode: "execute" as const, toolSurface: "unified" as const, ...stage };
        const current = await executeUnifiedHostTool(ctx, "pressmake_context", { action: "stage_context" });
        const legacy = createStage1WorkspaceTools(workspaceDir, undefined, stage).find(t => t.name === "get_stage_context")!;
        const other = await legacy.execute("lookup", {}, undefined, undefined, {} as never);
        const reference = JSON.parse(current.text).runtimeApi;
        expect(JSON.parse((other.content[0] as { text: string }).text).runtimeApi).toEqual(reference);
        if (engineId !== "three-3d") expect(reference).toBeUndefined();
        else {
          expect(reference).toContain("selfManagedWorld: true");
          expect(reference).toContain("ctx.camera");
          expect(reference).toContain("onFixedStep");
          expect(reference).toContain("#btn-hud-restart");
          expect(reference).toContain("after start and on resize");
          expect(reference).toContain("getBoundingClientRect()");
          expect(reference).toContain("uiSurface replaces the default HUD");
          expect(reference).toContain("data-pm-hud");
          expect(reference).toContain('audioMode: "silent"');
          expect(reference).toContain("Voxa Play hasAudio");
          expect(reference).toContain("Never fabricate");
          expect(reference.includes("#btn-mute")).toBe(!silent);
          expect(reference.includes("triggerAudioEvent")).toBe(!silent);
        }
      }
    }
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});
