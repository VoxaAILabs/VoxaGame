import type { WorkbenchShell } from "../app-context.js";
import type { WorkbenchState } from "../state.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";

interface ResumeProjectOptions {
  desktop: Pick<PressMakeDesktopBridge, "getProjectState" | "getHostStatus">;
  shell: Pick<WorkbenchShell, "getSurfaceNavGen" | "isAnyWriteRunning">;
  projectState: Pick<WorkbenchState["project"], "snapshot" | "projectSwitching">;
  getSwitchGen(): number;
  normalizePath(dir: string): string;
  resume(): void;
  open(projectDir: string, opts?: { acceptReplacement(snap: StudioProjectSnapshot): boolean }): Promise<void>;
}

export function createResumeProjectController({
  desktop, shell, projectState, getSwitchGen, normalizePath, resume, open,
}: ResumeProjectOptions) {
  let pending: { key: string; promise: Promise<void> } | undefined;

  return function resumeProject(projectDir: string): Promise<void> {
    const snapshot = projectState.snapshot;
    const path = normalizePath(projectDir);
    if (!snapshot || normalizePath(snapshot.workspaceDir) !== path) return open(projectDir);

    const { projectSessionId, project: { projectId }, workspaceDir } = snapshot;
    const navGen = shell.getSurfaceNavGen?.();
    const switchGen = getSwitchGen();
    const key = JSON.stringify([projectSessionId, projectId, path, navGen, switchGen]);
    if (pending?.key === key) return pending.promise;

    const sameProject = (snap: StudioProjectSnapshot) =>
      snap.project?.projectId === projectId && typeof snap.workspaceDir === "string" &&
      normalizePath(snap.workspaceDir) === path;
    const sameSession = (snap: StudioProjectSnapshot | null) =>
      snap?.projectSessionId === projectSessionId && sameProject(snap);
    const current = () =>
      !projectState.projectSwitching && getSwitchGen() === switchGen &&
      shell.getSurfaceNavGen?.() === navGen && sameSession(projectState.snapshot);
    // A healthy session may still be viewed during a turn, but never switch it out.
    const writingAtClick = shell.isAnyWriteRunning();
    const canReopen = () => current() && !writingAtClick && !shell.isAnyWriteRunning();

    // Keep the switch lock free while probing. A later project choice must win.
    async function verify(): Promise<void> {
      let live: StudioProjectSnapshot;
      try {
        live = await desktop.getProjectState();
      } catch {
        if (!canReopen()) return;
        try {
          if ((await desktop.getHostStatus()).hasActiveProject !== false) return;
        } catch {
          return;
        }
        if (!canReopen()) return;
        return open(workspaceDir, {
          acceptReplacement: snap => !shell.isAnyWriteRunning() && sameSession(projectState.snapshot) &&
            Boolean(snap.projectSessionId) && snap.projectSessionId !== projectSessionId && sameProject(snap),
        });
      }
      if (current() && sameSession(live)) resume();
    }

    const promise = verify().finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { key, promise };
    return promise;
  };
}
