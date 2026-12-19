import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { expect, it } from "vitest";
import { LocalCasStore, LocalLedger } from "@pressmake/core";
import { creationMediaPolicy } from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";

const child = fileURLToPath(new URL("../../test/interrupt-author.mjs", import.meta.url));
const item = "assets/nested/media/item.txt";
async function interrupt(root: string, phase: string, signal: AbortSignal) {
  const proc = spawn(process.execPath, [child, root, phase], { signal, stdio: ["ignore", "ignore", "pipe"] });
  let error = "";
  proc.stderr.on("data", chunk => { error += String(chunk); });
  const [code, reason] = await once(proc, "close");
  expect(process.platform === "win32" ? code !== 0 : reason === "SIGKILL", error).toBe(true);
  expect(await readFile(path.join(root, "phase"), "utf8")).toBe(phase);
}

it.for(["empty", "filesystem", "partial", "edit", "media", "damaged", "conflict", "revoked", "again", "frozen", "settled-fast", "settled-deep", "settled-limit", "after-commit"])(
  "reopens the real Host after SIGKILL during %s without publishing or placing another order", async (phase, { signal }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-author-kill-"));
    const projectDir = path.join(root, "project");
    const meta = path.join(projectDir, ".pressmake");
    const store = new LocalCasStore(path.join(meta, "cas"));
    let runs = 0;
    let loaded = "";
    let budget: unknown;
    const host = new StudioHost({
      prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "jobs.sqlite"),
      playtest: {
        ...makePassingPlaytest(),
        async run(params) {
          const evidence = await makePassingPlaytest().run(params);
          return { ...evidence, ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}) };
        },
      },
      codingSessionFactory: ({ initialSnapshot }) => {
        const session = createDeterministicStudioSession(initialSnapshot);
        return { ...session, async run(req) {
          runs++;
          budget = req.stageRouting?.deepCreationBudget;
          loaded = await readFile(path.join(req.workspaceDir, item), "utf8");
          expect(req.stageScreenshotDataUrl).toBeUndefined();
          return session.run(req);
        }};
      },
    });
    try {
      await interrupt(root, ["conflict", "revoked", "again"].includes(phase) ? "filesystem" : phase, signal);
      const marker = path.join(projectDir, "src/recovery-marker.ts");
      if (phase === "conflict") await writeFile(marker, "export const external = 2;");
      const open = async () => {
        const snap = await host.openProject({ projectDir, autoBootstrapV1: true });
        const ids = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId };
        const interrupted = (await host.getChatHistory(ids)).interruptedTurn;
        return { snap, ids, interrupted };
      };
      const first = await open();
      expect(runs).toBe(0);
      expect(Boolean(first.snap.interruptedBeforeV1)).toBe(phase !== "after-commit" && phase !== "edit");
      if (phase === "after-commit") {
        expect(first.interrupted).toBeUndefined();
        expect(first.snap.pointers).toMatchObject({ casVersion: 1, previewRev: 1, publishedRev: null });
        expect(await readFile(path.join(projectDir, item), "utf8")).toBe("first");
        return;
      }
      expect(first.interrupted).toMatchObject({ prompt: "Keep the original brief", errorCode: "WORKER_EPOCH_FENCED" });
      if (phase === "empty") {
        expect(first.interrupted?.candidateSourceRev).toBeUndefined();
        expect(await host.ensureV1Bootstrapped(first.ids)).toBeNull();
        expect((await host.getProjectState()).pointers.previewRev).toBeNull();
        return;
      }
      expect(first.interrupted?.recoveryStage).toBe(phase === "frozen" ? "playable" : "private");
      const cas = phase === "edit" ? 1 : 0;
      expect(first.snap.pointers).toMatchObject({ casVersion: cas, previewRev: cas || null, publishedRev: null });
      const rev = first.interrupted!.candidateSourceRev!;
      await host.pruneProjectCache({ ...first.ids, minAgeMs: 0 });
      expect((await store.readSourceFile(rev, item))?.toString()).toBe(phase === "damaged" ? "second" : "first");
      await host.closeProject();
      if (phase === "damaged") await writeFile(path.join(meta, "cas/sources", rev, "sealed.json"), "broken");
      if (phase === "again") await interrupt(root, "again", signal);
      if (phase === "revoked") {
        const ledger = new LocalLedger(path.join(meta, "ledger.sqlite"));
        try {
          ledger.setCreatorMediaPolicy(first.ids.projectId, creationMediaPolicy("Do not use paid assets"), cas);
        } finally { ledger.close(); }
      }
      const { snap, ids, interrupted } = await open();
      expect(snap.costSummary).toEqual(first.snap.costSummary);
      expect(snap.pointers.previewRev).toBe(cas || null);
      expect(runs).toBe(0);
      if (phase === "media") {
        const journal = host.getMediaJobJournal()!;
        const job = journal.getJobByOperationId(ids.projectId, "model3d", "op-1")!;
        const claim = journal.claimSubmission({
          projectId: ids.projectId, kind: "model3d", providerId: "offline-test", model: "fixture",
          idempotencyKey: "op-1", requestFingerprint: "a".repeat(64), ownerPid: process.pid,
        });
        expect(claim).toMatchObject({ action: "failed_terminal", job: { jobId: job.jobId, status: "unknown_outcome" } });
      }
      const baseline = phase === "revoked" ? first.interrupted! : interrupted!;
      if (phase === "revoked") expect(interrupted?.candidateSourceRev).toBeUndefined();
      else if (phase === "damaged") expect(baseline.candidateSourceRev).not.toBe(rev);
      else expect(baseline.candidateSourceRev).toBe(rev);
      const request = host.submitAgentTurn({
        ...ids, maxAiRepairRounds: 0, prompt: baseline.prompt, expectedRevision: cas, expectedCasVersion: cas,
        resumeFromCandidateSourceRev: baseline.candidateSourceRev!,
        resumeCandidateBaseline: { baseSourceRev: baseline.baseSourceRev!, attemptId: baseline.attemptId,
          baseRevision: cas, baseCasVersion: cas },
      });
      if (phase === "conflict") {
        await expect(request).rejects.toThrow(/workspace|external|changed/i);
        expect(await readFile(marker, "utf8")).toContain("external = 2");
        expect(runs).toBe(0);
        return;
      }
      const result = await request;
      if (phase === "revoked") {
        expect(result.errorCode).toBe("STALE_FAILURE_CANDIDATE");
        expect(runs).toBe(0);
        return;
      }
      if (phase === "settled-limit") {
        expect(result.committed).toBe(false);
        expect(runs).toBe(0);
        expect((await host.getProjectState()).costSummary).toEqual(first.snap.costSummary);
        expect((await host.getChatHistory(ids)).interruptedTurn?.candidateSourceRev).toBe(rev);
        // A delayed click on the old card must not create a new allowance.
        const stale = await host.submitAgentTurn({
          ...ids, prompt: baseline.prompt, expectedRevision: cas, expectedCasVersion: cas,
          resumeFromCandidateSourceRev: rev, resumeCandidateBaseline: { baseSourceRev: baseline.baseSourceRev!,
            attemptId: baseline.attemptId, baseRevision: cas, baseCasVersion: cas },
        });
        expect(stale.committed).toBe(false);
        expect(runs).toBe(0);
        expect((await host.getChatHistory(ids)).interruptedTurn?.candidateSourceRev).toBe(rev);
        return;
      }
      if (phase.startsWith("settled-")) {
        expect(first.snap.costSummary).toMatchObject({ llmTurns: 1, totalUsd: 0.25 });
        expect(budget).toMatchObject({ mode: phase === "settled-fast" ? "fast-prototype" : "deep-aaa", maxCostUsd: 1.75 });
      }
      expect(loaded, result.errorMessage).toBe("first");
      expect(runs).toBe(1);
      expect(result.committed, result.errorMessage).toBe(true);
      expect(result.revision?.revision).toBe(cas + 1);
      expect((await host.getProjectState()).interruptedBeforeV1).toBeUndefined();
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
