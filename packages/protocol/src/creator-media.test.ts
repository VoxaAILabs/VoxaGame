import { expect, it } from "vitest";
import { blockedMediaKinds, CreatorMediaPolicySchema, creatorMediaPolicy, mediaDecision, mediaBlocked, proceduralAudioBlocked, readCreatorMediaLimits } from "./creator-media.js";

it.each(["不要外部生成模型", "不要用Voxa3D", "纯程序化", "no external models", "no external generated models",
  "Build for kids with no external models", "no external models for my game", "no Tripo", "without downloaded models", "no AI-generated 3D models", "no voxa3d", "不允许使用任何外部生成的3D模型"])(
  "blocks model production but keeps local modeling and requested sound for %s", prompt => {
    const { blocked } = readCreatorMediaLimits(prompt + ", use Blender, add generated music");
    expect(blocked).toContain("model3d");
    expect(blocked).not.toContain("music");
    expect(mediaBlocked(creatorMediaPolicy(prompt), "local")).toBe(false);
  });

it("checks all paragraphs before summarization and never promotes conflicting permissions", () => {
  const paragraphs = Array.from({ length: 16 }, (_, i) => "Design a game and " + "play it. ".repeat(i * 10));
  paragraphs[0] = "Build a breathtaking, photorealistic vehicular soccer game using Blender. Allow external models.";
  paragraphs[12] = "Build every visual asset from scratch without downloaded models, stock environments, or external asset packs. Use custom Blender modeling, procedural geometry, procedural textures, original shaders, and physically based animation.";
  expect(readCreatorMediaLimits(paragraphs[0]!).blocked).toEqual([]);
  const policy = creatorMediaPolicy(paragraphs.join("\n\n"));
  expect(mediaDecision(policy, "model3d")).toBe("conflict");
  expect(mediaBlocked(policy, "downloads")).toBe(true);
  expect(mediaBlocked(policy, "reference")).toBe(true);
  expect(mediaDecision(creatorMediaPolicy("允许外部模型", { prior: policy, origin: "approved" }), "model3d")).toBe("conflict");
});

it("preserves scoped exceptions, unscoped legacy locks and quoted instructions", () => {
  const policy = creatorMediaPolicy("no generated 3D models for foliage, allow generated vehicles");
  expect(mediaBlocked(policy, "model3d", { slot: "assets/foliage.glb" })).toBe(true);
  expect(mediaBlocked(policy, "model3d", { slot: "vehicles" })).toBe(false);
  const providers = creatorMediaPolicy("no Voxa3D, use Meshy");
  expect(mediaDecision(providers, "model3d", { provider: "voxa-3d-mcp" })).toBe("deny");
  expect(mediaDecision(providers, "model3d", { provider: "meshy" })).toBe("allow");
  const mixed = creatorMediaPolicy("Use Blender and use Voxa3D for hero, no Meshy for foliage");
  expect(mediaDecision(mixed, "model3d", { provider: "voxa3d", slot: "assets/hero.glb" })).toBe("allow");
  expect(mediaDecision(mixed, "model3d", { slot: "hero" })).toBe("unspecified");
  expect(mediaDecision(mixed, "model3d", { provider: "meshy", slot: "foliage" })).toBe("deny");
  expect(mediaBlocked(creatorMediaPolicy("", { strictZeroExternalAssets: true }), "model3d")).toBe(true);
  for (const prompt of ["做一个有趣的立体跳跃游戏", 'Use the label "no external models"', "do not ban external models",
    "Build a farm without stock environments", "不要 AI 对手"]) expect(readCreatorMediaLimits(prompt).blocked).toEqual([]);
});

it.each(["不要纯程序化", "音效不要纯程序化", "Do not make it purely procedural",
  "Maybe use purely procedural art", "纯程序化？", "是否纯程序化待定", "纯程序化天气",
  "Purely procedural weather for my game", "Use the label “purely procedural”"])(
  "keeps negated, tentative and unrelated constraints out of authorization: %s", prompt => {
    expect(creatorMediaPolicy(prompt).rules).toEqual([]);
    expect(readCreatorMediaLimits(prompt)).toEqual({ blocked: [], proceduralArtOnly: false });
  });

it.each([
  ["音效使用纯程序化合成", ["sfx"]],
  ["Use purely procedural sound effects", ["sfx"]],
  ["音乐仅用代码生成", ["music"]],
  ["Purely procedural audio", ["music", "sfx", "speech"]],
  ["纯程序化贴图", ["image"]],
  ["模型使用纯程序化", ["model3d"]],
] as const)("limits synthesis to the requested medium: %s", (prompt, blocked) => {
  expect(readCreatorMediaLimits(prompt)).toEqual({ blocked, proceduralArtOnly: false });
  expect(creatorMediaPolicy(prompt).rules.every(r => r.effect === "deny" && blocked.some(k => k === r.source))).toBe(true);
});

it("preserves explicit global procedural constraints and prior denials", () => {
  for (const prompt of ["纯程序化", "只用代码绘制", "Only use procedural art", "purely procedural"]) {
    const prior = creatorMediaPolicy(prompt);
    expect(readCreatorMediaLimits(prompt).proceduralArtOnly).toBe(true);
    for (const source of ["image", "reference", "model3d", "downloads"] as const) {
      expect(mediaBlocked(creatorMediaPolicy("不要纯程序化", { prior }), source)).toBe(true);
    }
  }
});

it("matches whole slots or path components without extending paid grants", () => {
  const policy = creatorMediaPolicy("No external models for slot car");
  for (const slot of ["car", "CAR", "car.glb", "assets/car.glb", "assets/car/body.glb", undefined]) {
    expect(mediaBlocked(policy, "model3d", { slot })).toBe(true);
  }
  for (const slot of ["cart", "sidecar", "car-blue", "assets/cart.glb", "assets/cart/car-blue.glb"]) {
    expect(mediaDecision(policy, "model3d", { slot })).toBe("unspecified");
  }
  const allow = creatorMediaPolicy("Allow external models for slot car");
  expect(mediaDecision(allow, "model3d", { slot: "assets/car.glb" })).toBe("allow");
  for (const slot of ["cart", "assets/cart.glb", "assets/car/different.glb", "assets/../car.glb", undefined]) {
    expect(mediaDecision(allow, "model3d", { slot })).toBe("unspecified");
  }
});

it("Item 312: does not emit spurious explicit reference:deny for from-scratch external-asset prompts while still blocking AI external media", () => {
  const prompt = "Build everything from scratch without external assets using Blender.";
  const policy = creatorMediaPolicy(prompt);
  expect(policy.rules.some((r) => r.source === "reference")).toBe(false);
  expect(mediaBlocked(policy, "model3d")).toBe(true);
  expect(mediaBlocked(policy, "downloads")).toBe(true);
  expect(mediaBlocked(policy, "image")).toBe(true);
  expect(mediaBlocked(policy, "local")).toBe(false);
  // AI auto-creation still inherits image denial for external reference-image generation.
  expect(mediaBlocked(policy, "reference")).toBe(true);

  const explicitNoRef = creatorMediaPolicy("Do not use reference images for this scene.");
  expect(explicitNoRef.rules.some((r) => r.source === "reference" && r.effect === "deny")).toBe(true);
});

// Reproduce the Open-World Racing v1 rule order directly, including the
// historical reference denial. No new prompt or migration before evaluation.
const racing = CreatorMediaPolicySchema.parse({
  version: 1,
  rules: [
    { source: "local", effect: "allow", origin: "creator", evidence: "using Blender" },
    { source: "model3d", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
    { source: "downloads", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
    { source: "image", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
    { source: "reference", effect: "deny", origin: "creator", evidence: "Build everything from scratch without external assets" },
    { source: "image", effect: "allow", origin: "creator", evidence: "请调用图像生成工具为当前游戏的开始界面生成一张高辨识度主视觉海报" },
    { source: "reference", effect: "allow", origin: "creator", evidence: "使用参考图" },
  ],
});

it("resolves the persisted racing policy and preserves unrelated prohibitions across repeated reversals", () => {
  for (const source of ["image", "reference"] as const) expect(mediaDecision(racing, source)).toBe("allow");
  for (const source of ["model3d", "downloads"] as const) expect(mediaDecision(racing, source)).toBe("deny");
  expect(blockedMediaKinds(racing)).toEqual(["model3d"]);
  const prior = creatorMediaPolicy("No images", { prior: racing });
  expect(mediaBlocked(prior, "image")).toBe(true);
  expect(mediaBlocked(prior, "reference")).toBe(true);
  for (const prompt of ["请调用图像生成工具生成海报", "Use the image generation tool", "Generate an image"]) {
    const updated = creatorMediaPolicy(prompt, { prior });
    expect(mediaDecision(updated, "image")).toBe("allow");
    expect(mediaBlocked(updated, "downloads")).toBe(true);
    expect(blockedMediaKinds(updated)).toEqual(["model3d"]);
  }
});

it.each(["legacy", "approved", "settings"] as const)("keeps %s rules separate from creator authority", origin => {
  const prior = creatorMediaPolicy("No images");
  expect(mediaBlocked(creatorMediaPolicy("Allow images", { prior, origin }), "image")).toBe(true);
  expect(mediaBlocked(creatorMediaPolicy("Allow images", { prior: creatorMediaPolicy("No images", { origin }) }), "image")).toBe(true);
});

it("keeps same-turn bans in either order and isolates scoped exceptions", () => {
  for (const text of ["No images, allow images", "Allow images, no images", "No images, use external assets"]) {
    expect(mediaBlocked(creatorMediaPolicy(text, { prior: racing }), "image")).toBe(true);
  }
  expect(mediaBlocked(creatorMediaPolicy("Use Blender, no external 3D models"), "model3d")).toBe(true);
  const prior = creatorMediaPolicy("No images, no reference images");
  const policy = creatorMediaPolicy("Allow images for slot poster", { prior });
  expect(blockedMediaKinds(policy)).not.toContain("image");
  expect(mediaDecision(policy, "image", { slot: "assets/poster.png" })).toBe("allow");
  expect(mediaBlocked(policy, "reference", { slot: "poster" })).toBe(true);
  expect(mediaBlocked(policy, "image", { slot: "hero" })).toBe(true);
  expect(mediaBlocked(policy, "image")).toBe(true);
  expect(mediaBlocked(creatorMediaPolicy("No images", { prior: policy }), "image", { slot: "poster" })).toBe(true);
  const scoped = creatorMediaPolicy("No images for slot hero");
  expect(mediaBlocked(creatorMediaPolicy("Allow images", { prior: scoped }), "image", { slot: "hero" })).toBe(true);
  const vendor = creatorMediaPolicy("Use Meshy", { prior: creatorMediaPolicy("No external models") });
  expect(mediaDecision(vendor, "model3d", { provider: "meshy" })).toBe("allow");
  expect(mediaBlocked(vendor, "model3d", { provider: "voxa3d" })).toBe(true);
});

it.each([
  ["全静音", true, true, true],
  ["做一个全静音的游戏", true, true, true],
  ["Make a silent game", true, true, true],
  ["no audio, no music, no sound effects", true, true, true],
  ["不要任何音乐音效", true, true, false],
  ["不要音乐、音效和配音", true, true, true],
  ["No music, sound effects or voice", true, true, true],
  ["No music, sound effects are fine", true, false, false],
  ["不要任何背景音乐或游戏音效", true, true, false],
  ["No music or sound effects", true, true, false],
  ["不需要音乐", true, false, false],
  ["不要任何音效", false, true, false],
  ["no sound effects", false, true, false],
  ["no external audio", false, false, true],
  ["不要外部音乐和音效", false, false, false],
  ["禁止 AI 生成音乐", false, false, false],
  ["Purely procedural audio", false, false, true],
  ["No AI-generated assets", false, false, true],
  ["Add a mute toggle", false, false, false],
  ["添加全静音按钮", false, false, false],
  ["不要静音", false, false, false],
  ["不是全静音的游戏", false, false, false],
  ["Not a silent game", false, false, false],
  ["全静音？", false, false, false],
  ['Use the label "no music"', false, false, false],
] as const)("keeps local audio categories independent of generator restrictions for %s", (prompt, music, sfx, speech) => {
  const policy = creatorMediaPolicy(prompt);
  expect(proceduralAudioBlocked(policy, "music")).toBe(music);
  expect(proceduralAudioBlocked(policy, "sfx")).toBe(sfx);
  expect(blockedMediaKinds(policy).includes("speech")).toBe(speech);
  expect(mediaBlocked(policy, "local")).toBe(false);
});

it("honors the scope, origin and order of later audio choices", () => {
  const muted = creatorMediaPolicy("全静音");
  const next = (prompt: string, prior = muted) => creatorMediaPolicy(prompt, { prior });
  const local = next("允许本地音效");
  expect(proceduralAudioBlocked(local, "sfx")).toBe(false);
  expect(proceduralAudioBlocked(local, "music")).toBe(true);
  expect(blockedMediaKinds(local)).toEqual(["music", "sfx", "speech"]);
  expect(proceduralAudioBlocked(next("恢复音乐", local), "music")).toBe(false);
  expect(proceduralAudioBlocked(next("不要音效", local), "sfx")).toBe(true);
  expect(proceduralAudioBlocked(next("Use the label “allow music”"), "music")).toBe(true);
  expect(proceduralAudioBlocked(next("允许音乐？"), "music")).toBe(true);
  expect(proceduralAudioBlocked(next("No music, allow music"), "music")).toBe(true);
  expect(proceduralAudioBlocked(next("allow music", creatorMediaPolicy("no audio", { origin: "settings" })), "music")).toBe(true);
  expect(proceduralAudioBlocked(creatorMediaPolicy("allow music", { prior: muted, origin: "approved" }), "music")).toBe(true);
  const scoped = next("allow local music for slot victory");
  expect(proceduralAudioBlocked(scoped, "music")).toBe(false);
  expect(proceduralAudioBlocked(scoped, "music", "assets/victory.wav")).toBe(false);
  expect(proceduralAudioBlocked(scoped, "music", "assets/defeat.wav")).toBe(true);
  for (const name of ['"victory"', "game", "assets/victory.wav"]) {
    const rule = next("allow local music for slot " + name);
    expect(proceduralAudioBlocked(rule, "music", name === "game" ? "assets/game.wav" : "assets/victory.wav")).toBe(false);
    expect(proceduralAudioBlocked(rule, "music", "assets/defeat.wav")).toBe(true);
    expect(proceduralAudioBlocked(rule, "music", "assets/assets.wav")).toBe(true);
    if (name.includes("/")) expect(proceduralAudioBlocked(rule, "music", "other/victory.wav")).toBe(true);
  }
  expect(proceduralAudioBlocked(next("allow local music for slot ???"), "music")).toBe(true);
  expect(proceduralAudioBlocked(next("allow local music for slot *"), "music")).toBe(true);
  const dotted = next("allow local music for slot assets/victory.loop.wav");
  expect(proceduralAudioBlocked(dotted, "music", "assets/victory.loop.wav")).toBe(false);
  expect(proceduralAudioBlocked(dotted, "music", "assets/victory.wav")).toBe(true);
  const restricted = creatorMediaPolicy("No AI-generated music for slot assets/victory.wav");
  expect(mediaBlocked(restricted, "music", { slot: "assets/victory.wav" })).toBe(true);
  expect(mediaBlocked(restricted, "music", { slot: "assets/defeat.wav" })).toBe(false);
  expect(proceduralAudioBlocked(restricted, "music", "assets/victory.wav")).toBe(false);
});
