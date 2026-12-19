// Child-only injection. The Host, compiler, filesystem, ledger and ownership
// checks are real. No provider or device services participate.
import { writeFileSync } from "node:fs";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LocalLedger } from "@pressmake/core";
import { StudioHost } from "../dist/index.js";
import { createDeterministicStudioSession } from "../dist/project-lifecycle.js";
import { makePassingPlaytest } from "../dist/session/handoff-playtest.fixture.js";

const [root, phase] = process.argv.slice(2);
const projectDir = path.join(root, "project");
const kill = () => {
  writeFileSync(path.join(root, "phase"), phase);
  process.kill(process.pid, "SIGKILL");
};
const settling = phase === "settled-fast" || phase === "settled-deep" || phase === "settled-limit";
if (settling) {
  // The accounting transaction committed, but no stage completion has been saved yet.
  const record = LocalLedger.prototype.recordCost;
  LocalLedger.prototype.recordCost = function (...args) {
    record.apply(this, args);
    kill();
  };
}
if (phase === "after-commit" || phase === "frozen") {
  const key = phase === "frozen" ? "freezePlayable" : "commitVerifiedRevision";
  const original = LocalLedger.prototype[key];
  LocalLedger.prototype[key] = function (...args) {
    original.apply(this, args);
    kill();
  };
}

const host = new StudioHost({
  prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "jobs.sqlite"),
  externalStagingBaseDir: path.join(root, "private"),
  playtest: {
    ...makePassingPlaytest(),
    async run(params) {
      const result = await makePassingPlaytest().run(params);
      return { ...result, ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}) };
    },
  },
  codingSessionFactory: ({ initialSnapshot }) => {
    const session = createDeterministicStudioSession(initialSnapshot);
    return { ...session, async run(req, emit) {
      const folder = path.join(req.workspaceDir, "assets", "nested", "media");
      const file = path.join(folder, "item.txt");
      const event = { attemptId: req.attemptId, toolName: "commandExecution", callId: "write", timestamp: new Date().toISOString() };
      if (phase === "empty") kill();
      if (phase === "again") {
        if (await readFile(file, "utf8") !== "first") throw new Error("Resume did not materialize the first draft");
        kill();
      }
      const ledger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      const refs = () => ledger.privateDraftSources(req.command.projectId, req.attemptId);
      if (phase !== "filesystem") emit({ ...event, type: "tool_started" });
      await mkdir(folder, { recursive: true });
      await writeFile(file, "first");
      await writeFile(path.join(req.workspaceDir, "src", "recovery-marker.ts"), "export const marker = 1;\n");
      if (phase !== "filesystem") emit({ ...event, type: "tool_finished", ok: true, durationMs: 1 });
      if (phase === "frozen" || settling) {
        const file = path.join(req.workspaceDir, "design-constraints.json");
        const design = JSON.parse(await readFile(file, "utf8"));
        design.experienceProbe = {
          action: "Move", expected: "Moved", metric: { name: "moved", equals: true },
          desktop: [{ type: "key", code: "Space", holdMs: 120 }],
          mobile: [{ type: "tap", at: { target: "move" }, holdMs: 120 }],
        };
        await writeFile(file, JSON.stringify(design));
      }
      if (phase === "after-commit" || phase === "frozen") return session.run(req);
      while (!refs().length) await delay(20);
      if (settling) return { ...await session.run(req), costUsd: 0.25 };
      if (phase === "partial") {
        emit({ ...event, type: "tool_started" });
        await writeFile(file, "truncated");
        await delay(500);
      }
      if (phase === "damaged") {
        await writeFile(file, "second");
        while (refs().length < 2) await delay(20);
      }
      if (phase === "media") {
        const claim = host.getMediaJobJournal().claimSubmission({
          projectId: req.command.projectId, kind: "model3d", providerId: "offline-test", model: "fixture",
          idempotencyKey: "op-1", requestFingerprint: "a".repeat(64), ownerPid: process.pid,
        });
        if (claim.action !== "submit") throw new Error("Unexpected duplicate claim");
      }
      kill();
    }};
  },
});
let snap = phase === "again"
  ? await host.openProject({ projectDir, autoBootstrapV1: false })
  : await host.createProject({ targetDir: projectDir, name: "Crash journal",
      skeletonId: phase === "frozen" || settling ? "blank" : "pixel-dash", autoBootstrapV1: false });
const ids = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId };
if (phase === "edit") {
  const first = await host.ensureV1Bootstrapped(ids);
  if (!first?.committed) throw new Error(first?.errorMessage ?? "Expected a committed v1");
  snap = await host.getProjectState();
}
const previous = phase === "again" ? (await host.getChatHistory(ids)).interruptedTurn : null;
const res = await host.submitAgentTurn({
  ...(settling ? { depthMode: phase === "settled-fast" ? "fast-prototype" : "deep-aaa" } : {}),
  ...ids, prompt: "Keep the original brief", expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion,
  ...(previous ? {
    resumeFromCandidateSourceRev: previous.candidateSourceRev,
    resumeCandidateBaseline: { attemptId: previous.attemptId, baseRevision: previous.baseRevision,
      baseSourceRev: previous.baseSourceRev, baseCasVersion: previous.baseCasVersion },
  } : {}),
}, settling ? { budgetOverride: { maxCostUsd: phase === "settled-limit" ? 0.25 : 2 } } : undefined);
throw new Error("Did not reach " + phase + ": " + JSON.stringify([res.committed, res.errorCode, res.errorMessage]));
