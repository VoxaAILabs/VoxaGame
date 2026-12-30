import { describe, expect, it, vi } from "vitest";
import type { StudioProjectSnapshot } from "../types.js";
import { createResumeProjectController } from "./resume-project.js";

function setup() {
  const snap = {
    project: { projectId: "a" }, projectSessionId: "a1", workspaceDir: "/games/a",
  } as StudioProjectSnapshot;
  const state = { snapshot: snap, projectSwitching: false, writing: false, nav: 0, switches: 0 };
  const desktop = {
    getProjectState: vi.fn(async () => snap),
    getHostStatus: vi.fn<() => Promise<Record<string, unknown>>>(async () => ({ hasActiveProject: false })),
  };
  const resume = vi.fn();
  const open = vi.fn(async () => {});
  const run = createResumeProjectController({
    desktop, projectState: state, resume, open,
    shell: { getSurfaceNavGen: () => state.nav, isAnyWriteRunning: () => state.writing },
    getSwitchGen: () => state.switches,
    normalizePath: dir => dir.replace(/\/+$/, ""),
  });
  return { ...desktop, state, snap, resume, open, run: () => run(snap.workspaceDir) };
}

describe("same-project resume verification", () => {
  it("coalesces per navigation and does not let an old read release a newer one", async () => {
    const h = setup();
    let resolve!: (snap: StudioProjectSnapshot) => void;
    h.getProjectState.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    let finish!: (snap: StudioProjectSnapshot) => void;
    h.getProjectState.mockReturnValueOnce(new Promise(done => { finish = done; }));
    const first = h.run();
    expect(h.run()).toBe(first);
    h.state.nav++;
    const second = h.run();
    resolve(h.snap);
    await first;
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.run()).toBe(second);
    finish({ ...h.snap, workspaceDir: "/games/a/" });
    await second;
    expect(h.getProjectState).toHaveBeenCalledTimes(2);
    expect(h.resume).toHaveBeenCalledOnce();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.getHostStatus).not.toHaveBeenCalled();
  });

  it.each([
    { projectSessionId: "a2" },
    { project: { projectId: "b" } },
    { workspaceDir: "/games/b" },
  ])("leaves a mismatched live project alone (%j)", async change => {
    const h = setup();
    h.getProjectState.mockResolvedValue({ ...h.snap, ...change } as StudioProjectSnapshot);
    await h.run();
    expect(h.getHostStatus).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.state.snapshot).toBe(h.snap);
  });

  it.each([true, undefined, null, 0, "false", "rejected"])(
    "requires an explicit empty host after a failed read (%j)", async status => {
      const h = setup();
      h.getProjectState.mockRejectedValue(new Error("Disconnected"));
      if (status === "rejected") h.getHostStatus.mockRejectedValue(new Error("Unavailable"));
      else h.getHostStatus.mockResolvedValue({ hasActiveProject: status });
      await h.run();
      expect(h.getHostStatus).toHaveBeenCalledOnce();
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.open).not.toHaveBeenCalled();
      expect(h.state.snapshot).toBe(h.snap);
    },
  );

  it.each([
    { nav: 1 }, { switches: 1 }, { writing: true }, { projectSwitching: true },
    { snapshot: { projectSessionId: "a2" } },
    { snapshot: { projectSessionId: "a1", project: { projectId: "b" }, workspaceDir: "/games/a" } },
    { snapshot: { projectSessionId: "a1", project: { projectId: "a" }, workspaceDir: "/games/b" } },
  ])("rechecks ownership after the empty-host read (%j)", async change => {
    const h = setup();
    h.getProjectState.mockRejectedValue(new Error("No project"));
    h.getHostStatus.mockImplementation(async () => {
      Object.assign(h.state, change);
      return { hasActiveProject: false };
    });
    await h.run();
    expect(h.getHostStatus).toHaveBeenCalledOnce();
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });

  it("never initiates recovery from a click during a write even if the write has since settled", async () => {
    const h = setup();
    h.state.writing = true;
    h.getProjectState.mockRejectedValue(new Error("Lost worker"));
    const pending = h.run();
    h.state.writing = false;
    await pending;
    expect(h.getHostStatus).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
  });
});
