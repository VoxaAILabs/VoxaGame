import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { synthesizeProceduralWavBuffer } from "@pressmake/core";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";
import { openSlotFixture } from "./asset-slot-test-project.js";
import { CreatorSession } from "./creator-session.js";

it("keeps adjacent same-WAV edits distinct and refuses to infer a synth license from the shared file", async () => {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  try {
    const event = (await p.manifest()).slots.find(s => s.audioEvent)!;
    const { slotId } = event;
    const projectId = p.media.projectId;
    const open = (projectSessionEpoch: number) => CreatorSession.open({
      projectId, projectSessionEpoch, engineId: "phaser-2d", workspaceDir: p.project,
      assetAdoptionVerifier: p.media.assetAdoptionVerifier,
    });
    const synth = { source: "procedural" as const, license: "cc0-procedural", provider: "pressmake-synth", prompt: "preset:hit" };
    const upload = { source: "user-upload" as const, license: "user-supplied" };
    const adoptedPath = "assets/audio/shared.wav";
    const bytes = synthesizeProceduralWavBuffer({ preset: "hit", seed: 143 }).wavBuffer;
    const { contentHash } = await p.media.stageVerifiedAssetBytes(adoptedPath, bytes, synth);
    let session = await open(1);
    for (const [i, receipt] of [synth, upload, upload].entries()) {
      const assetId = "take-" + i;
      p.media.registerIntakeRecord({ assetId, projectId, slotId, adoptedPath, contentHash });
      const edit = await session.prepareAssetEdit();
      const result = await edit.dispatch({
        operationId: assetId, assetId, slotId, adoptedPath, contentHash, verificationSource: "asset_service_intake",
        source: "inspector", applyPolicy: "live", projectSessionEpoch: session.getEpoch(),
        expectedDocumentRevision: session.getDocumentRevision(),
      }, receipt);
      expect(result.result.status).toBe("accepted");
      await edit.publishDraft(() => {});
    }
    expect(session.getSnapshot().undoCount).toBe(2);
    session.close();
    session = await open(2);
    const current = () => session.getAudioReceipts().get(slotId)?.provenance;
    expect(current()).toEqual(upload);
    await session.undo();
    expect(current()).toEqual(synth);
    session.close();
    session = await open(3);
    await session.redo();
    expect(current()).toEqual(upload);
    session.close();
  } finally {
    p.media.close();
    await rm(p.root, { recursive: true, force: true });
  }
});

it.each([
  ["phaser-2d", "pixel-dash", "hero-fox"],
  ["three-3d", "unbound-nightline", "wet-road-albedo"],
] as const)("rebases only the legacy event edit in a dirty %s journal", async (engineId, skeletonId, imageId) => {
  const p = await openSlotFixture(engineId, skeletonId);
  try {
    const manifest = await p.manifest();
    const event = manifest.slots.find(s => s.audioEvent)!;
    const image = manifest.slots.find(s => s.slotId === imageId)!;
    const file = (name: string) => path.join(p.project, "src", name);
    const previous = { adoptedHash: event.adoptedHash, adoptedPath: event.adoptedPath };
    const assetSlots = [event, image].map(({ slotId, label, kind, adoptedPath, adoptedHash }) =>
      ({ slotId, label, kind, adoptedPath, adoptedHash }));
    await writeFile(file("editable-document.json"), JSON.stringify({ assetSlots }));
    const open = (projectSessionEpoch: number) => CreatorSession.open({
      workspaceDir: p.project, engineId, skeletonId, projectId: p.media.projectId, projectSessionEpoch,
      assetAdoptionVerifier: p.media.assetAdoptionVerifier,
    });
    let session = await open(1);
    const edit = async (slotId: string, assetId: string, adoptedPath: string, bytes: Buffer) => {
      const { contentHash } = await p.media.stageVerifiedAssetBytes(adoptedPath, bytes);
      p.media.registerIntakeRecord({ projectId: p.media.projectId, slotId, assetId, adoptedPath, contentHash });
      const result = await session.dispatchVerifiedAssetAdoption({
        operationId: assetId, assetId, slotId, adoptedPath, contentHash, verificationSource: "asset_service_intake",
        source: "inspector", applyPolicy: "live", projectSessionEpoch: session.getEpoch(),
        expectedDocumentRevision: session.getDocumentRevision(),
      });
      expect(result.result.status).toBe("accepted");
      return contentHash;
    };
    const art = await edit(imageId, "new-art", "assets/draft.png", await readFile(path.join(p.project, image.adoptedPath)));
    const b = await edit(event.slotId, "take-b", "assets/audio/b.wav", synthesizeProceduralWavBuffer({ preset: "hit" }).wavBuffer);
    session.close();
    // Recreate a legacy save: manifest S and a matching source receipt, but the
    // editable file and first pending inverse still refer to the prior take.
    const sealed = synthesizeProceduralWavBuffer({ preset: "coin" }).wavBuffer;
    event.adoptedPath = "assets/audio/sealed.wav";
    event.adoptedHash = sha256Hex(sealed);
    await writeFile(path.join(p.project, event.adoptedPath), sealed);
    await writeFile(file("assets.manifest.json"), JSON.stringify(manifest));
    const journal = path.join(session.getSessionDir(), "journal.json");
    const raw = JSON.parse(await readFile(journal, "utf8"));
    expect(raw.undoStack[1].inverseCommand.patch).toEqual(previous);
    raw.baseSourceRev = await computeTrackedSourceDigest(p.project);
    await writeFile(journal, JSON.stringify(raw));
    const binding = (id: string) => session.getSnapshot().documentView.assetSlots.find(s => s.slotId === id)!.adoptedHash;
    session = await open(2);
    expect(binding(event.slotId)).toBe(b);
    await session.undo();
    expect(binding(event.slotId)).toBe(event.adoptedHash);
    expect(binding(imageId)).toBe(art);
    session.close();
    session = await open(3);
    await session.redo();
    expect(binding(event.slotId)).toBe(b);
    await session.undo();
    expect(binding(event.slotId)).toBe(event.adoptedHash);
    expect(binding(imageId)).toBe(art);
    session.close();
  } finally {
    p.media.close();
    await rm(p.root, { recursive: true, force: true });
  }
});
