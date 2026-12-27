import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildCodexDynamicToolSpecs, executeUnifiedHostTool } from "@pressmake/agent";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { createDeterministicStudioSession, StudioHost } from "@pressmake/studio-host";
import { makePassingPlaytest } from "../../../../packages/studio-host/src/session/handoff-playtest.fixture.js";

const idea = "我想用路灯投下的影子折纸，慢慢玩就好。";
const patch = {
  coreLoop: "移动灯光，让折痕在遮挡处显现，再挑一块阴影。",
  playDirection: {
    aim: "发现纸张藏起来的形状", chosen: "用灯位改变阴影来找折痕", over: "拖纸角沿虚线描边",
    keep: "松手后纸面回弹一次", keyFrame: "路灯在画面左上，纸角抬起露出下层的蓝线",
    implementation: { simulation: "固定步更新灯位和折痕", presentation: "沿折线偏移纸角", reset: "清空折痕并归位路灯" },
  },
};

it.each([true, false])("passes an actionable first request and saves a revision with direction=%s", async declare => {
  const root = await mkdtemp(join(tmpdir(), "first-direction-"));
  const projectDir = join(root, "game");
  const turns: string[] = [];
  const runner = makePassingPlaytest();
  const host = new StudioHost({
    playtest: { ...runner, async run(input) {
      return { ...await runner.run(input), ...(input.profile.experienceProbe ? { experienceProbe: input.profile.experienceProbe } : {}) };
    } },
    prepareTelemetryDir: root, mediaJobsDbPath: join(root, "media.sqlite"),
    codingSessionFactory: ({ initialSnapshot, project }) => {
      const author = createDeterministicStudioSession(initialSnapshot);
      return { ...author, async run(req) {
        turns.push(req.userPrompt);
        const ctx = { mode: "execute" as const, engineId: project.engineId, workspaceDir: req.workspaceDir,
          ops: createRestrictedWorkspaceOps(req.workspaceDir), toolSurface: "unified" as const };
        const file = "design-constraints.json";
        const read = async () => JSON.parse(await ctx.ops.readText(file));
        const before = await read();
        if (turns.length === 1 && declare) {
          expect(req.creatorMessage).toBe(idea);
          expect(req.userPrompt).toContain('pressmake_tuning with action "record_direction"');
          const specs = buildCodexDynamicToolSpecs(ctx);
          expect(specs.find(s => s.name === "pressmake_tuning")?.inputSchema)
            .toMatchObject({ properties: { action: { enum: ["update", "record_direction"] } } });
          const call = { action: "record_direction", patch };
          const denied = await executeUnifiedHostTool({ ...ctx, mode: "plan" }, "pressmake_tuning", call);
          expect(denied.ok).toBe(false);
          for (const invalid of [{...patch, lockedRules: []}, {playDirection: {keyFrame: " "}},
            {...patch, creatorRequest: "rewrite"}, {...patch, directorSpecApproved: true}]) {
            expect((await executeUnifiedHostTool(ctx, "pressmake_tuning", { ...call, patch: invalid })).ok).toBe(false);
          }
          expect(await read()).toEqual(before);
          const saved = await executeUnifiedHostTool(ctx, "pressmake_tuning", call);
          expect(saved.ok, saved.text).toBe(true);
          expect(await read()).toEqual({ ...before, ...patch });
          const stage = await executeUnifiedHostTool(ctx, "pressmake_context", { action: "stage_context" });
          expect(JSON.parse(stage.text).constraints).toMatchObject(patch);
        } else if (turns.length === 2 && declare) {
          expect(before).toMatchObject(patch);
          const update = await executeUnifiedHostTool(ctx, "pressmake_tuning", { action: "record_direction",
            patch: { playDirection: { implementation: { presentation: "纸角露出淡紫线" } } } });
          expect(update.ok, update.text).toBe(true);
        }
        // Implementation writes follow the optional decision in the very same author request.
        await ctx.ops.updateJsonFile(file, data => ({ ...data as object, experienceProbe: {
          action: "Move light", expected: "Light shifts", desktop: [{ type: "key", code: "ArrowRight", holdMs: 260 }],
          mobile: [{ type: "tap", at: { x: 0.7, y: 0.5 }, holdMs: 200 }],
        } }));
        const main = await ctx.ops.readText("src/main.ts");
        await ctx.ops.writeText("src/main.ts", main.replaceAll("Blank Phaser 2D Project", "Paper light") +
          "\ndocument.title = " + JSON.stringify(turns.length === 1 ? "Paper light" : "Soft light") + ";\n");
        return author.run(req);
      } };
    },
  });
  try {
    const created = await host.createProject({ targetDir: projectDir, name: "Paper", engineId: "phaser-2d",
      skeletonId: "blank", autoBootstrapV1: false, initialPrompt: idea });
    const submit = async (prompt: string) => {
      const { pointers, projectSessionId } = await host.getProjectState();
      const result = await host.submitAgentTurn({ projectId: created.project.projectId, projectSessionId, prompt,
        expectedRevision: pointers.previewRev ?? 0, expectedCasVersion: pointers.casVersion,
        maxAiRepairRounds: 0, depthMode: "fast-prototype" });
      expect(result.committed, result.errorMessage).toBe(true);
    };
    await submit(idea);
    expect(turns).toHaveLength(1);
    await host.closeProject();
    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    expect(reopened.constraints?.creatorRequest).toBe(idea);
    if (declare) {
      expect(reopened.constraints).toMatchObject(patch);
      await submit("把线的颜色换成淡紫色");
      expect(turns).toHaveLength(2);
      expect(turns[1]).toContain(patch.playDirection.keep);
      expect(turns[1]).not.toContain("Before writing implementation");
      const after = (await host.getProjectState()).constraints!;
      expect(after).toMatchObject({ creatorRequest: idea, coreLoop: patch.coreLoop,
        playDirection: { ...patch.playDirection, implementation: { ...patch.playDirection.implementation, presentation: "纸角露出淡紫线" } } });
      expect(after.lockedRules).toEqual(reopened.constraints?.lockedRules);
      expect(after.directorSpecApproved).toEqual(reopened.constraints?.directorSpecApproved);
    } else expect(reopened.constraints?.playDirection).toBeUndefined();
  } finally {
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
