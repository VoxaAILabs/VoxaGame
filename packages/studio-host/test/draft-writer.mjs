import path from "node:path";
import { StudioHost } from "../dist/index.js";

const [root, name] = process.argv.slice(2);
const host = new StudioHost({
  prepareTelemetryDir: path.join(root, name), mediaJobsDbPath: path.join(root, name, "media.sqlite"),
  playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected playtest"); } },
});
let ids;
let snapshot;
process.on("message", async ({ op, dir, operationId, key }) => {
  try {
    if (op === "shutdown") {
      await host.closeProject();
      process.disconnect();
      return;
    }
    if (op === "open") {
      await host.closeProject();
      const project = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
      ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
      snapshot = await host.getCreatorSessionState(ids);
      process.send({ ok: true });
      return;
    }
    const response = await host.dispatchEditCommand({ ...ids, command: {
      operationId, projectSessionEpoch: snapshot.projectSessionEpoch, expectedDocumentRevision: snapshot.documentRevision,
      source: "slider", target: { kind: "param", key }, patch: { [key]: !snapshot.documentView.values[key] },
    } });
    snapshot = response.snapshot;
    const { result } = response;
    process.send({ status: result.status, code: result.rejectionCode, id: operationId });
  } catch (error) {
    process.send({ error: String(error) });
  }
});
