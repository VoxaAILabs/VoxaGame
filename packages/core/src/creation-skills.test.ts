import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { CodingSkill, ProjectMeta } from "@pressmake/protocol";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";
import { buildSystemPrompt } from "./prompt-budget.js";

// Exercise the real staging boundary without depending on a model, a user's
// skill directories, or an agent package build in the core dependency graph.
interface SkillStage {
  root: string;
  cleanup(): Promise<void>;
}
async function stage(skills: readonly CodingSkill[]): Promise<SkillStage> {
  const url = new URL("../../agent/src/coding-skills.ts", import.meta.url);
  const { stageCodingSkills } = await import(url.href);
  return stageCodingSkills(skills);
}

it.each(["three-3d", "phaser-2d"])("keeps %s automatic, named and engine-only guidance available in isolated copies", async engineId => {
  const engine = fileURLToPath(new URL(`../../engines/${engineId}/`, import.meta.url));
  const slug = engineId === "three-3d" ? "three-3d-creator" : "phaser-2d";
  const brief = "移动端触控操作，暖白底和橙红，不用 AI 素材。";
  const sizes: number[] = [];
  for (const arm of ["automatic", "named", "essential"]) {
    const workspaceDir = await mkdtemp(path.join(tmpdir(), "skill-comparison-"));
    try {
      await cp(path.join(engine, "templates/blank"), workspaceDir, { recursive: true });
      const project: ProjectMeta = { projectId: arm, name: "Sketch", engineId, skeletonId: "blank",
        servingProfile: "standard-static", createdAt: "2026-12-01T00:00:00.000Z" };
      const prompt = brief + (arm === "named" ? " $game-ui-frontend" : "");
      const skills = (await listAvailableSkills({
        engineId, workspaceDir, engineSkillsDir: path.join(engine, "skills"),
        studioSkillsDir: fileURLToPath(new URL("../../agent/skills/", import.meta.url)),
      })).filter(s => arm !== "essential" || s.scope === "engine" || s.slug === "game-studio");
      const result = resolveInvokedSkills(prompt, skills, project);
      const system = buildSystemPrompt(project, "", [result.block], { creatorRequests: [prompt] });
      sizes.push(Buffer.byteLength(system));
      expect(system).toContain("pressmake_verify");
      expect(system).toContain("AI generation is prohibited");
      expect(system).not.toMatch(/generate_image|generate_3d_model/);
      expect(result.promptMeta.truncated).toBe(false);
      const staged = await stage(skills);
      try {
        for (const key of [slug, "game-studio"]) {
          const file = key + "/SKILL.md";
          expect(system).toContain(file);
          expect(await readFile(path.join(staged.root, file), "utf8")).toContain(skills.find(s => s.slug === key)!.body);
        }
        if (arm === "essential") {
          expect(system).not.toContain("$game-ui-frontend");
          continue;
        }
        const ui = skills.find(s => s.slug === "game-ui-frontend")!;
        expect(system.includes(ui.body)).toBe(arm === "named");
        const ref = ui.references!.find(r => r.slug === "mobile-control-matrix")!;
        const refPath = ui.slug + "/references/" + ref.slug + ".md";
        expect(system).toContain(refPath);
        expect(await readFile(path.join(staged.root, refPath), "utf8")).toBe(ref.body);
        for (const turnKind of ["edit", "repair", "create"] as const) {
          const next = resolveInvokedSkills(prompt, skills, project, { turnKind });
          expect(next.fingerprint).toBe(result.fingerprint);
          expect(next.block).toContain(slug + "/SKILL.md");
          expect(next.block.includes(ui.body)).toBe(arm === "named");
        }
      } finally {
        await staged.cleanup();
      }
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  }
  expect(sizes[0]).toBeLessThan(sizes[1]!);
  expect(sizes[2]).toBeLessThan(sizes[0]!);
});
