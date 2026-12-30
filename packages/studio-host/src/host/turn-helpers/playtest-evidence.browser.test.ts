import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { StudioHost } from "../../host.js";
import type { StudioHostOpsContext } from "../types.js";

it("verifies an opted-in four-stage game through the real tool, build, host and Chromium on all three profiles", async () => {
  const { executeUnifiedHostTool } = await import(new URL("../../../../agent/src/host-tools.ts", import.meta.url).href);
  const workspaceDir = await mkdtemp(join(tmpdir(), "pm-round-proof-"));
  const runner = new PlaywrightPlaytestRunner({ headless: true });
  const host = new StudioHost({ playtest: runner });
  try {
    await host.createProject({ targetDir: workspaceDir, name: "Four jumps", engineId: "three-3d",
      skeletonId: "blank", autoBootstrapV1: false });
    const session = (host as unknown as { opsCtx: StudioHostOpsContext }).opsCtx.requireProject();
    const policy = session.ledger.getProjectPolicy(session.project.projectId)!;
    const viewports = [...policy.profile.viewports.filter(v => v.id !== "mobile-landscape"),
      { id: "mobile-landscape" as const, width: 844, height: 390, hasTouch: true, isMobile: true }];
    vi.spyOn(session.ledger, "getProjectPolicy").mockReturnValue({ ...policy, profile: { ...policy.profile, viewports } });
    const entry = join(workspaceDir, "src/main.ts");
    const source = (await readFile(entry, "utf8")).replace('requestedBackend: "auto"', 'requestedBackend: "webgl2"')
      .replace('ctx.pushEvent("score");', 'ctx.pushEvent("score"); if (score === 4) ctx.setPhase("cleared", { title: "Complete" });');
    await writeFile(entry, source);
    const tap = { type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 80 };
    const key = { type: "key", code: "Space", holdMs: 80 };
    const route = (step: typeof tap | typeof key) => [...[1, 2, 3].flatMap(value => [
      step, { type: "wait", checkpoint: "Jump " + value,
        until: { condition: { operator: "eq", metric: "score", value }, timeoutMs: 5000 } },
    ]), step];
    const experienceProbe = { action: "Jump", expected: "The ring expands", metric: { name: "score", equals: 1 },
      desktop: [key], mobile: [tap], "mobile-landscape": [tap] };
    const result = await executeUnifiedHostTool({
      workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute", toolSurface: "unified",
      baseSourceRev: "d".repeat(64), baseRevision: 1, callbacks: {
        playtestCandidate: () => host.playtestCandidateWorkspace({ candidateWorkspaceDir: workspaceDir, seed: 73 }),
      },
    }, "pressmake_verify", {
      action: "playtest_candidate", gameplayCheck: JSON.stringify({ gameplayRule: { kind: "open" }, experienceProbe }),
      roundCheck: JSON.stringify({ path: "primary", moment: { id: "jump", action: "Jump", expected: "The ring expands" },
        terminal: { outcome: "win", action: "Jump four times", expected: "The result appears",
          metric: { name: "score", equals: 4 }, fullPath: { desktop: route(key), mobile: route(tap), "mobile-landscape": route(tap) } } }),
    });
    expect(result.ok, result.text).toBe(true);
    expect(result.details.roundCheck, result.text).toMatchObject({ selectedPath: "passed", projectGate: "passed",
      terminal: { status: "verified", scope: "start_to_win" } });
    const proof = result.details.reviewContext.terminalEvidence;
    expect(proof.seed).toBe(73);
    expect(proof.runs).toHaveLength(3);
    for (const run of proof.runs) {
      expect(run.postRestartReplay.inputs).toHaveLength(4);
      expect(run.idleComparedTicks).toBeGreaterThanOrEqual(Math.max(run.transitionTick, run.postRestartReplay.endTick));
      console.info("Verified terminal", run.viewportId, run.transitionTick, run.postRestartReplay.endTick, run.idleComparedTicks);
    }
  } finally {
    await host.closeProject();
    await rm(workspaceDir, { recursive: true, force: true });
  }
}, 180_000);
