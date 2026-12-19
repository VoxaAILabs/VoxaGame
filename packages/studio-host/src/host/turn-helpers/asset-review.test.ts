import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeImageRgba, encodePngRgba } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { buildAssetReview } from "./asset-review.js";

function fixture() {
  const bytes = encodePngRgba({ width: 8, height: 4, rgba: Uint8Array.from({ length: 128 }, (_, i) => i) });
  const sha = sha256Hex(bytes), artifact = "2".repeat(64);
  const dataUrl = "data:image/png;base64," + bytes.toString("base64");
  const frame = { bytes, slotLabel: "Frame 1" };
  const action = { tick: 7, sha256Hex: sha, path: "evidence/quality-desktop-action.png" };
  const surface = { mesh: "part", material: "coat", bounds: [0.25, 0.25, 0.75, 0.75], modelHash: "3".repeat(64) };
  const report = { viewportId: "desktop", actionFrame: { ...action }, probeDetected: true,
    modelSurfaces: [surface, { ...surface, mesh: "small", modelHash: undefined, bounds: [0, 0, 0.25, 0.25] }] };
  const params = {
    sourceRev: "first", artifactDigestHex: artifact, frames: [frame], targets: [],
    userAttachments: [{ id: "screen", dataUrl }, { id: "reference", dataUrl }],
    models: [{ slotId: "main", seed: 91, retainedScriptPath: "art-source/version/source.py",
      observedByViewport: [{ hash: surface.modelHash, viewport: "desktop" }] }],
    manifest: { artifactDigestHex: artifact, frames: [action] },
    evidence: { artifactDigestHex: artifact, sceneAudit: { viewports: [report] },
      visualAssessment: { artifactDigestHex: artifact, viewportEvidence: [{ viewportId: "desktop", action }] } },
  } as unknown as Parameters<typeof buildAssetReview>[0];
  return { params, report, dataUrl, bytes, sha };
}

it("joins the exact shot and editable version, retains originals, and crops in source pixels", async () => {
  const { params, report, sha } = fixture();
  const before = JSON.stringify(params);
  const { handoff, crops } = await buildAssetReview(params);
  expect(JSON.stringify(params)).toBe(before);
  expect(handoff.references).toEqual([{ number: 1, sha256Hex: sha }]);
  expect(handoff.focus[0]).toMatchObject({ id: "main", observedViews: 1, projectedArea: 0.25,
    source: { seed: 91, copyFromReadOnly: "art-source/version/source.py" },
    detail: { sha256Hex: sha, pixels: { x: 2, y: 1, width: 4, height: 2 } } });
  const decoded = decodeImageRgba(Buffer.from(crops[0]!.dataUrl.split(",")[1]!, "base64"));
  expect([...decoded.rgba]).toEqual([...Array.from({ length: 16 }, (_, i) => 40 + i), ...Array.from({ length: 16 }, (_, i) => 72 + i)]);
  report.actionFrame.tick++;
  expect((await buildAssetReview(params)).crops).toHaveLength(0);
  expect((await buildAssetReview({ ...params, artifactDigestHex: "4".repeat(64) })).handoff.focus).toEqual([]);
});

it("prioritizes a reported defect over estimated exposure only on the same source", async () => {
  const { params, sha } = fixture();
  const coverage = { sourceRev: params.sourceRev, intentDigestHex: "a".repeat(64), items: [{
    id: "goal", sourceId: "brief", quote: "rim", kind: "subject" as const, status: "defect" as const,
    observation: "Rim clips", frames: ["Frame 1"], digests: [sha],
    region: [0.5, 0, 0.75, 0.5] as [number, number, number, number],
  }] };
  const result = await buildAssetReview({ ...params, coverage });
  expect(result.handoff.focus[0]).toMatchObject({ id: "goal", detail: {
    sha256Hex: sha, attachment: "Detail 1", pixels: { x: 4, y: 0, width: 2, height: 2 },
  } });
  expect((await buildAssetReview({ ...params, sourceRev: "other", coverage }))
    .handoff.focus.some(f => f.id === "goal")).toBe(false);
});

it("keeps a reviewer-marked 2D action detail without requiring a 3D part study", async () => {
  const { params } = fixture();
  const bytes = encodePngRgba({ width: 8, height: 4, rgba: new Uint8Array(128).fill(128) });
  const sha = sha256Hex(bytes);
  const experience = { artifactDigestHex: params.artifactDigestHex, sourceRev: params.sourceRev,
    actions: [{ id: "fold", action: "fold", viewportId: "desktop", basis: "declared", mode: "motion",
      status: "observed", frames: [params.frames[0]!.bytes, bytes, Buffer.from("other")].map((bytes, i) =>
        ({ bytes, role: ["before","peak","after"][i], atMs: i * 100, uncertaintyMs: 5 })) }],
    frames: [], views: [], issues: [] } as unknown as import("./experience-review.js").CheckedExperience;
  const coverage = { sourceRev: params.sourceRev, intentDigestHex: "a".repeat(64), items: [{
    id: "clip", sourceId: "brief", quote: "tip", kind: "subject" as const, status: "defect" as const,
    during: "fold", aspect: "shape" as const, observation: "Torn corner", frames: ["Frame 2"], digests: [sha],
    sequence: { viewport: "desktop", mode: "motion" as const, planDigestHex: "c".repeat(64) },
    region: [0, 0, 0.5, 0.5] as [number, number, number, number],
  }] };
  expect((await buildAssetReview({ ...params, experience, coverage })).handoff.focus[0]).toMatchObject({
    id: "clip", detail: { sha256Hex: sha, original: "Frame 2", attachment: "Detail 1" },
  });
});

it("selects a late action for author review without renumbering or importing foreign captures", async () => {
  const { params } = fixture();
  const actions = Array.from({ length: 7 }, (_, i) => ({ id: "id-" + i, action: "move " + i,
    viewportId: "desktop", status: "insufficient", basis: "mapped", frames: [] }));
  const experience = { artifactDigestHex: params.artifactDigestHex, actions, frames: [], views: [], issues: [] } as unknown as import("./experience-review.js").CheckedExperience;
  const priority = { ...params, actionTargets: ["move 6"], experience };
  expect((await buildAssetReview(priority)).priorityActionIds).toEqual(["id-6"]);
  expect((await buildAssetReview({ ...priority, experience: { ...experience, artifactDigestHex: "0".repeat(64) } }))
    .priorityActionIds).toEqual([]);
});

it("uses the selected stage, even without a 3D probe, without replacing a reference at capacity", async () => {
  const { params, dataUrl } = fixture();
  const input = { ...params, evidence: undefined, targets: ["other"], stageScreenshotDataUrl: dataUrl,
    selectedObject: { objectId: "handle", sceneId: "desk", kind: "sprite", label: "handle",
      screenBounds: { x: 0.5, y: 0, w: 0.5, h: 1 } } };
  expect((await buildAssetReview(input)).handoff.focus[0]).toMatchObject({ id: "handle", selected: true,
    detail: { original: "selected stage", pixels: { x: 4, y: 0, width: 4, height: 4 } } });
  const full = await buildAssetReview({ ...input, userAttachments: Array(16).fill(params.userAttachments[0]) });
  expect(full.crops).toHaveLength(0);
  expect(full.handoff.references).toHaveLength(15);
});

it("keeps measurements for repeated submeshes without flooding author input with the same model", async () => {
  const { params, report } = fixture();
  report.modelSurfaces[1]!.modelHash = report.modelSurfaces[0]!.modelHash;
  const review = await buildAssetReview({ ...params, models: [] });
  expect(review.handoff.focus).toHaveLength(2);
  expect(review.crops).toHaveLength(1);
  expect(review.handoff.focus[0]!.detail?.mesh).toBe("part");
  const targeted = await buildAssetReview({ ...params, models: [], targets: ["small"] });
  expect(targeted.handoff.focus[0]!.detail?.mesh).toBe("small");
  expect(targeted.crops).toHaveLength(1);
});

it("pairs an alternate quality capture with its detail, rejecting symlinks and changed bytes", async () => {
  const { params, bytes } = fixture();
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "review-"));
  const input = { ...params, evidenceDir: root, frames: [], userAttachments: [] };
  const filename = path.join(root, "quality-desktop-action.png");
  try {
    await writeFile(filename, bytes);
    const review = await buildAssetReview(input);
    expect(review.crops[0]!.name).toBe("Action desktop");
    expect(review.crops).toHaveLength(3);
    await writeFile(filename, "changed");
    expect((await buildAssetReview(input)).crops).toEqual([]);
    await rm(filename);
    await writeFile(filename + ".orig", bytes);
    await symlink(filename + ".orig", filename);
    expect((await buildAssetReview(input)).crops).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
