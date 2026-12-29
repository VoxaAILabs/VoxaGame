import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  decodePngRgba,
  encodePngRgba,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  PlaytestEvidenceSchema,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { serialCases } from "./test-support/serial-case.js";
import { StudioHost } from "./host.js";
import type { CreatorSession } from "./session/creator-session.js";
import { ProcessWorkspaceImageRequestSchema } from "./rpc.js";
import { extractZipEntries } from "./zip-export.js";

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 120, 255, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-m7-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        experienceProbe: params.profile.experienceProbe,
        assertions: params.profile.viewports.flatMap((vp) =>
          [
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("@pressmake/studio-host M7 Asset Workshop", () => {
  const cases = serialCases();
  const dirs: string[] = [];
  afterEach(async () => {
    await cases.drain();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function setup(host: StudioHost) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m7-host-"));
    dirs.push(root);
    const initial = await host.createProject({
      targetDir: path.join(root, "proj"),
      name: "M7 Workshop Studio",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const scope = { projectId: initial.project.projectId, projectSessionId: initial.projectSessionId };
    expect(await host.ensureV1Bootstrapped(scope)).toMatchObject({ committed: true });
    const snap = await host.getProjectState();
    expect(snap.pointers.previewRev).toBe(1);
    return { snap, scope, base: { ...scope, expectedRevision: 1, expectedCasVersion: snap.pointers.casVersion } };
  }

  it("binds a workshop WAV to the declared event and rejects broken audio without changing the revision", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope, base } = await setup(host);
      const slot = snap.assetsManifest!.slots.find(s => s.audioEvent?.cue === "jump")!;
      expect(slot.audioEvent).toMatchObject({ bus: "sfx", encoding: "pcm16-wav", defaultSource: "pool", defaultHash: slot.adoptedHash });
      const bad = path.join(path.dirname(snap.workspaceDir), "invalid.wav");
      const bytes = await readFile(path.join(snap.workspaceDir, slot.adoptedPath));
      bytes.writeUInt16LE(3, 20); // mislabeled IEEE float, not PCM
      await writeFile(bad, bytes);
      await expect(host.importAndAdoptLocalAsset({ ...base, slotId: slot.slotId, sourceFilePath: bad })).rejects.toThrow(/PCM/);
      expect((await host.getProjectState()).pointers).toEqual(snap.pointers);
      expect((await host.getCreatorSessionState(scope)).documentRevision).toBe(0);
      const params = { ...base, preset: "coin" as const, durationSec: .22, seed: 3, frequencyHz: 1220 };
      const sample = await host.synthesizeProceduralAudio({ ...params, adoptIntoProject: false });
      const saved = await host.synthesizeProceduralAudio({ ...params, slotId: slot.slotId, adoptIntoProject: true, outputPath: "assets/audio/jump-test.wav" });
      expect(saved.committed).toBe(true);
      expect(saved.wavDataUrl).toBe(sample.wavDataUrl);
      const hash = sha256Hex(Buffer.from(sample.wavDataUrl.split(",")[1]!, "base64"));
      const active = (await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slot.slotId);
      expect(active).toMatchObject({ adoptedHash: hash, adoptedPath: saved.outputPath, audioEvent: slot.audioEvent });
      expect(sha256Hex(await readFile(path.join(snap.workspaceDir, slot.adoptedPath)))).toBe(slot.adoptedHash);
    } finally {
      await host.closeProject();
    }
  }));

  it("rejects an occupied event path without changing a draft, its redo or the stage journal", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope, base } = await setup(host);
      const slot = snap.assetsManifest!.slots.find(s => s.audioEvent)!;
      const slotId = slot.slotId;
      const draft = async (seed: number) => {
        const sample = await host.synthesizeProceduralAudio({ ...scope, preset: "hit", seed, adoptIntoProject: false });
        const sourceFilePath = path.join(path.dirname(snap.workspaceDir), seed + ".wav");
        await writeFile(sourceFilePath, Buffer.from(sample.wavDataUrl.split(",")[1]!, "base64"));
        const r = await host.importAndAdoptLocalAsset({ ...base, slotId, sourceFilePath, promoteToRevision: false });
        expect(r.sessionAdoption?.result.status).toBe("accepted");
        return r.sessionAdoption!.contentHash;
      };
      const a = await draft(1);
      const b = await draft(2);
      await host.undoEditCommand(scope);
      const before = await host.getCreatorSessionState(scope);
      expect(before).toMatchObject({ dirty: true, redoCount: 1, undoCount: 1 });
      const journal = path.join(snap.workspaceDir, ".pressmake/creator-session/journal.json");
      const persisted = await readFile(journal);
      const pointers = (await host.getProjectState()).pointers;
      const failed = await host.synthesizeProceduralAudio({ ...base, slotId, preset: "hit", seed: 3,
        outputPath: slot.adoptedPath, adoptIntoProject: true });
      expect(failed.committed).toBe(false);
      expect(failed.errorMessage).toContain(slot.adoptedPath);
      expect(await host.getCreatorSessionState(scope)).toEqual(before);
      expect(await readFile(journal)).toEqual(persisted);
      expect((await host.getProjectState()).pointers).toEqual(pointers);
      const failedHash = sha256Hex(Buffer.from(failed.wavDataUrl.split(",")[1]!, "base64"));
      await expect(lstat(path.join(snap.workspaceDir, ".pressmake/staged-assets", failedHash))).rejects.toMatchObject({ code: "ENOENT" });
      await host.closeProject();
      const cold = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
      const next = { ...scope, projectSessionId: cold.projectSessionId };
      const selected = async () => (await host.getCreatorSessionState(next)).documentView.assetSlots.find(s => s.slotId === slotId)!.adoptedHash;
      expect(await selected()).toBe(a);
      expect((await host.redoEditCommand(next)).result.status).toBe("accepted");
      expect(await selected()).toBe(b);
      await host.undoEditCommand(next);
      expect(await selected()).toBe(a);
    } finally { await host.closeProject(); }
  }));

  it.each(["upload", "synth"] as const)("restores the receipt of each same-byte edit after cold undo and redo (%s first)", cases.run(async first => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope } = await setup(host);
      const slotId = "sfx-jump";
      const params = { preset: "hit" as const, seed: 143, frequencyHz: 260, durationSec: .24 };
      const sample = await host.synthesizeProceduralAudio({ ...scope, ...params, adoptIntoProject: false });
      const bytes = Buffer.from(sample.wavDataUrl.split(",")[1]!, "base64");
      const hash = sha256Hex(bytes);
      const file = `assets/audio/jump-${hash}.wav`;
      const sourceFilePath = path.join(path.dirname(snap.workspaceDir), "same.wav");
      await writeFile(sourceFilePath, bytes);
      const upload = { source: "user-upload", license: "user-supplied" };
      const synth = { source: "procedural", license: "cc0-procedural", provider: "pressmake-synth", prompt: "preset:hit" };
      const cold = async () => {
        await host.closeProject();
        scope.projectSessionId = (await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false })).projectSessionId;
      };
      const apply = async (revision: number, local: boolean, seed = params.seed) => {
        const base = { ...scope, slotId, expectedRevision: revision - 1, expectedCasVersion: revision - 1 };
        const result = local
          ? await host.importAndAdoptLocalAsset({ ...base, sourceFilePath })
          : await host.synthesizeProceduralAudio({ ...base, ...params, seed, adoptIntoProject: true });
        expect(result.committed).toBe(true);
      };
      const localFirst = first === "upload";
      await apply(2, localFirst);
      await apply(3, false, 144);
      await apply(4, !localFirst);
      for (const revision of [5, 6, 7, 8]) {
        await cold();
        const edit = revision < 7 ? await host.undoEditCommand(scope) : await host.redoEditCommand(scope);
        expect(edit.result.status).toBe("accepted");
        await cold();
        expect((await host.createCreatorCheckpoint({ ...scope, promoteToRevision: true })).committedRevision).toBe(revision);
      }
      await cold();
      const cas = new LocalCasStore(path.join(snap.workspaceDir, ".pressmake/cas"));
      const { revisions } = await host.getProjectState();
      for (const revision of [2, 4, 6, 8]) {
        const expected = (revision === 2 || revision === 6) === localFirst ? upload : synth;
        const { sourceRev } = revisions.find(v => v.revision === revision)!;
        const manifest = AssetsManifestSchema.parse(JSON.parse((await cas.readSourceFile(sourceRev, "src/assets.manifest.json"))!));
        const slot = manifest.slots.find(s => s.slotId === slotId)!;
        expect(slot.adoptedHash).toBe(hash);
        expect(slot.provenance, "v" + revision).toEqual(expected);
        const outZipPath = path.join(path.dirname(sourceFilePath), revision + ".zip");
        await host.exportRevisionZip({ ...scope, revision, outZipPath });
        const zip = extractZipEntries(await readFile(outZipPath));
        expect(zip.get(file)?.equals(bytes)).toBe(true);
        const bundled = zip.get("assets/main.js")!.toString();
        const offset = bundled.indexOf(hash);
        expect(offset).toBeGreaterThan(0);
        const fields = bundled.slice(offset).match(/provenance:\{([^}]+)\}/)?.[1] ?? "";
        expect(Object.fromEntries([...fields.matchAll(/(\w+):"([^"]*)"/g)].map(m => [m[1], m[2]]))).toEqual(expected);
      }
    } finally { await host.closeProject(); }
  }), 60_000);

  it.each(["pending", "proven", "unknown"] as const)(
    "recovers a legacy audio take across two undos without an intermediate save (%s)", cases.run(async mode => {
      const host = new StudioHost({ playtest: makePassingPlaytest() });
      try {
        const { scope, snap } = await setup(host);
        const slotId = "sfx-jump";
        const params = { preset: "hit" as const, seed: 143, frequencyHz: 260, durationSec: .24 };
        const sample = await host.synthesizeProceduralAudio({ ...scope, ...params, adoptIntoProject: false });
        const bytes = Buffer.from(sample.wavDataUrl.split(",")[1]!, "base64");
        const file = path.join(path.dirname(snap.workspaceDir), "take.wav");
        await writeFile(file, bytes);
        const base = (v: number) => ({ ...scope, slotId, expectedRevision: v, expectedCasVersion: v });
        expect((await host.importAndAdoptLocalAsset({ ...base(1), sourceFilePath: file })).committed).toBe(true);
        expect((await host.synthesizeProceduralAudio({ ...base(2), ...params, seed: 144, adoptIntoProject: true })).committed).toBe(true);
        expect((await host.synthesizeProceduralAudio({ ...base(3), ...params, adoptIntoProject: true })).committed).toBe(true);
        const cold = async () => {
          await host.closeProject();
          scope.projectSessionId = (await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false })).projectSessionId;
        };
        const undoTwice = async () => {
          for (let i = 0; i < 2; i++) {
            expect((await host.undoEditCommand(scope)).result.status).toBe("accepted");
            await cold();
          }
        };
        if (mode === "pending") await undoTwice();
        await host.closeProject();
        // Pre-receipt journals had only binding patches. The sealed v4 and
        // the final pending take have the same path and identical WAV bytes.
        const dir = path.join(snap.workspaceDir, ".pressmake/creator-session");
        const journal = path.join(dir, "journal.json");
        const raw = JSON.parse(await readFile(journal, "utf8"));
        delete raw.audioReceipts;
        for (const entry of [...raw.undoStack, ...raw.redoStack]) {
          delete entry.audioBefore;
          delete entry.audioAfter;
        }
        await writeFile(journal, JSON.stringify(raw));
        if (mode === "unknown") {
          const log = path.join(dir, "checkpoints.json");
          const records = JSON.parse(await readFile(log, "utf8"));
          await writeFile(log, JSON.stringify(records.filter((r: { committedRevision: number }) => r.committedRevision !== 2)));
        }
        await cold();
        if (mode !== "pending") await undoTwice();
        expect((await host.createCreatorCheckpoint({ ...scope, promoteToRevision: true })).committedRevision).toBe(5);
        await cold();
        const slot = (await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slotId)!;
        expect(slot.adoptedHash).toBe(sha256Hex(bytes));
        expect(slot.provenance).toEqual({ source: "user-upload", license: mode === "unknown" ? "Unspecified" : "user-supplied" });
        for (let i = 0; i < 2; i++) {
          expect((await host.redoEditCommand(scope)).result.status).toBe("accepted");
          await cold();
        }
        expect((await host.createCreatorCheckpoint({ ...scope, promoteToRevision: true })).committedRevision).toBe(6);
        await cold();
        const restored = (await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slotId)!;
        expect(restored.adoptedHash).toBe(sha256Hex(bytes));
        expect(restored.provenance).toEqual({
          source: "procedural", license: "cc0-procedural", provider: "pressmake-synth", prompt: "preset:hit",
        });
      } finally { await host.closeProject(); }
    }),
  );

  it.each(["stale", "promoting", "journal", "reselect"] as const)(
    "keeps the original event receipt through direct intake, cold undo and export (%s)", cases.run(async scenario => {
      const playtest = makePassingPlaytest();
      const host = new StudioHost({ playtest });
      try {
        const { snap, scope, base } = await setup(host);
        const slotId = "sfx-jump";
        const original = await host.synthesizeProceduralAudio({ ...base, slotId, preset: "hit", seed: 143, adoptIntoProject: true });
        expect(original.committed).toBe(true);
        const bytes = Buffer.from(original.wavDataUrl.split(",")[1]!, "base64");
        const sha = sha256Hex(bytes);
        const sourceFilePath = path.join(path.dirname(snap.workspaceDir), "earlier.wav");
        await writeFile(sourceFilePath, bytes);
        const receipt = path.join(snap.workspaceDir, ".pressmake/staged-assets/provenance",
          sha256Hex(JSON.stringify([sha, original.outputPath])) + ".json");
        const initial = await readFile(receipt, "utf8");
        expect(JSON.parse(initial)).toEqual({ source: "procedural", license: "cc0-procedural",
          provider: "pressmake-synth", prompt: "preset:hit" });
        const next = await host.synthesizeProceduralAudio({ ...scope, slotId, preset: "hit", seed: 144,
          adoptIntoProject: true, expectedRevision: 2, expectedCasVersion: 2 });
        expect(next.committed).toBe(true);
        const journal = path.join(snap.workspaceDir, ".pressmake/creator-session/journal.json");
        const persisted = await readFile(journal);
        const prior = await host.getCreatorSessionState(scope);
        const req = { ...scope, slotId, sourceFilePath };
        if (scenario === "stale") {
          expect((await host.adoptVerifiedAssetToSession({ ...req, expectedDocumentRevision: 1 })).result)
            .toMatchObject({ status: "rejected", rejectionCode: "REVISION_CONFLICT" });
        } else if (scenario === "promoting") {
          let reason = "";
          vi.spyOn(playtest, "run").mockImplementationOnce(async () => {
            await host.adoptVerifiedAssetToSession(req).catch(error => { reason = String(error); });
            throw new Error("Injected rejection after staging");
          });
          const rejected = await host.synthesizeProceduralAudio({ ...scope, slotId, preset: "hit", seed: 145,
            adoptIntoProject: true, expectedRevision: 3, expectedCasVersion: 3 });
          expect(rejected.committed).toBe(false);
          expect(reason).toMatch(/promotion is pending/);
        } else if (scenario === "reselect") {
          expect((await host.adoptVerifiedAssetToSession(req)).result.status).toBe("accepted");
          expect((await host.undoEditCommand(scope)).result.status).toBe("accepted");
        } else {
          const session = (host as unknown as { activeCreatorSession: { persistAtomic(): Promise<void> } }).activeCreatorSession;
          const persist = vi.spyOn(session, "persistAtomic");
          persist.mockRejectedValueOnce(new Error("journal unavailable"));
          await expect(host.adoptVerifiedAssetToSession(req)).rejects.toThrow("journal unavailable");
          const take = await host.synthesizeProceduralAudio({ ...scope, preset: "hit", seed: 146, adoptIntoProject: false });
          const fresh = Buffer.from(take.wavDataUrl.split(",")[1]!, "base64");
          const hash = sha256Hex(fresh);
          const rel = `assets/audio/jump-${hash}.wav`;
          await writeFile(sourceFilePath, fresh);
          persist.mockRejectedValueOnce(new Error("journal unavailable"));
          await expect(host.adoptVerifiedAssetToSession(req)).rejects.toThrow("journal unavailable");
          const stage = path.join(snap.workspaceDir, ".pressmake/staged-assets");
          await expect(lstat(path.join(stage, hash, rel))).rejects.toMatchObject({ code: "ENOENT" });
          await expect(lstat(path.join(stage, "provenance", sha256Hex(JSON.stringify([hash, rel])) + ".json")))
            .rejects.toMatchObject({ code: "ENOENT" });
        }
        if (scenario !== "reselect") {
          expect(await host.getCreatorSessionState(scope)).toEqual(prior);
          expect(await readFile(journal)).toEqual(persisted);
        }
        expect(await readFile(receipt, "utf8")).toEqual(initial);
        await host.closeProject();
        const cold = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
        expect(cold.pointers).toMatchObject({ previewRev: 3, casVersion: 3 });
        const live = { ...scope, projectSessionId: cold.projectSessionId };
        expect((await host.undoEditCommand(live)).result.status).toBe("accepted");
        expect((await host.createCreatorCheckpoint({ ...live, promoteToRevision: true })).committedRevision).toBe(4);
        const saved = (await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slotId);
        expect(saved).toMatchObject({ adoptedPath: original.outputPath, adoptedHash: sha, provenance: JSON.parse(initial) });
        const outZipPath = path.join(path.dirname(snap.workspaceDir), "reverted.zip");
        await host.exportRevisionZip({ ...live, revision: 4, outZipPath });
        expect(extractZipEntries(await readFile(outZipPath)).get(original.outputPath!)?.equals(bytes)).toBe(true);
      } finally { await host.closeProject(); }
    }),
  );

  it("does not erase a same-byte winner after a direct proposal has finished verification", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { scope, snap } = await setup(host);
      const slotId = "sfx-jump";
      const take = await host.synthesizeProceduralAudio({ ...scope, preset: "hit", seed: 237, adoptIntoProject: false });
      const bytes = Buffer.from(take.wavDataUrl.split(",")[1]!, "base64");
      const hash = sha256Hex(bytes);
      const outputPath = `assets/audio/jump-${hash}.wav`;
      const sourceFilePath = path.join(path.dirname(snap.workspaceDir), "winner.wav");
      await writeFile(sourceFilePath, bytes);
      const journal = host.getMediaJobJournal()!;
      const { job } = journal.claimSubmission({
        projectId: scope.projectId, kind: "sfx", providerId: "offline", providerAccountId: "fixture",
        model: "fixture", idempotencyKey: "stale", requestFingerprint: hash, collectionOptions: { outputPath },
      });
      journal.recordCompleted(job.jobId, { contentHash: hash, localPath: sourceFilePath, mediaType: "audio/wav", costUsd: 0 });
      const session = (host as unknown as { activeCreatorSession: CreatorSession }).activeCreatorSession;
      const prepare = session.prepareAssetEdit.bind(session);
      const staged = path.join(snap.workspaceDir, ".pressmake/staged-assets", hash, outputPath);
      vi.spyOn(session, "prepareAssetEdit").mockImplementationOnce(async verifier => {
        const proposal = await prepare(verifier);
        return { ...proposal, publishDraft: async (...args) => {
          await expect(lstat(staged)).rejects.toMatchObject({ code: "ENOENT" });
          const winner = await host.adoptVerifiedAssetToSession({ ...scope, slotId, sourceFilePath });
          expect(winner.result.status).toBe("accepted");
          return proposal.publishDraft(...args);
        } };
      });
      await expect(host.adoptVerifiedAssetToSession({ ...scope, slotId, mediaJobId: job.jobId })).rejects.toThrow(/changed/);
      expect((await readFile(staged)).equals(bytes)).toBe(true);
      expect(await host.getCreatorSessionState(scope)).toMatchObject({ documentRevision: 1, undoCount: 1, redoCount: 0 });
      expect((await host.undoEditCommand(scope)).result.status).toBe("accepted");
      expect((await host.redoEditCommand(scope)).result.status).toBe("accepted");
      expect((await host.createCreatorCheckpoint({ ...scope, promoteToRevision: true })).committedRevision).toBe(2);
      expect((await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slotId)).toMatchObject({
        adoptedPath: outputPath, adoptedHash: hash, provenance: { source: "user-upload", license: "user-supplied" },
      });
    } finally { await host.closeProject(); }
  }));

  it("drops only a stale event proposal when another verified edit wins before promotion", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope, base } = await setup(host);
      const slotId = snap.assetsManifest!.slots.find(s => s.audioEvent)!.slotId;
      const session = (host as unknown as { activeCreatorSession: CreatorSession }).activeCreatorSession;
      const capture = session.captureForPromotion.bind(session);
      const sourceFilePath = path.join(path.dirname(snap.workspaceDir), "winner.wav");
      const req = { ...base, slotId, preset: "hit" as const, seed: 88 };
      const wav = await host.synthesizeProceduralAudio({ ...req, adoptIntoProject: false });
      const bytes = Buffer.from(wav.wavDataUrl.split(",")[1]!, "base64");
      await writeFile(sourceFilePath, bytes);
      // The winner owns exactly the same bytes and path. Removing by hash would destroy it.
      const spy = vi.spyOn(session, "captureForPromotion");
      spy.mockImplementationOnce(async start => {
        const winner = await host.adoptVerifiedAssetToSession({ ...scope, slotId, sourceFilePath });
        expect(winner.result.status).toBe("accepted");
        return capture(start);
      });
      await expect(host.synthesizeProceduralAudio({ ...req, adoptIntoProject: true })).rejects.toThrow(/changed/);
      expect(spy).toHaveBeenCalledOnce();
      const after = await host.getCreatorSessionState(scope);
      expect(after).toMatchObject({ dirty: true, documentRevision: 1, undoCount: 1, redoCount: 0 });
      const slot = after.documentView.assetSlots.find(s => s.slotId === slotId)!;
      expect(slot.adoptedHash).toBe(sha256Hex(bytes));
      expect(await readFile(path.join(snap.workspaceDir, ".pressmake/staged-assets", slot.adoptedHash, slot.adoptedPath))).toEqual(bytes);
      expect((await host.undoEditCommand(scope)).result.status).toBe("accepted");
      await host.closeProject();
      const cold = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
      const live = { ...scope, projectSessionId: cold.projectSessionId };
      expect((await host.redoEditCommand(live)).result.status).toBe("accepted");
      expect((await host.createCreatorCheckpoint({ ...live, promoteToRevision: true })).committedRevision).toBe(2);
      expect((await host.getProjectState()).assetsManifest!.slots.find(s => s.slotId === slotId)?.provenance.source).toBe("user-upload");
      const outZipPath = path.join(path.dirname(snap.workspaceDir), "winner.zip");
      await host.exportRevisionZip({ ...live, revision: 2, outZipPath });
      expect(extractZipEntries(await readFile(outZipPath)).get(slot.adoptedPath)?.equals(bytes)).toBe(true);
    } finally { await host.closeProject(); }
  }));

  it.each([
    ["phaser-2d", "pixel-dash", "hero-fox"],
    ["three-3d", "unbound-nightline", "wet-road-albedo"],
  ] as const)("keeps workshop audio through an unrelated image save and a cold undo in %s", cases.run(async (engineId, skeletonId, imageSlot) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-event-"));
    dirs.push(root);
    const dir = path.join(root, "project");
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const project = await host.createProject({ engineId, skeletonId, name: "Audio history", targetDir: dir, autoBootstrapV1: false });
      const projectId = project.project.projectId;
      let scope = { projectId, projectSessionId: project.projectSessionId };
      expect((await host.ensureV1Bootstrapped(scope))?.committed).toBe(true);
      const initial = (await host.getProjectState()).assetsManifest!.slots.find(s => s.audioEvent)!;
      const slotId = initial.slotId;
      const base = async () => {
        const { pointers } = await host.getProjectState();
        return { ...scope, expectedRevision: pointers.previewRev!, expectedCasVersion: pointers.casVersion };
      };
      const upload = async (id: string, file: string, bytes: Buffer) => {
        const sourceFilePath = path.join(root, file);
        await writeFile(sourceFilePath, bytes);
        expect((await host.importAndAdoptLocalAsset({ ...await base(), sourceFilePath, slotId: id })).committed).toBe(true);
      };
      const sample = async (frequencyHz: number) => {
        const take = await host.synthesizeProceduralAudio({ ...scope, preset: "jump", frequencyHz, adoptIntoProject: false });
        return Buffer.from(take.wavDataUrl.split(",")[1]!, "base64");
      };
      await upload(slotId, "A.wav", await sample(710));
      const result = await host.synthesizeProceduralAudio({
        ...await base(), slotId, preset: "coin", seed: 3, frequencyHz: 1220,
        adoptIntoProject: true, outputPath: "assets/audio/selected.wav",
      });
      expect(result.committed).toBe(true);
      const hash = sha256Hex(Buffer.from(result.wavDataUrl.split(",")[1]!, "base64"));
      const check = async () => {
        const manifest = (await host.getProjectState()).assetsManifest!;
        expect(manifest.slots.find(s => s.slotId === slotId)).toMatchObject({
          adoptedHash: hash, adoptedPath: result.outputPath, audioEvent: initial.audioEvent,
          provenance: { source: "procedural", provider: "pressmake-synth" },
        });
        const doc = (await host.getCreatorSessionState(scope)).documentView;
        expect(doc.assetSlots.find(s => s.slotId === slotId)?.adoptedHash).toBe(hash);
        expect(sha256Hex(await readFile(path.join(dir, result.outputPath!)))).toBe(hash);
      };
      await check();
      const width = engineId === "phaser-2d" ? 192 : 128;
      await upload(imageSlot, "new.png", Buffer.from(encodePngRgba({ width, height: 128, rgba: new Uint8Array(width * 128 * 4).fill(83) })));
      await check();
      await upload(slotId, "B.wav", await sample(1380));
      await host.closeProject();
      const opened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
      scope = { projectId, projectSessionId: opened.projectSessionId };
      const undo = await host.undoEditCommand(scope);
      expect(undo.result.status).toBe("accepted");
      expect(undo.snapshot.documentView.assetSlots.find(s => s.slotId === slotId)?.adoptedHash).toBe(hash);
      expect((await host.createCreatorCheckpoint({ ...scope, promoteToRevision: true })).ok).toBe(true);
      await check();
    } finally {
      await host.closeProject();
    }
  }), 60_000);

  it("inspects pixel art read-only, commits processed sprites with synced assets.manifest.json, and previews/adopts procedural WAV SFX", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const { snap, scope } = await setup(host);
      const slot = snap.assetsManifest?.slots.find((s) => s.adoptedPath.endsWith(".png"));
      expect(slot).toBeDefined();

      // 1. Read-only pixel-art inspection does NOT increment revision
      const checkBefore = await host.checkWorkspacePixelArt({
        ...scope,
        relPath: slot!.adoptedPath,
        expectedWidth: 300,
        expectedHeight: 301,
      });
      expect(checkBefore.width).toBeGreaterThan(0);
      expect(checkBefore.passed).toBe(false);
      expect(checkBefore.items).toContainEqual(expect.objectContaining({ id: "size", status: "fail", expected: "300×301" }));
      const afterCheck = await host.getProjectState();
      expect(afterCheck.pointers.previewRev).toBe(1);

      // 2. Verified image processing updates slot file AND syncs assets.manifest.json hash + dimensions
      const proc = await host.processWorkspaceImage({
        ...scope,
        op: "resize",
        inputPath: slot!.adoptedPath,
        width: 96,
        height: 96,
        interpolation: "nearest",
        expectedRevision: afterCheck.pointers.previewRev!,
        expectedCasVersion: afterCheck.pointers.casVersion,
      });
      expect(proc.committed).toBe(true);
      expect(proc.revision?.revision).toBe(2);

      const diskPng = await readFile(path.join(snap.workspaceDir, slot!.adoptedPath));
      const decoded = decodePngRgba(diskPng);
      expect(decoded.width).toBe(96);
      expect(decoded.height).toBe(96);
      const manifestRaw = JSON.parse(await readFile(path.join(snap.workspaceDir, "src/assets.manifest.json"), "utf8"));
      const manifest = AssetsManifestSchema.parse(manifestRaw);
      const updatedSlot = manifest.slots.find((s) => s.slotId === slot!.slotId)!;
      expect(updatedSlot.adoptedHash).toBe(sha256Hex(diskPng));
      expect(updatedSlot.expectedWidth).toBe(96);
      expect(updatedSlot.expectedHeight).toBe(96);

      // 3. Procedural audio preview (adoptIntoProject=false) -> ZERO disk writes or revision bump
      const previewAudio = await host.synthesizeProceduralAudio({
        ...scope,
        preset: "coin",
        durationSec: 0.2,
        frequencyHz: 520,
        seed: 7,
        adoptIntoProject: false,
      });
      expect(previewAudio.wavDataUrl.startsWith("data:audio/wav;base64,")).toBe(true);
      expect(previewAudio.committed).toBeUndefined();
      const afterPreview = await host.getProjectState();
      expect(afterPreview.pointers.previewRev).toBe(2);

      // 4. Procedural audio adopt (adoptIntoProject=true) -> writes .wav & commits v3
      const adoptedAudio = await host.synthesizeProceduralAudio({
        ...scope,
        preset: "jump",
        durationSec: 0.22,
        frequencyHz: 440,
        seed: 9,
        outputPath: "assets/audio/sfx_jump.wav",
        adoptIntoProject: true,
        expectedRevision: afterPreview.pointers.previewRev!,
        expectedCasVersion: afterPreview.pointers.casVersion,
      });
      expect(adoptedAudio.committed).toBe(true);
      expect(adoptedAudio.revision?.revision).toBe(3);
      const wavDisk = await readFile(path.join(snap.workspaceDir, "assets/audio/sfx_jump.wav"));
      expect(wavDisk.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wavDisk.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(encodePngRgba(decoded).byteLength).toBeGreaterThan(32);

      const audioSlot = {
        slotId: "workshop-sfx", kind: "audio", label: "Workshop sound",
        adoptedHash: sha256Hex(wavDisk), adoptedPath: adoptedAudio.outputPath,
        provenance: { source: "procedural", license: "cc0-procedural" },
      };
      const beforeRegister = await host.getProjectState();
      const register = await host.submitManualFileEdit({
        ...scope,
        expectedRevision: 3,
        expectedCasVersion: beforeRegister.pointers.casVersion,
        edits: [{
          path: "src/assets.manifest.json",
          content: JSON.stringify({ ...manifest, slots: [...manifest.slots, audioSlot] }),
        }],
      });
      expect(register).toMatchObject({ committed: true, revision: { revision: 4 } });
      const beforeReplace = await host.getProjectState();
      const updatedAudio = await host.synthesizeProceduralAudio({
        ...scope, adoptIntoProject: true, preset: "coin", slotId: audioSlot.slotId,
        outputPath: "assets/audio/sfx_coin.wav", expectedRevision: 4,
        expectedCasVersion: beforeReplace.pointers.casVersion,
      });
      expect(updatedAudio).toMatchObject({ committed: true, revision: { revision: 5 } });
      const final = await host.getProjectState();
      const wav = await readFile(path.join(snap.workspaceDir, updatedAudio.outputPath!));
      expect(final.assetsManifest?.slots.find((s) => s.slotId === audioSlot.slotId)).toMatchObject({
        adoptedPath: updatedAudio.outputPath, adoptedHash: sha256Hex(wav),
        provenance: { source: "procedural", prompt: "preset:coin" },
      });
    } finally {
      await host.closeProject();
    }
  }));

  it.each(["image", "audio"] as const)("preserves external edits and added files before and during %s turns", cases.run(async (kind) => {
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    const run = vi.spyOn(playtest, "run");
    const host = new StudioHost({ playtest });
    try {
      const { snap, base } = await setup(host);
      run.mockClear();
      const source = path.join(snap.workspaceDir, "src/main.ts");
      const original = await readFile(source, "utf8");
      const edited = `${original}\n// external editor output\n`;
      const added = path.join(snap.workspaceDir, "src/external-note.txt");
      const outputPath = kind === "image" ? "assets/workshop-output.png" : "assets/audio/workshop-output.wav";
      const output = path.join(snap.workspaceDir, outputPath);
      const execute = async () => kind === "image"
        ? host.processWorkspaceImage({ ...base, op: "trim", inputPath: "assets/hero-fox.png", outputPath })
        : (await host.synthesizeProceduralAudio({ ...base, preset: "coin", adoptIntoProject: true, outputPath })).turnResult;

      await writeFile(source, edited);
      await writeFile(added, "external file");
      const conflict = { committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT" };
      await expect(execute()).resolves.toMatchObject(conflict);
      expect(run).not.toHaveBeenCalled();
      expect(await readFile(source, "utf8")).toBe(edited);
      expect(await readFile(added, "utf8")).toBe("external file");
      await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(source, original);
      await rm(added);
      run.mockImplementationOnce(async (params) => {
        const evidence = await pass(params);
        await writeFile(added, "added during playtest");
        return evidence;
      });
      await expect(execute()).resolves.toMatchObject(conflict);
      expect(run).toHaveBeenCalledOnce();
      expect(await readFile(source, "utf8")).toBe(original);
      expect(await readFile(added, "utf8")).toBe("added during playtest");
      await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: base.expectedCasVersion });
    } finally {
      await host.closeProject();
    }
  }));

  it("reports an audio commit awaiting disk sync and refuses to reconcile it on the next workshop write", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, base, scope } = await setup(host);
      const restore = vi.spyOn(LocalCasStore.prototype, "restoreSource");
      let pending;
      try {
        restore.mockImplementationOnce(async (_rev, _target, opts) => {
          await opts?.beforeApply();
          throw new Error("injected failure during live workspace restore");
        });
        pending = await host.synthesizeProceduralAudio({ ...base, preset: "coin", adoptIntoProject: true });
      } finally {
        restore.mockRestore();
      }
      expect(pending).toMatchObject({ committed: true, workspaceSyncPending: true, revision: { revision: 2 } });
      const current = await host.getProjectState();
      expect(current.syncState.pendingSyncSourceRev).toBe(pending.revision?.sourceRev);
      expect(current.syncState.syncedCasVersion).toBe(base.expectedCasVersion);
      const pendingOutput = path.join(snap.workspaceDir, pending.outputPath!);
      await expect(lstat(pendingOutput)).rejects.toMatchObject({ code: "ENOENT" });
      const external = path.join(snap.workspaceDir, "assets/external.txt");
      await writeFile(external, "preserve while sync is pending");
      const next = { ...scope, expectedRevision: 2, expectedCasVersion: current.pointers.casVersion };
      const rejected = { committed: false, errorCode: "MANUAL_EDIT_CONFLICT", errorMessage: expect.stringMatching(/synchronization is pending/) };
      await expect(host.processWorkspaceImage({ ...next, op: "trim", inputPath: "assets/hero-fox.png" }))
        .resolves.toMatchObject(rejected);
      const audio = await host.synthesizeProceduralAudio({ ...next, preset: "jump", adoptIntoProject: true });
      expect(audio.turnResult).toMatchObject(rejected);
      expect(await readFile(external, "utf8")).toBe("preserve while sync is pending");
      await expect(lstat(pendingOutput)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers.casVersion).toBe(next.expectedCasVersion);

      const recovered = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
      expect(recovered.syncState).toMatchObject({ pendingSyncSourceRev: null, syncedCasVersion: next.expectedCasVersion });
      expect(recovered.workspaceBackupDir).toMatch(/^\.pressmake\/restore-[^/]+\/backup$/);
      expect(await readFile(path.join(snap.workspaceDir, recovered.workspaceBackupDir!, "assets/external.txt"), "utf8"))
        .toBe("preserve while sync is pending");
      expect((await lstat(pendingOutput)).isFile()).toBe(true);
    } finally {
      await host.closeProject();
    }
  }));

  it("reconciles every grid frame that overwrites a registered slot by file identity", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope, base } = await setup(host);
      const grid = { op: "grid_split" as const, outputDir: "assets/frames", prefix: "boat", cols: 2, rows: 1 };
      const split = await host.processWorkspaceImage({ ...base, ...grid, inputPath: "assets/hero-fox.png" });
      const framePaths = ["assets/frames/boat_00.png", "assets/frames/boat_01.png"];
      expect(split).toMatchObject({ committed: true, processResult: { frames: framePaths } });
      const slots = await Promise.all(framePaths.map(async (adoptedPath, n) => ({
        slotId: `boat-frame-${n}`, kind: "sprite", label: `Frame ${n}`, adoptedPath,
        adoptedHash: sha256Hex(await readFile(path.join(snap.workspaceDir, adoptedPath))),
        expectedWidth: 32, expectedHeight: 64, provenance: { source: "procedural", license: "MIT" },
      })));
      const splitSnap = await host.getProjectState();
      const register = await host.submitManualFileEdit({
        ...scope, expectedRevision: 2, expectedCasVersion: splitSnap.pointers.casVersion,
        edits: [{
          path: "src/assets.manifest.json",
          content: JSON.stringify({ schemaVersion: 1, slots: [...snap.assetsManifest!.slots, ...slots] }),
        }],
      });
      expect(register).toMatchObject({ committed: true });
      const registered = await host.getProjectState();
      const caseInsensitive = await lstat(path.join(snap.workspaceDir, framePaths[0]!.toUpperCase())).then(
        () => true,
        (err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return false; throw err; },
      );
      const target = caseInsensitive ? { outputDir: grid.outputDir.toUpperCase(), prefix: grid.prefix.toUpperCase() } : {};
      const overwritten = await host.processWorkspaceImage({
        ...scope, expectedRevision: 3, expectedCasVersion: registered.pointers.casVersion,
        ...grid, ...target, inputPath: "assets/title-backdrop.png",
      });
      const outputPaths = framePaths.map((rel) => caseInsensitive ? rel.replace(/\.png$/, "").toUpperCase() + ".png" : rel);
      expect(overwritten).toMatchObject({ committed: true, processResult: { frames: outputPaths, frameWidth: 320, frameHeight: 360 } });
      const final = await host.getProjectState();
      for (const old of slots) {
        const bytes = await readFile(path.join(final.workspaceDir, old.adoptedPath));
        expect(sha256Hex(bytes)).not.toBe(old.adoptedHash);
        expect(final.assetsManifest?.slots.find((s) => s.slotId === old.slotId)).toMatchObject({
          adoptedHash: sha256Hex(bytes), adoptedPath: old.adoptedPath, expectedWidth: 320, expectedHeight: 360,
        });
      }
    } finally {
      await host.closeProject();
    }
  }));

  it("rejects untracked paths, out-of-range dimensions, and invalid audio concurrency or slot references", cases.run(async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, base, scope } = await setup(host);
      const image = { ...base, inputPath: "assets/hero-fox.png" };
      await expect(host.processWorkspaceImage({ ...image, op: "trim", outputPath: "dist/workshop.png" }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      await expect(host.processWorkspaceImage({ ...image, op: "grid_split", outputDir: "OUT", cols: 2 }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      const max = MAX_PIXEL_ART_TARGET_DIMENSION;
      expect(ProcessWorkspaceImageRequestSchema.safeParse({ ...image, op: "fix_pixel_art", targetWidth: max }).success).toBe(true);
      await expect(host.processWorkspaceImage({ ...image, op: "fix_pixel_art", targetWidth: max + 1 }))
        .rejects.toThrow(/512/);

      const request = { ...base, preset: "coin" as const, adoptIntoProject: true };
      await expect(host.synthesizeProceduralAudio({ ...request, outputPath: "build/no.wav" }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      await expect(host.synthesizeProceduralAudio({ ...scope, preset: "coin", adoptIntoProject: true }))
        .rejects.toThrow(/expectedRevision[\s\S]*expectedCasVersion/);
      await expect(host.synthesizeProceduralAudio({ ...request, expectedRevision: 0 }))
        .rejects.toThrow(/Stale revision/);
      await expect(host.synthesizeProceduralAudio({ ...request, expectedCasVersion: base.expectedCasVersion + 1 }))
        .rejects.toThrow(/Stale CAS version/);
      for (const slotId of ["missing-slot", "hero-fox"]) {
        await expect(host.synthesizeProceduralAudio({ ...request, slotId })).resolves.toMatchObject({
          committed: false, errorMessage: expect.stringMatching(/existing audio slot/),
        });
      }
      await expect(lstat(path.join(snap.workspaceDir, "assets/audio/sfx-coin.wav"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: base.expectedCasVersion });
    } finally {
      await host.closeProject();
    }
  }));
});
