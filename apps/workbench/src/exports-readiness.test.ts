import { describe, expect, it } from "vitest";
import type { CloudStageGuardBlocked } from "./cloud-publish/cloud-publish-panel.js";
import { resolveExportReadiness } from "./exports.js";

const blank: CloudStageGuardBlocked = {
  kind: "blocked", reason: "blank_project", tone: "info", revision: null,
  title: "Create a playable version first", description: "Describe your game.",
};

describe("playable export readiness", () => {
  it("blocks a blank project even if a stale preview is mounted", () => {
    expect(resolveExportReadiness(blank, 0).kind).toBe("blocked");
    expect(resolveExportReadiness(blank, 4).kind).toBe("blocked");
  });

  it.each([
    ["preset_demo", "verify-v1", 0],
    ["dirty_draft", "save-and-publish", 0],
    ["dirty_draft", "save-and-publish", 2],
  ] as const)("prepares %s with %s at v%i", (reason, id, revision) => {
    const guard = { ...blank, reason, action: { id, label: "Prepare" } };
    expect(resolveExportReadiness(guard, revision)).toEqual({ kind: "prepare", action: id, guard });
  });

  it("requires a real bootstrap action and preserves local export for a supported revision", () => {
    expect(resolveExportReadiness({ ...blank, reason: "preset_demo" }, 0).kind).toBe("blocked");
    expect(resolveExportReadiness({ ...blank, reason: "unsupported_engine", revision: 2 }, 2).kind).toBe("ready");
    expect(resolveExportReadiness({ kind: "ready", target: {
      projectId: "p", projectSessionId: "s", projectName: "Demo", engineId: "phaser-2d", revision: 1,
    } }, 1).kind).toBe("ready");
  });
});
