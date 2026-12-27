import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { encodePngRgba, listAvailableSkills } from "@pressmake/core";
import { creationMediaPolicy, readCreatorMediaLimits, type ProjectMeta, type UserPromptImageAttachment, type VisualReviewEvidenceManifest } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildRefinementTurnPrompt } from "../../director/fast-first-playable-director.js";
import { buildBlindVisualCriticPacket, type BlindVisualCriticPacket } from "../../verification/visual-critic.js";
import { buildRefinementSystemPrompt, refinementAttachments } from "./agent-turn.js";

let root: string;
const manifest: VisualReviewEvidenceManifest = {
  schemaVersion: 2, artifactDigestHex: "f".repeat(64), seed: 12, backend: "webgl2",
  viewport: { id: "desktop", width: 1280, height: 720 }, exposure: 1, qualityTier: "high", frames: [],
};
let packet: BlindVisualCriticPacket;
const png = (value: number) => encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([value, 100, 200, 255]) });
const image = (name: string): UserPromptImageAttachment => ({
  id: name, name, mediaType: "image/png", dataUrl: "data:image/png;base64," + png(75).toString("base64"),
});

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "author-shots-")));
  for (const [viewport, kind, cameraLabel] of [
    ["desktop", "clean_frame", "gameplay-start"], ["desktop", "burst_frame", "gameplay-before-input"],
    ["mobile", "hud_frame", "hud-action"], ["desktop", "clean_frame", "gameplay-action"],
  ] as const) {
    const tick = manifest.frames.length;
    const relPath = tick + ".png";
    const bytes = png(tick);
    await writeFile(path.join(root, relPath), bytes);
    manifest.frames.push({ id: viewport + "-" + tick, kind, cameraLabel, tick, timestampMs: tick, relPath, sha256Hex: sha256Hex(bytes) });
  }
  const built = await buildBlindVisualCriticPacket({ manifest, originalPrompt: "Explore.", evidenceBaseDir: root });
  if (!built.ok) throw new Error(built.reason);
  packet = built.packet;
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

function author(images?: UserPromptImageAttachment[], brief = "Explore.", policy = creationMediaPolicy(brief)) {
  const { shots, references, userAttachments } = refinementAttachments(packet.frames, manifest, images, policy);
  const prompt = buildRefinementTurnPrompt({ brief, shots, references, engineId: "three-3d",
    constraints: [], defects: [], unmetRequirementIds: [], directives: [], readyTools: [] });
  return { prompt, userAttachments };
}

it("pairs mixed creator slots with verified shot labels without touching the blind packet or uploading copies", () => {
  const before = JSON.stringify(packet);
  const images = [image("asset.png"), image("unsafe-name.png"), image("hud.webp")];
  const { prompt, userAttachments } = author(images, "图 2 用作场景构图。");
  expect(prompt).toContain("Reference 1 (asset) ↔ desktop clean_gameplay action Frame 4");
  expect(prompt).toContain("Reference 2 (scene) ↔ desktop clean_gameplay action Frame 4");
  expect(prompt).toContain("Reference 3 (UI) ↔ mobile hud_overlay action Frame 3");
  expect(prompt).toContain("Without camera intrinsics");
  expect(prompt).toContain("same seed, inputs, phase and viewport");
  expect(prompt).not.toContain("unsafe-name");
  expect(prompt).toContain('"frameLabels":["Frame 1","Frame 2","Frame 3","Frame 4"]');
  expect(userAttachments.slice(0, 4).map(a => [a.name, a.dataUrl])).toEqual(
    packet.frames.map(f => [f.slotLabel, "data:image/png;base64," + f.base64]));
  expect(userAttachments.slice(4)).toEqual(images);
  expect(JSON.stringify(packet)).toBe(before);
  expect(before).not.toMatch(/Author-only shot index|unsafe-name/);
});

it("uses the actual selected packet order even when critic sampling reordered the manifest", async () => {
  const built = await buildBlindVisualCriticPacket({ manifest, originalPrompt: "Explore.", evidenceBaseDir: root, maxFrames: 2 });
  if (!built.ok) throw new Error(built.reason);
  const { shots } = refinementAttachments(built.packet.frames, manifest, [image("UI.png")], creationMediaPolicy(""));
  expect(shots[1]).toEqual({ width: 1, height: 1, label: "Frame 2", role: "hud_overlay", viewport: "mobile", phase: "action" });
});

it("distinguishes an authorized single asset from image generation and avoids guessing unknown roles", () => {
  expect(author([image("hero_3d.png")], "不生图").prompt).toContain("Reference 1 (asset)");
  expect(author([image("IMG_1234.png")]).prompt).toMatch(/Reference 1 \(unclassified\).*Frame 4.*Frame 3/);
  expect(author([image("hero.png")], "No paid assets. No downloads.").prompt).toContain("Reference 1 (asset)");
  expect(author([image("scene.png")], "Reference 1 is a UI example").prompt).toContain("Reference 1 (UI)");
});

it("keeps original reference numbers across missing slots", () => {
  const second = image("scene.png");
  const { userAttachments, prompt } = author([{ ...image("hero.png"), dataUrl: "" }, second]);
  expect(userAttachments.slice(4)).toEqual([second]);
  expect(prompt).not.toContain("Reference 1 (");
  expect(prompt).toContain("Reference 2 (scene)");
});

it("falls back to brief and real frames without references or when project policy excludes them", () => {
  const images = [image("scene.png")];
  for (const { prompt, userAttachments } of [
    author(), author([{ ...images[0]!, dataUrl: "" }]), author(images, "禁止外部资产"), author(images, "不生图，禁止外部资产"),
    author(images, "No reference images"), author(images, "Explore.", creationMediaPolicy("", { strictZeroExternalAssets: true })),
  ]) {
    expect(prompt).toContain("original brief and numbered gameplay baseline");
    expect(prompt).not.toContain("Author-only shot index");
    expect(userAttachments).toHaveLength(4);
  }
});

it("injects concise Project Craft Skills and three-3d-creator edit guidance into targeted-refinement systemPrompt while enforcing media limits", async () => {
  const engineSkillsDir = path.resolve(import.meta.dirname, "../../../../engines/three-3d/skills");
  const loadedSkills = await listAvailableSkills({ engineSkillsDir, engineId: "three-3d" });
  const originalPrompt = "做一款原创的写实 3D 第一人称现代军事射击游戏。不要生图，禁止外部 3D 模型。近景手臂和换弹动作要经得起近看。";
  const mediaPolicy = creationMediaPolicy(originalPrompt);
  const { blocked } = readCreatorMediaLimits(originalPrompt, mediaPolicy);
  const project: ProjectMeta = {
    projectId: "pm-g2-refine-skills",
    name: "Harbor FPS",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    lookPreset: "standard-pbr",
    servingProfile: "standard-static",
    createdAt: "2026-12-20T00:00:00.000Z",
    mediaPolicy,
  };
  const systemPrompt = buildRefinementSystemPrompt({
    originalPrompt,
    selectedDefects: [{
      targetSlotOrModule: "第一人称手臂、手套模型及握持姿态",
      observedProblem: "手套轮廓过于圆整，指节分离不足，换弹近景握持存在穿插。",
    }],
    loadedSkills,
    project,
    mediaPolicy,
    blockedMediaKinds: blocked,
  });

  expect(systemPrompt).toContain("Refine the whole candidate as needed.");
  expect(systemPrompt).toContain("Project Craft Skills");
  expect(systemPrompt).toContain("addChain");
  expect(systemPrompt).toContain("createHingeChain");
  expect(systemPrompt).toContain("measureMeshClearance");
  expect(systemPrompt).toContain("createSocketFollower");
  expect(systemPrompt).toContain("createSurfaceStudy");
  expect(systemPrompt).toContain("three-3d-creator/references/live-growth-workflow.md");
  // Blocked media limits remain enforced inside the scoped skills block.
  expect(systemPrompt).not.toMatch(/\bgenerate_(?:image|ui_skin|3d_model)\b/);
});
