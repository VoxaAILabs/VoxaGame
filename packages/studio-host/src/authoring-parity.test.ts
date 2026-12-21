import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listAvailableSkills, resolveInvokedSkills } from "@pressmake/core";
import { AUTHORING_PARITY_CASES } from "@pressmake/core/test-fixtures";
import { buildVisualCriticContext, composeAuthorContext, shouldAdoptRefinedCandidate } from "@pressmake/core/authoring";
import { cloudHostCapabilities, desktopHostCapabilities, type ProjectMeta } from "@pressmake/protocol";
import { shouldAdoptRefinedCandidate as hostAdoption } from "./director/creation-job.js";
import {
  VISUAL_CRITIC_DIMENSIONS, VISUAL_CRITIC_PAIRWISE_SYSTEM_PROMPT, VISUAL_CRITIC_RUBRIC_SYSTEM_PROMPT,
} from "./verification/visual-critic.js";

describe("desktop authoring compatibility", () => {
  it.each(AUTHORING_PARITY_CASES)("$genre / $language matches staged skills and shared review", async sample => {
    const project: ProjectMeta = {
      engineId: sample.engine, skeletonId: sample.skeleton, name: "Parity", projectId: "test",
      createdAt: "2026-01-01T00:00:00.000Z", servingProfile: "standard-static",
    };
    const skills = await listAvailableSkills({
      studioSkillsDir: fileURLToPath(new URL("../../agent/skills", import.meta.url)),
      engineSkillsDir: fileURLToPath(new URL("../../engines/" + sample.engine + "/skills", import.meta.url)),
      engineId: sample.engine,
    });
    const snapshots = [];
    for (const phase of ["create", "edit"] as const) {
      const input = {
        brief: sample.brief, engine: sample.engine, skeleton: sample.skeleton,
        phase, ...(phase === "edit" ? { edit: sample.edit } : {}),
        locks: [{ id: "rule", category: "rule" as const, lockedAtRevision: 1, statement: "Preserve the reset" }],
        artDirection: { stylePrompt: "Graphite", paletteHex: ["#113355", "#DDDDDD"], cameraStyle: "Wide" },
        mediaPolicy: { version: 1 as const, rules: [{ effect: "deny" as const, origin: "settings" as const,
          source: "image" as const, evidence: "No generated images" }] },
      };
      const cloud = composeAuthorContext({ ...input, capabilities: cloudHostCapabilities() }, "cloud");
      const staged = resolveInvokedSkills([input.brief, input.edit].filter(Boolean).join("\n"), skills, project, { turnKind: phase });
      expect(staged.promptMeta.skills.map(s => s.slug)).toEqual(cloud.skillIds);
      for (const toolSurface of ["legacy", "unified"] as const) {
        const desktop = composeAuthorContext({ ...input, capabilities: desktopHostCapabilities(), toolSurface }, "desktop");
        expect(desktop.system).toContain(toolSurface === "legacy" ? "pressmake_playtest_candidate" : "pressmake_verify");
        expect(desktop.context).toEqual(cloud.context);
        expect(desktop.context).toContain("Graphite");
        expect(desktop.context).toContain("Preserve the reset");
        expect(desktop.context).toContain("prohibited for: image");
        if (sample.engine === "three-3d") expect(desktop.context).toContain("LookSpec:");
        expect(desktop.skillIds).toEqual(cloud.skillIds);
        expect(desktop.policyDigest).toBe(cloud.policyDigest);
      }
      snapshots.push([phase, cloud.skillIds.join(" "), createHash("sha256").update(cloud.context).digest("hex")]);
    }
    expect(snapshots).toMatchSnapshot();
  });

  it("uses the same rubric, blind comparison and adoption implementation as the host", () => {
    const critic = buildVisualCriticContext();
    expect(critic.system).toBe(VISUAL_CRITIC_RUBRIC_SYSTEM_PROMPT);
    expect(critic.pairwiseSystem).toBe(VISUAL_CRITIC_PAIRWISE_SYSTEM_PROMPT);
    expect(critic.dimensions).toEqual(VISUAL_CRITIC_DIMENSIONS);
    expect(hostAdoption).toBe(shouldAdoptRefinedCandidate);
  });
});
