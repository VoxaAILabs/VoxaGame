import { fork } from "node:child_process";
import { on, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { StudioHost } from "../host.js";
import { CreatorSession } from "./creator-session.js";
import { makePassingPlaytest } from "./handoff-playtest.fixture.js";

describe.each(["create", "rollback"])("CLI-style %s and a StudioHost stage ACK", (kind) => {
  describe.each(["same", "changed"])("%s source digest", (difference) => {
    it.each(["draft-first", "official-first"])("keeps each receipt on its validated CAS (%s)", async (order) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-publish-order-"));
      const projectDir = path.join(root, "project");
      const host = new StudioHost({ prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "media.sqlite"), playtest: makePassingPlaytest() });
      let child: ReturnType<typeof fork> | undefined;
      try {
        await host.createProject({ name: "Lock order", targetDir: projectDir, skeletonId: "pixel-dash", autoBootstrapV1: false });
        await host.closeProject();
        child = fork(fileURLToPath(new URL("../../test/publish-during-draft.mjs", import.meta.url)),
          [projectDir, kind, difference, order], { execArgv: [] });
        const messages = on(child, "message", { close: ["exit"] });
        async function next() {
          const message = await messages.next();
          if (message.done) throw new Error("Publisher exited before sending its receipt");
          const value = message.value[0];
          if (typeof value !== "string") throw new Error(value.error);
          return value;
        }
        expect(await next()).toBe("ready");
        const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
        const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
        const { projectSessionEpoch } = await host.getCreatorSessionState(ids);
        const edit = await host.dispatchEditCommand({ ...ids, command: {
          operationId: "stage", projectSessionEpoch, expectedDocumentRevision: 0,
          source: "slider", target: { kind: "param", key: "runSpeed" }, patch: { runSpeed: 310 },
        } });
        expect(edit.result.status).toBe("accepted");
        const journal = path.join(projectDir, ".pressmake", "creator-session", "journal.json");
        const before = JSON.parse(await readFile(journal, "utf8"));
        const ack = () => host.ackStageRevision({ ...ids, projectSessionEpoch, appliedRevision: 1,
          operationId: "stage", ok: true, appliedProps: { runSpeed: 310 }, applyPolicy: edit.result.applyPolicy });
        if (order === "draft-first") {
          const methods = CreatorSession.prototype as unknown as { writeJournalFilesLocked(...args: unknown[]): Promise<void> };
          const write = methods.writeJournalFilesLocked;
          let observed: string | undefined;
          vi.spyOn(methods, "writeJournalFilesLocked").mockImplementationOnce(async function (this: CreatorSession, ...args) {
            child!.send("start");
            observed = await next();
            await write.apply(this, args);
          });
          expect((await ack()).accepted).toBe(true);
          expect(observed).toBe("waiting");
          expect(await next()).toBe("sql");
        } else {
          child.send("start");
          expect(await next()).toBe("sql");
          // Queue the old ACK at the publication boundary, then allow synchronization.
          const delayed = ack();
          child.send("sync");
          expect((await delayed).accepted).toBe(false);
        }
        expect(await next()).toBe("done");
        const after = JSON.parse(await readFile(journal, "utf8"));
        expect(after.baseCasVersion).toBe(before.baseCasVersion);
        expect(after.baseSourceRev).toBe(before.baseSourceRev);
        expect(after.generation === before.generation).toBe(order === "official-first");
        const state = await host.getProjectState();
        expect(state.pointers.casVersion).toBe(before.baseCasVersion + 1);
        const source = state.revisions.find((row) => row.revision === state.pointers.previewRev)!.sourceRev;
        expect(source === before.baseSourceRev).toBe(difference === "same");
        await host.closeProject();
        const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
        const cold = await host.getCreatorSessionState({ ...ids, projectSessionId: reopened.projectSessionId });
        expect(cold.documentView.values.runSpeed).toBe(270);
        expect(cold.postCommitHandoff?.archivedJournalFile).toBeTruthy();
        const archive = JSON.parse(await readFile(path.join(path.dirname(journal), cold.postCommitHandoff!.archivedJournalFile!), "utf8"));
        expect(archive).toEqual(after);
      } finally {
        vi.restoreAllMocks();
        if (child && child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
        await host.closeProject();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
