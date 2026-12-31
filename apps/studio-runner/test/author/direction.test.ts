import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { AuthorVfs, defaultComposeContext, digest, runAuthorLease, type AuthorTool } from "../../src/author/index.js";
import { harness, play, signal, stream, write } from "./support.js";

const path = "design-constraints.json";
const previousPolicy = "fded9bf887042891826b426abc42057dffadf4a0d9b6b2ecd45c099d6e3ee9a9";
const brief = "  用风在沙丘上织一张会动的毯子。\n别计分。  ";
const base = {
  schemaVersion: 1, engineId: "phaser-2d", gameTitle: "织风", creatorRequest: brief, coreFantasy: "织风",
  coreLoop: "Unspecified", keyChoices: ["Weave"], directorSpecApproved: false,
  lockedRules: [{ id: "score", statement: "别计分。", lockedAtRevision: 1, category: "rule" }],
  gameplayRule: { kind: "open" }, userHardConstraints: ["别计分。"], extension: { unchanged: true },
  visualDirection: { palette: [], camera: "side", readabilityHierarchy: ["wind"], uiSafeZones: "edges" },
  audioDirection: { mood: "quiet" },
};
const choice = {
  coreLoop: "指尖换风向，沙线交叉处长出织纹，再按住为下一道纹积风。",
  playDirection: {
    aim: "把短暂的风留下来", chosen: "让沙线随手势弯折成纹", over: "按节拍排列图块", keep: "蓄风时织线先绷紧再散开",
    keyFrame: "低矮沙丘托起下半幅织毯，风从右上卷来，织线向左扬起",
    implementation: { simulation: "按住时累计风力", presentation: "按风力画弧形线", reset: "松开指针且风力归零" },
  },
};
const note = (patch: object) => ({ ...write, path, content: JSON.stringify(patch) });
function setup(design: object = base) {
  const h = harness();
  h.lease.start.prompt = brief;
  h.lease.policy.source.maxTextBytes = h.lease.policy.source.maxBytes = 8192;
  const bytes = Buffer.from(JSON.stringify(design));
  const hash = sha256Hex(bytes);
  h.blobs.set(hash, bytes);
  h.lease.source.files.push({ path, digest: hash, usage: "config", bytes: bytes.length });
  h.lease.sourceManifestDigest = digest(h.lease.source);
  return h;
}
function batch(...calls: AuthorTool[]) {
  const tool_calls = calls.map(({name, ...fields}, index) => ({index, function: { name,
    arguments: JSON.stringify(name === "write_file" ? fields : { payload: JSON.stringify(fields) }) }}));
  return new Response([{choices: [{delta: {tool_calls}, finish_reason: "tool_calls"}]}, {choices: [], usage: {total_tokens: 45}}]
    .map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""));
}
it("batches a direction, a readback, code and play in one real provider request and resumes the paid reply", async () => {
  const h = setup();
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(note(choice), { name: "read_file", path }, write, play));
  h.state.crashAfter = "reply";
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
  const state = await runAuthorLease(h.launcher, h.runtime(send), h.reclaim());
  expect(state.stage).toBe("waiting_playtest");
  expect(send).toHaveBeenCalledOnce();
  const body = JSON.parse(String(send.mock.calls[0]![1]!.body));
  const system = body.messages[0].content;
  expect(system).toContain("Before writing implementation");
  expect(system).toContain("write_file on design-constraints.json");
  expect(system).toContain("implementation:{simulation,presentation,reset}");
  expect(system).toContain("Keep decorative offsets out of gameplay metrics");
  expect(system).not.toMatch(/success or failure|failure or completion|pressmake_tuning/);
  expect(JSON.parse(body.messages[1].content).context).toContain(brief);
  const mutations = h.commits.flatMap(c => c.change ? [c.change] : []);
  expect(mutations.map(m => m.path)).toEqual([path, write.path]);
  const saved = JSON.parse(Buffer.from(h.blobs.get(mutations[0]!.file!.digest)!).toString());
  expect(saved).toEqual({ ...base, ...choice });
  const recent = h.lease.checkpoint!.history;
  expect(recent[0]!.result).toMatchObject({ direction: choice });
  expect(JSON.parse((recent[1]!.result as {content: string}).content)).toEqual(saved);
  expect(h.previews).toEqual([]);
});

it("keeps a direction-only draft out of preview and still accepts ordinary code without any direction", async () => {
  for (const declare of [true, false]) {
    const h = setup();
    if (declare) h.commands.push(note(choice), play);
    h.commands.push(write, play);
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_playtest");
    expect(h.commits.filter(c => c.seal)).toHaveLength(1);
    expect(h.commits.filter(c => c.change).map(c => c.change!.path)).toEqual(declare ? [path, write.path] : [write.path]);
  }
});

it("patches older intent without changing approval, the exact quote or the trial unless withdrawn", async () => {
  const original = { ...base, directorSpecApproved: true, ...choice, playDirection: { ...choice.playDirection, compare: "quick" } };
  const h = setup(original);
  h.lease.edit = { commandId: h.lease.job.commandId, prompt: "重来时也把织线收起" };
  h.commands.push(note({ playDirection: { implementation: { reset: "清空风力和织线" } } }), write, play);
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  expect(JSON.parse(h.requests[0]!.body).messages[0].content).not.toContain("Before writing implementation");
  const change = h.commits.find(c => c.change?.path === path)!.change!;
  expect(JSON.parse(Buffer.from(change.blob!.bytes).toString())).toEqual({ ...original,
    playDirection: { ...original.playDirection, implementation: { ...choice.playDirection.implementation, reset: "清空风力和织线" } } });

  const vfs = new AuthorVfs(h.lease.source, 1, h.lease.policy.source, { read: async hash => ({ kind: "file", bytes: h.blobs.get(hash)! }) });
  const clear = note({ playDirection: { compare: null } });
  expect(JSON.parse(Buffer.from((await vfs.execute(clear, null, signal)).change!.blob!.bytes).toString()))
    .toEqual({ ...original, playDirection: choice.playDirection });
  await expect(vfs.execute(clear, null, signal, false)).rejects.toThrow("SCHEMA_INVALID");
  await expect(vfs.execute({ ...clear, parentRevision: 0 }, null, signal)).rejects.toThrow("REVISION_CONFLICT");
  for (const invalid of [{ ...choice, directorSpecApproved: false }, { coreLoop: "  " }, { playDirection: { implementation: {} } },
    {playDirection: { keep: "x".repeat(241) }}, {playDirection: {lockedRules: []}}]) {
    await expect(vfs.execute(note(invalid), null, signal)).rejects.toThrow("SCHEMA_INVALID");
  }
});

it("reproduces the pre-patch policy and exact system bytes only for matching sealed inputs", () => {
  // Captured from 06fe76c46 before changing the composer, including both legal phases.
  const baseInput = { brief: "Make a garden with two gates", engine: "three-3d" as const,
    locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
  for (const [edit, pinned] of [
    [null, previousPolicy],
    ["Tint the water", "eb0f665a92473a371239d362cccd4d35e865c6d4d5e68f6f8b3d800689cc3332"],
  ] as const) {
    for (const phase of [edit ? "edit" : "create", "repair"] as const) {
      const input = { ...baseInput, edit, phase };
      const previous = defaultComposeContext(input, pinned);
      expect(previous.directionPatches).toBe(false);
      expect(previous.policyDigest).toBe(pinned);
      expect(createHash("sha256").update(previous.system).digest("hex")).toBe(phase === "create"
        ? "98e0044e922a8bdedd2aac9a4f445a5236a2f9c13b19a985a4e9ada0a682cad5"
        : "117f6cefe29472f7757fabaf000a8591e85cda9c1bfecf669b7203dbdea59e5b");
      expect(defaultComposeContext(input).policyDigest).not.toBe(pinned);
      expect(defaultComposeContext({ ...input, locks: ["Keep all lights"] }, pinned).policyDigest).not.toBe(pinned);
    }
  }
});

it("keeps the muted action example through automatic VFX summarization and preserves earlier leases", () => {
  const input = { brief: "Race a 3D kart with articulated wheels on a moonlit circuit.", engine: "three-3d" as const,
    edit: null, hasDesignFile: true, locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
  const current = defaultComposeContext({ ...input, phase: "create" });
  expect(current.skillIds).toContain("visual-juice-vfx");
  expect(current.system).not.toContain("landingContact");
  expect(current.system).toContain("clear on mute (e.g. sharp turn → cargo tips, splashes, drifts until retrieved)");

  const pinned = "494c377aa7a3c463e192a08ecee6e623b178503d6ac64b399368574b76b57473";
  for (const phase of ["create", "repair"] as const) {
    const previous = defaultComposeContext({ ...input, phase }, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(createHash("sha256").update(previous.system).digest("hex")).toBe(phase === "create"
      ? "72a7bb5166cf0c6968721a37377c8066a11579d4d5207f387cc93226a166ddf6"
      : "c059064a316cf39ff3aa02cf556baaf775735f0f4cf395848442755c354d6395");
    if (phase === "create") expect(Buffer.byteLength(current.system)).toBeLessThanOrEqual(Buffer.byteLength(previous.system));
  }
});

// Captured on e79c185b. A kart already matched the reference, while flight did not.
it.each([
  {
    brief: "Race a 3D kart with articulated wheels on a moonlit circuit.", edit: null,
    pinned: "11044371ea79d21d51ee16369f5147328e55ca24bc610e9a3fc11be05eb8c590",
    initial: "6585e099228cc4b94513ca765c8792eb8c09d7d66c5890202099574ee53f2d69",
    repair: "178eecff2d334c0fcf69325d83393e5e3eaaa59b602e6232518abf24333f9f67",
  },
  {
    brief: "Build a 3D flight game.", edit: "Tune the vehicle steering.",
    pinned: "b8d9065f488fcac0d7020681c1dabaecb3e6cce2867a83a134279939dd91edec",
    initial: "6b850209295a409b8db72abaaa2b6d80ce6affb0e17b2f96a937b0ed7e6a2250",
    repair: "7b655a1bd74bf1e2cae60a1f991a2fcae5f747a63f695b4f375cb420ffb1f120",
  },
  // Captured on a24cfa8c, after #352 and before the wheel and asset guidance.
  {
    brief: "Race a 3D kart with articulated wheels on a moonlit circuit.", edit: null,
    pinned: "4c7aab541a473b749c0b3d1084feb79774f927d37cf56fbb2fb9ccb613f45fe4",
    initial: "9f96ee43ee02fe03c868394e9ed5a3318181b9386348728dd4bfd48c6dc6435a",
    repair: "ef6540813d47caf9bf52352f71e0941f07c4063d9debcbeb2c99263c45c8efd5",
  },
  {
    brief: "Build a 3D flight game.", edit: "Tune the vehicle steering.",
    pinned: "f0a90745116ccf28826466e2861219dd9f08e54f8e1a6f87f5423dfb998b904a",
    initial: "0d78f096bcad7b3a762cc87406eba594055b80577d7555e072f2eb02a48271bf",
    repair: "877569974aa14c6a6b00c67fb577c2091eaff9b8907664d92c8188c1810f2da8",
  },
])("recovers the original driving reference selection and bytes for $brief", ({ brief, edit, pinned, initial, repair }) => {
  for (const phase of [edit === null ? "create" : "edit", "repair"] as const) {
    const input = { brief, edit, phase, engine: "three-3d" as const, hasDesignFile: true,
      locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
    const current = defaultComposeContext(input);
    expect(current.system).toContain("dot(velocityDelta, forward) > 0");
    for (const check of ["vehicle-wheel-separation", "wheelFit", "pbr-replacement", "wheelSpin +=", "normalScale >= 0.9"]) {
      expect(current.system).toContain(check);
    }
    expect(current.policyDigest).not.toBe(pinned);
    const previous = defaultComposeContext(input, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(sha256Hex(Buffer.from(previous.system))).toBe(phase === "repair" ? repair : initial);
    expect(defaultComposeContext({ ...input, locks: ["Keep the controls"] }, pinned).policyDigest).not.toBe(pinned);
  }
});

it("recovers the previous asset guide even when a 3D brief never selected driving", () => {
  // Captured on a24cfa8c.
  const pinned = "d3f43b0dd9e981890233619719c6cd51cbf7eb5ef3a77e07a660911c8329bda4";
  for (const phase of ["create", "repair"] as const) {
    const input = { brief: "Build a 3D garden.", edit: null, phase, engine: "three-3d" as const, hasDesignFile: true,
      locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
    const previous = defaultComposeContext(input, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(sha256Hex(Buffer.from(previous.system))).toBe(phase === "create"
      ? "779b349725b90dfe0e549c8ebd12f0fa0ac50089eafac89dc8ba8024bc8709b7"
      : "7b655a1bd74bf1e2cae60a1f991a2fcae5f747a63f695b4f375cb420ffb1f120");
    const current = defaultComposeContext(input);
    expect(current.policyDigest).not.toBe(pinned);
    expect(current.system).not.toContain("## three-3d-creator/driving-presets");
  }
});

it("recovers both phases of a compact lease issued before the simulation guidance", () => {
  const pinned = "8de7651a386ff662150e7442e1d04ba0dc308b8b9ff87fb4c81c5e1cb3da4031";
  for (const phase of ["create", "repair"] as const) {
    const input = { brief: "Make a garden with two gates", engine: "phaser-2d" as const, phase, edit: null,
      hasDesignFile: true, locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
    const recovered = defaultComposeContext(input, pinned);
    expect(recovered.directionPatches).toBe(true);
    expect(recovered.policyDigest).toBe(pinned);
    expect(createHash("sha256").update(recovered.system).digest("hex")).toBe(phase === "create"
      ? "db403afe59a1b7dbf01e072083ed4a84edbb60d0d8cceba57837e84a32304674"
      : "6f14dea94d7de853e2b0a8f773fd6b560f1833feb51641d948bc198ee8997abe");
    expect(defaultComposeContext(input).policyDigest).not.toBe(pinned);
  }
});

it("adds a key frame to a pre-existing direction without normalizing earlier notes", async () => {
  const legacy = { aim: "Curiosity", chosen: "Steer the wind", over: "Draw paths", keep: "  Stillness before a gust.  " };
  const h = setup({ ...base, playDirection: legacy });
  const vfs = new AuthorVfs(h.lease.source, 1, h.lease.policy.source, { read: async hash => ({ kind: "file", bytes: h.blobs.get(hash)! }) });
  const keyFrame = "The dune rises into the lower left corner";
  const saved = await vfs.execute(note({ playDirection: { keyFrame } }), null, signal);
  expect(JSON.parse(Buffer.from(saved.change!.blob!.bytes).toString())).toEqual({ ...base, playDirection: { ...legacy, keyFrame } });
});

// Includes both the pre-patch deployment and the first compact deployment
// which offered direction patches even on a root without a design file.
it.each([previousPolicy, "651015a2aa9376190308103d43a4e9f081121805df92a0a24305cec00d9fae26"])(
  "reclaims a prior 3D submission with the same wire body and operation ID for %s", async pinned => {
  const h = harness({ kind: "blank", commandId: "garden", engine: "three-3d", prompt: "Make a garden with two gates", constraints: [] });
  h.lease.project.engine = h.lease.source.engine = h.lease.policy.source.locks[0]!.engine = "three-3d";
  h.lease.sourceManifestDigest = digest(h.lease.source);
  h.lease.policy.allowExternalAssets = false;
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(stream("deepseek", write, true));
  const pending = await runAuthorLease(h.launcher, { ...h.runtime(send),
    composeContext: input => defaultComposeContext(input, pinned) }, h.snapshot());
  expect(h.lease.checkpoint?.policyDigest).toBe(pinned);
  if (pending.stage !== "pending_reconciliation") throw Error("Missing reconciliation");
  const { operationId, requestDigest } = pending.submission.operation.route;
  h.commands.push({ name: "request_decision", question: "Which palette?" });
  await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "reconciled", operationId, requestDigest, result: "not_executed" }));
  expect(h.requests).toEqual([{ operationId, body: String(send.mock.calls[0]![1]!.body) }]);
});

it("accepts a complete author-written design on a minimal project and keeps the same policy after reclaim", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 8192;
  const design = { ...base, creatorRequest: h.lease.start.prompt, lockedRules: [], userHardConstraints: [] };
  h.commands.push(note(design), { name: "request_decision", question: "Which palette?" });
  expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_decision");
  const first = h.commits.find(c => c.change?.path === path)!.change!;
  expect(JSON.parse(Buffer.from(first.blob!.bytes).toString())).toEqual(design);
  const pinned = h.lease.checkpoint!.policyDigest;
  h.commands.push(write, play);
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim({kind: "decision", answer: "Warm"}))).stage).toBe("waiting_playtest");
  expect(h.lease.checkpoint!.policyDigest).toBe(pinned);
});
