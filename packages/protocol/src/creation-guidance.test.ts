import { expect, it } from "vitest";
import { formatCreatorMediaLimits, mediaBlocked } from "./creator-media.js";
import { creationMediaPolicy, projectMediaPolicy, EXPERIENCE_PROBE_RULE, firstPlayablePolicy, lightingGaps, parseCreationConstraints, renderCreationRules, requiresRealisticLighting } from "./creation-guidance.js";
import type { PlaytestEvidence } from "./playtest.js";

it("orders the sealed brief before persisted decisions and the latest edit", () => {
  const original = "Build everything from scratch without external assets. No paid assets.";
  const stored = creationMediaPolicy("Use the image generation tool", { prior: creationMediaPolicy("No images") });
  const reopened = projectMediaPolicy(original, stored);
  const next = creationMediaPolicy("Polish the controls", { prior: reopened });
  expect(mediaBlocked(next, "image")).toBe(false);
  expect(mediaBlocked(next, "model3d")).toBe(true);
  expect(mediaBlocked(next, "music")).toBe(true);
  expect(formatCreatorMediaLimits([], next)).not.toMatch(/prohibited for: [^.]*image/);
  const revoked = creationMediaPolicy("No paid assets", { prior: next });
  expect(mediaBlocked(revoked, "image")).toBe(true);
  expect(mediaBlocked(projectMediaPolicy(original, revoked), "image")).toBe(true);
});

it("targets lighting contradictions in realistic 3D briefs without changing stylized or 2D projects", () => {
  for (const prompt of ["Build a photorealistic aviary", "Realistic PBR, no unlit materials", "写实动态光影，拒绝卡通风", "展馆使用 PBR 材质和动态光影", "A pond with reflections"]) {
    expect(requiresRealisticLighting(prompt)).toBe(true);
    expect(firstPlayablePolicy("deep-aaa", true, prompt).presentation).toContain("lookSpec");
    expect(firstPlayablePolicy("deep-aaa", false, prompt).presentation).toBe("");
  }
  for (const prompt of ["unlit neon art", "像素风，非写实", "cartoon with reflections", "non-realistic landscape"]) {
    expect(requiresRealisticLighting(prompt)).toBe(false);
  }
  const audit = { probeDetected: true, viewportId: "desktop", unlitOpaqueWorldTriangleRatio: 0.8773,
    shadowMapEnabled: false, activeShadowLightCount: 0, environmentActive: false };
  const check = (overrides: object) => lightingGaps({ artifactDigestHex: "a".repeat(64),
    sceneAudit: { probeDetected: true, viewports: [{ ...audit, ...overrides }] } } as PlaytestEvidence);
  expect(check({})[0]).toContain("88%");
  expect(check({ unlitOpaqueWorldTriangleRatio: 0.12, activeLightCount: 2, environmentActive: true,
    roughnessLayers: 3, contactShadowObserved: true })).toEqual([]);
});

it("renders each rule once per request with its origin, preserving opaque system content", () => {
  const rule = { source: "core" as const, ...EXPERIENCE_PROBE_RULE };
  const first = renderCreationRules([rule, { ...rule, source: "director", text: "duplicate" }]);
  expect(first).toEqual({ text: rule.text, sources: [{ id: "playable.probe", source: "core" }] });
  expect(renderCreationRules([rule], first.text).text).toBe(first.text);
  const text = "  " + rule.text + "  \n";
  expect(renderCreationRules([], text).text).toBe(text);
});

it.each([
  ["不要 Blender", "blender", "forbidden"],
  ["without Blender", "blender", "forbidden"],
  ["No external models", "externalModels", "forbidden"],
  ["不要外部生成模型", "externalModels", "forbidden"],
  ["禁止下载", "downloads", "forbidden"],
  ["without external downloads or paid assets", "downloads", "forbidden"],
  ["without external downloads or paid assets", "paidAssets", "forbidden"],
  ["without external downloads or paid assets", "externalModels", "forbidden"],
  ["no paid assets", "paidAssets", "forbidden"],
  ["不要外部下载或付费素材", "paidAssets", "forbidden"],
  ["不要外部下载或付费素材", "downloads", "forbidden"],
  ["零付费", "paidAssets", "forbidden"],
  ["禁止外部模型和付费资源", "externalModels", "forbidden"],
  ["No paid assets or external 3D models", "externalModels", "forbidden"],
  ["Paid assets are optional", "paidAssets", "preferred"],
  ["WebGPU 可选", "webgpu", "preferred"],
  ["WebGPU optional", "webgpu", "preferred"],
  ["WebGPU is not required", "webgpu", "preferred"],
  ["优先 WebGPU 但允许降级", "webgpu", "preferred"],
  ["是否使用 WebGPU 待定", "webgpu", "undecided"],
  ["Maybe use external models", "externalModels", "undecided"],
  ["Do not use Blender or WebGPU", "webgpu", "forbidden"],
  ["Display the label “Blender”", "blender", "mentioned"],
  ["WebGPU", "webgpu", "mentioned"],
  ["必须使用 ＷｅｂＧＰＵ", "webgpu", "required"],
  ["Use Blender and WebGPU", "webgpu", "required"],
  ["Use TSL", "tsl", "required"],
] as const)("classifies %s against its original evidence", (prompt, target, state) => {
  const input = "🎯；" + prompt + "。";
  const decision = parseCreationConstraints(input)[target];
  expect(decision.state).toBe(state);
  const evidence = decision.evidence[0]!;
  expect(input.slice(evidence.start, evidence.end)).toBe(prompt);
  expect(evidence.text).toBe(prompt);
});

it("compiles paid operation denials independently from download and local permissions", () => {
  const policy = creationMediaPolicy("No paid assets. Use external models.");
  for (const kind of ["model3d", "image", "reference", "music", "speech", "sfx"] as const) {
    expect(mediaBlocked(policy, kind, { provider: "configured", slot: "primary" })).toBe(true);
  }
  for (const kind of ["user", "local", "downloads"] as const) expect(mediaBlocked(policy, kind)).toBe(false);
  expect(creationMediaPolicy("Paid assets are optional.").rules).toEqual([]);
  expect(creationMediaPolicy('Display the label "no paid assets".').rules).toEqual([]);
  expect(creationMediaPolicy("标题「零付费」").rules).toEqual([]);
  expect(mediaBlocked(creationMediaPolicy("禁止下载"), "music")).toBe(false);
});

it("keeps synthesis and per-slot constraints scoped during compilation without granting paid work", () => {
  expect(parseCreationConstraints("Use external models?").externalModels.state).toBe("undecided");
  expect(creationMediaPolicy("Use external models?").rules).toEqual([]);
  const policy = creationMediaPolicy("音效使用纯程序化合成。不要纯程序化。Maybe use external models.");
  expect(policy.rules).toEqual([expect.objectContaining({ source: "sfx", effect: "deny" })]);
  expect(formatCreatorMediaLimits(["音效使用纯程序化合成", "不要纯程序化"])).not.toMatch(/Draw the artwork|No downloads/);
  const scoped = creationMediaPolicy("No external models for slot car.");
  expect(mediaBlocked(scoped, "model3d", { slot: "cart" })).toBe(false);
  expect(mediaBlocked(scoped, "model3d", { slot: "car" })).toBe(true);
  for (const subject of ["car", "cart"]) {
    const global = creationMediaPolicy("External models are forbidden in this " + subject + " game.", { prior: scoped });
    expect(mediaBlocked(global, "model3d", { slot: "other" })).toBe(true);
  }
  expect(mediaBlocked(creationMediaPolicy("音乐使用纯程序化。零付费。"), "image")).toBe(true);
});

it("keeps contradictory evidence, scopes negation to its target and never promotes preferences", () => {
  const constraints = parseCreationConstraints("Use Blender but avoid WebGPU. 禁止 Blender，WebGPU 可选");
  expect(constraints.blender.state).toBe("forbidden");
  expect(constraints.webgpu.state).toBe("forbidden");
  expect(constraints.blender.evidence.map(item => item.state)).toEqual(["required", "forbidden"]);
  expect(constraints.webgpu.evidence.map(item => item.state)).toEqual(["forbidden", "preferred"]);
  expect(constraints.downloads).toEqual({ state: "undecided", evidence: [] });
});

it.each([
  ["Use Blender but prefer WebGPU", "required", "preferred"],
  ["WebGPU optional and Blender required", "required", "preferred"],
  ["必须使用 Blender 且禁止 WebGPU", "required", "forbidden"],
  ["Blender 禁用，WebGPU 必需", "forbidden", "required"],
  ["不要 Blender 但要用 WebGPU", "forbidden", "required"],
] as const)("keeps modifiers local to each target in %s", (prompt, blender, webgpu) => {
  const constraints = parseCreationConstraints(prompt);
  expect(constraints.blender.state).toBe(blender);
  expect(constraints.webgpu.state).toBe(webgpu);
});
