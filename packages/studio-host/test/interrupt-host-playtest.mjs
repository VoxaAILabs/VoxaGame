import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { StudioHost } from "../dist/index.js";
import { createDeterministicStudioSession } from "../dist/project-lifecycle.js";

const [root] = process.argv.slice(2);
const host = new StudioHost({
  prepareTelemetryDir: path.join(root, "child"), mediaJobsDbPath: path.join(root, "child/media.sqlite"),
  codingSessionFactory: ({ initialSnapshot }) => {
    const session = createDeterministicStudioSession(initialSnapshot);
    return { ...session, async run(request) {
      await writeFile(path.join(request.workspaceDir, "src", "recovery-marker.ts"), "export const marker = 1;\n");
      return session.run(request);
    } };
  },
  playtest: { suiteVersion: "1.0.0", async run() {
    writeFileSync(path.join(root, "phase"), "playtesting");
    process.kill(process.pid, "SIGKILL");
  } },
});
const created = await host.createProject({
  targetDir: path.join(root, "project"), name: "Crash recovery", skeletonId: "pixel-dash", autoBootstrapV1: false,
});
const result = await host.submitAgentTurn({
  projectId: created.project.projectId, projectSessionId: created.projectSessionId,
  prompt: "Add a recovery marker", expectedRevision: 0, expectedCasVersion: 0,
});
throw new Error(result.errorMessage ?? "Expected to terminate during playtest");
