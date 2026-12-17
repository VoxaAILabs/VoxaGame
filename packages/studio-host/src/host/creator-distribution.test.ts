import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { encodePngRgba, LocalLedger, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema, resolveFastSmokeViewport, type ViewportPreset } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";

function environment(vp: ViewportPreset) {
  return {
    browserName: "chromium", browserVersion: "136", gpuBackend: "canvas2d", renderMode: "hardware" as const,
    webgl2Available: true, viewportId: vp.id, viewportWidth: vp.width, viewportHeight: vp.height,
  };
}

it("item339 rechecks v5 once without inheriting v1 Blender adoption or rewriting the failed full check", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-creator-"));
  const projectDir = path.join(root, "game");
  const ledgerPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
  const cas = path.join(projectDir, ".pressmake", "cas");
  const keyPath = path.join(cas, "evidence", ".signing-key");
  const bootCalls: string[] = [];
  let fullCalls = 0;
  let crash = false;
  let onProbe = () => {};
  let frame = "";
  const playtest: PlaytestExecutor = {
    suiteVersion: "1.0.0",
    async run(p) {
      fullCalls++;
      const paths = p.profile.viewports.map((v) => `frames/${v.id}.png`);
      return PlaytestEvidenceSchema.parse({
        evidenceId: randomUUID(), artifactDigestHex: p.artifact.artifactDigestHex, testSuiteVersion: "1.0.0",
        seed: p.seed, startSceneId: p.startSceneId, gameplayMode: p.profile.gameplayMode ?? "action",
        hookDetected: true, verificationLevel: "gameplay_verified", promotable: true,
        environments: p.profile.viewports.map(environment),
        assertions: p.profile.viewports.flatMap((v, i) => p.profile.mandatoryAssertions.map((id) => ({
          id, viewportId: v.id, name: id, mandatory: true, passed: true, screenshotPath: paths[i],
        }))),
        contactSheetPaths: paths, consoleErrors: [], pageErrors: [], durationMs: 20, createdAt: new Date().toISOString(),
      });
    },
    async probeBoot(p) {
      const vp = resolveFastSmokeViewport(p.profile);
      bootCalls.push(vp.id);
      onProbe();
      await mkdir(p.evidenceOutputDir, { recursive: true });
      frame = path.join(p.evidenceOutputDir, "frame.png");
      const rgba = Buffer.alloc(vp.width * vp.height * 4, 255);
      rgba.fill(0, 0, rgba.length / 2);
      const png = encodePngRgba({ width: vp.width, height: vp.height, rgba });
      await writeFile(frame, png);
      return {
        artifactDigestHex: p.artifact.artifactDigestHex, testSuiteVersion: "1.0.0", seed: p.seed,
        startSceneId: p.startSceneId, environment: environment(vp), hookDetected: true,
        navigationSucceeded: true, sceneMatched: true, rendered: true, contextLost: crash,
        consoleErrors: [], pageErrors: [], waivedConsoleErrors: [], missingAssets: [],
        screenshotPath: path.relative(p.evidenceBaseDir!, frame).split(path.sep).join("/"), screenshotSha256Hex: sha256Hex(png),
      };
    },
  };
  const critic = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const makeHost = () => new StudioHost({ playtest, visualCriticAdapter: { modelId: "unused", evaluateBlindFrames: critic } });
  let host = makeHost();
  let ledger: LocalLedger | undefined;
  let db: DatabaseSync | undefined;
  try {
    const opened = await host.createProject({
      targetDir: projectDir, name: "Creator recovery", engineId: "phaser-2d", skeletonId: "pixel-dash", autoBootstrapV1: false,
    });
    const projectId = opened.project.projectId;
    const target = { projectId, revision: 5 };
    expect((await host.ensureV1Bootstrapped({ projectId }))?.committed).toBe(true);
    ledger = new LocalLedger(ledgerPath);
    db = new DatabaseSync(ledgerPath);
    db.prepare(`INSERT OR REPLACE INTO creation_requirements (attempt_id,project_id,webgpu,blender,lighting,external_model)
      SELECT attempt_id,project_id,0,1,0,0 FROM attempts WHERE project_id=? AND committed_revision=1`).run(projectId);
    ledger.recordBlenderAdoption(projectId, 1, ledger.getRevision(projectId, 1)!.artifactDigestHex, "v1-only");
    for (let revision = 2; revision <= 5; ++revision) {
      const state = await host.getProjectState();
      const edit = await host.submitManualFileEdit({
        projectId, expectedRevision: revision - 1, expectedCasVersion: state.pointers.casVersion,
        edits: [{ path: "src/note.ts", content: `export const version = ${revision};` }], summary: `Revision ${revision}`,
      });
      expect(edit.committed, edit.errorMessage).toBe(true);
    }
    const before = await host.getProjectState();
    const rev = ledger.getRevision(projectId, 5)!;
    const ev = ledger.getEvidence(rev.evidenceId)!;
    expect(() => ledger!.assertRevisionPublishable(projectId, 5)).toThrow(/Blender/);
    const beforeFull = fullCalls;
    const machines = vi.spyOn(LocalLedger.prototype, "creationMachineChecks");
    const evidenceCounts = () => db!.prepare(`SELECT
      (SELECT COUNT(*) FROM playtest_evidence) AS playtests,
      (SELECT COUNT(*) FROM creator_distribution_checks) AS checks`).get();
    const passedCounts = evidenceCounts();
    await host.getShareSummary(target);
    await host.prepareSealedArtifactForCloudPublish(target);
    expect(evidenceCounts()).toEqual(passedCounts);
    expect(bootCalls).toEqual([]);
    const fail = (type: "visual" | "mobile" | "runtime") => {
      const lease = ledger!.acquireMaintenanceLease(projectId);
      try {
        return ledger!.recordFailedShipVerification({ ...target, lease, evidence: {
          ...ev, evidenceId: randomUUID(), verificationLevel: "failed", promotable: false,
          playabilityStatus: "verified", pageErrors: type === "runtime" ? ["after start"] : [],
          assertions: ev.assertions.map((a) => type === "mobile" && a.viewportId === "mobile" && a.id === "boot_no_errors"
            ? { ...a, passed: false } : a),
        } });
      } finally {
        ledger!.releaseMaintenanceLease(projectId, lease.leaseId);
      }
    };
    const failed = fail("visual");
    expect((await host.getShareSummary(target)).readiness).toMatchObject({
      status: "failed", readyForInstantShare: false, canVerifyOnPublish: true,
    });
    await expect(readFile(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(host.readSealedArtifactEntries({ ...target, publication: "public" })).rejects.toThrow();
    await expect(host.markRevisionPublished(target)).rejects.toThrow();
    await expect(host.prepareSealedArtifactForCloudPublish({ ...target, expectedCasVersion: 999 })).rejects.toThrow();
    expect(bootCalls).toEqual([]);
    const prepared = await host.prepareSealedArtifactForCloudPublish(target);
    expect(prepared.artifactDigestHex).toBe(rev.artifactDigestHex);
    expect(bootCalls).toEqual(["desktop"]);
    expect(ledger.collectCasRetentionRefs(projectId, 1).keepEvidenceIds.has(path.basename(path.dirname(frame)))).toBe(true);
    expect(ledger.getRevision(projectId, 5)).toEqual(failed);
    expect(ledger.getProject(projectId)!.pointers.casVersion).toBe(before.pointers.casVersion);
    await host.closeProject();
    host = makeHost();
    await host.openProject({ projectDir, autoBootstrapV1: false });
    expect((await host.getShareSummary(target)).readiness.status).toBe("boot_smoke_only");
    expect((await host.prepareSealedArtifactForCloudPublish(target)).targetKey).toBe(prepared.targetKey);
    await host.readSealedArtifactEntries({ ...target, publication: "public" });
    const marked = await host.markRevisionPublished({ ...target, expectedDigestHex: prepared.artifactDigestHex });
    expect(marked.pointers.publishedRev).toBe(5);
    expect(bootCalls).toHaveLength(1);
    expect(machines).not.toHaveBeenCalled();
    machines.mockRestore();
    expect(() => ledger!.assertRevisionPublishable(projectId, 5)).toThrow();
    expect(ledger.getRevision(projectId, 5)).toEqual(failed);

    // A collected artifact may only be reconstructed with the original digest.
    await rm(path.join(cas, "artifacts", rev.artifactDigestHex), { recursive: true });
    expect((await host.getShareSummary(target)).readiness).toMatchObject({
      readyForInstantShare: false, canVerifyOnPublish: true,
    });
    expect((await host.prepareSealedArtifactForCloudPublish(target)).artifactDigestHex).toBe(rev.artifactDigestHex);
    expect(bootCalls).toHaveLength(1);
    const originalFrame = await readFile(frame);
    await writeFile(frame, "tampered");
    expect((await host.getShareSummary(target)).readiness.canVerifyOnPublish).toBe(false);
    await expect(host.prepareSealedArtifactForCloudPublish(target)).rejects.toThrow();
    expect(bootCalls).toHaveLength(1);
    await writeFile(frame, originalFrame);
    const key = await readFile(keyPath);
    await rm(keyPath);
    expect((await host.getShareSummary(target)).readiness.readyForInstantShare).toBe(false);
    await expect(readFile(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(keyPath, key);
    await rm(frame);
    crash = true;
    await expect(host.prepareSealedArtifactForCloudPublish(target)).rejects.toThrow();
    expect(bootCalls).toHaveLength(2);
    expect((await host.getShareSummary(target)).readiness.readyForInstantShare).toBe(false);
    crash = false;
    await host.prepareSealedArtifactForCloudPublish(target);
    expect(bootCalls).toHaveLength(3);
    fail("mobile");
    await host.prepareSealedArtifactForCloudPublish(target);
    expect(bootCalls.slice(3)).toEqual(["desktop", "mobile"]);
    fail("runtime");
    await expect(host.prepareSealedArtifactForCloudPublish(target)).rejects.toThrow();
    expect(bootCalls).toHaveLength(5);
    fail("visual");
    const ac = new AbortController();
    onProbe = () => ac.abort(new Error("cancelled preflight"));
    await expect(host.prepareSealedArtifactForCloudPublish(target, ac.signal)).rejects.toThrow(/cancelled/);
    expect((await host.getShareSummary(target)).readiness.readyForInstantShare).toBe(false);
    onProbe = () => {};
    await host.prepareSealedArtifactForCloudPublish(target);
    const last = db.prepare("SELECT seq FROM creator_distribution_checks ORDER BY seq DESC LIMIT 1").get()!;
    db.prepare("UPDATE creator_distribution_checks SET seal = ? WHERE seq = ?").run("0".repeat(64), last.seq!);
    expect((await host.getShareSummary(target)).readiness.canVerifyOnPublish).toBe(false);
    await expect(host.prepareSealedArtifactForCloudPublish(target)).rejects.toThrow();
    expect(critic).not.toHaveBeenCalled();
    expect(fullCalls).toBe(beforeFull);
  } finally {
    vi.restoreAllMocks();
    db?.close();
    ledger?.close();
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
