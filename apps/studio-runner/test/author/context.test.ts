import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { composeAuthorContext } from "@pressmake/core/authoring";
import { AUTHORING_PARITY_CASES } from "@pressmake/core/test-fixtures";
import { desktopHostCapabilities } from "@pressmake/protocol";
import { defaultComposeContext } from "../../src/author/context.js";
import { providers } from "../../src/main.js";
import { runAuthorLease } from "../../src/author/engine.js";
import { harness, scaffold, secret } from "./support.js";

afterEach(() => vi.unstubAllEnvs());

it.each(AUTHORING_PARITY_CASES)("uses the Desktop $genre policy for $language on cloud", sample => {
  const source = { ...scaffold().manifest, engine: sample.engine };
  const { composeContext } = providers({ source }, "a".repeat(64));
  expect(composeContext).toBe(defaultComposeContext);
  const input = { brief: sample.brief, edit: sample.edit, engine: sample.engine, skeleton: sample.skeleton,
    phase: "edit" as const, locks: ["Keep the restart"], mediaPolicy: {}, capabilities: [] };
  const cloud = defaultComposeContext(input);
  const desktop = composeAuthorContext({ ...input, capabilities: desktopHostCapabilities(),
    locks: [{ id: "constraint-1", statement: input.locks[0]!, category: "rule", lockedAtRevision: 1 }],
  }, "desktop");
  expect(cloud.sharedPolicyDigest).toBe(desktop.policyDigest);
  expect(cloud.context).toBe(desktop.context);
  expect(cloud.skillIds).toEqual(desktop.skillIds);
  expect(cloud.skillIds).toEqual(expect.arrayContaining(["game-studio", "game-ui-frontend",
    "game-playtest-qa", sample.engine === "three-3d" ? "three-3d-creator" : "phaser-2d"]));
  for (const part of ["Art Style Bible", "LookSpec:", sample.brief, sample.edit, "Keep the restart"])
    expect(cloud.context).toContain(part);
  expect(cloud.system).toContain("Cloud VFS");
  expect(cloud.system).not.toMatch(/blender|pressmake_verify|Eligible kinds:/i);
  expect(cloud.policyDigest).toMatch(/^[a-f0-9]{64}$/);
  const repair = defaultComposeContext({ ...input, phase: "repair" });
  expect(repair.context).toContain("Phase: repair");
  expect(repair.policyDigest).toBe(cloud.policyDigest);
  expect(defaultComposeContext({ ...input, locks: [] }).policyDigest).not.toBe(cloud.policyDigest);
});

it("restricts paid tools to the intersection of configured routes and creator permissions", () => {
  vi.stubEnv("VOXA3D_API_KEY", secret);
  vi.stubEnv("VOXA3D_RIG_MODEL", "not-approved");
  vi.stubEnv("VOXA3D_ANIMATION_MODEL", undefined);
  vi.stubEnv("VOXA3D_MODEL", "textured");
  vi.stubEnv("STUDIO_MEDIA_LICENSE_ID", "invalid/path");
  vi.stubEnv("ELEVENLABS_API_KEY", secret);
  vi.stubEnv("ELEVENLABS_SFX_MODEL", "sound");
  vi.stubEnv("ELEVENLABS_MUSIC_MODEL", "music");
  const { policy } = providers({ source: scaffold().manifest }, "a".repeat(64));
  expect(policy.mediaLicense).toBeUndefined();
  const input = { brief: "No AI music.", phase: "create" as const, engine: "three-3d" as const,
    edit: null, locks: [], capabilities: policy.permittedProviders, mediaPolicy: policy.media };
  const enabled = defaultComposeContext(input).availableMedia;
  expect(enabled).toEqual(expect.arrayContaining(["model3d", "sfx"]));
  for (const kind of ["rig", "animation", "music"]) expect(enabled).not.toContain(kind);
  expect(defaultComposeContext({ ...input, phase: "repair" }).availableMedia).toEqual([]);
});

it("rejects undeployed rigging before touching an asset or reserving media", async () => {
  const h = harness();
  h.commands.push({ name: "request_media", path: "assets/rig.glb", parentRevision: 1,
    media: { kind: "rig", source: "assets/absent.glb", triangles: 20000 } });
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("ROUTE_UNAVAILABLE");
  expect(h.commits.filter(c => c.reserve).map(c => c.reserve!.request.billingUnit)).toEqual(["tokens"]);
});

it("keeps prior media exclusions through edits and paid checkpoint recovery", async () => {
  const h = harness();
  h.lease.priorEdits = ["No AI images. Keep four lanterns."];
  h.lease.edit = {commandId: h.lease.job.commandId, prompt: "Give them a warmer glow."};
  h.commands.push({ name: "request_decision", question: "Change the palette?" });
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  const prompt = JSON.parse(JSON.parse(h.requests[0]!.body).messages[1].content);
  expect(prompt.availableMedia).not.toContain("image");
  expect(prompt.context).toContain("Keep four lanterns.");
  const changed = h.reclaim({kind: "decision", answer: "Yes"});
  changed.priorEdits = ["Allow generated images."];
  await expect(runAuthorLease(h.launcher, h.runtime(), changed)).rejects.toThrow("OPERATION_CONFLICT");
  expect(h.requests).toHaveLength(1);
});

it("keeps portable decisions on the wire without reintroducing the creator's local paths", async () => {
  const h = harness();
  h.commands.push({ name: "request_decision", question: "Which palette?" },
    { name: "request_decision", question: "Which difficulty?" });
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  const answer = "Use coral. See /Users/example/notes.txt";
  await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "decision", answer }));
  const request = h.requests.at(-1)!.body;
  expect(request.includes("/Users/example")).toBe(false);
  expect(request.match(/Use coral\./g)).toHaveLength(1);
  expect(h.lease.checkpoint!.decisions[0]).toContain(answer);
});

it("uses the portable brief on the provider wire without a second raw command", async () => {
  const h = harness({ kind: "blank", engine: "phaser-2d", commandId: "make",
    prompt: "Build a platformer. Use /Users/example/source.ts", constraints: ["Keep one jump"] });
  h.commands.push({ name: "request_decision", question: "Which difficulty?" });
  const { composeContext } = providers({ source: h.lease.source }, "b".repeat(64));
  await runAuthorLease(h.launcher, { ...h.runtime(), composeContext }, h.snapshot());
  const [system, user] = JSON.parse(h.requests[0]!.body).messages;
  expect(system.content).toContain("## phaser-2d");
  expect(user.content).toContain("Art Style Bible");
  expect(user.content).toContain("Keep one jump");
  expect(user.content).not.toContain("/Users/");
  expect(user.content.match(/Build a platformer/g)).toHaveLength(1);
  expect(h.lease.checkpoint?.policyDigest).toMatch(/^[a-f0-9]{64}$/);
});

it("loads every reviewed skill and reference using only compiled deployment files", async () => {
  const root = await mkdtemp(join(tmpdir(), "voxa-dist-"));
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  try {
    // Copy real package files, with no links back to a checkout or source loader.
    for (const name of ["studio-runner", "core", "cloud-contract", "protocol"]) {
      const from = join(repo, name === "studio-runner" ? "apps" : "packages", name);
      const dest = name === "studio-runner" ? root : join(root, "node_modules/@pressmake", name);
      await mkdir(dest, { recursive: true });
      await cp(join(from, "package.json"), join(dest, "package.json"));
      await cp(join(from, "dist"), join(dest, "dist"), { recursive: true, filter: p => !/\.map$|\.d\.ts$/.test(p) });
    }
    for (const name of ["zod", "acorn", "uqr"]) {
      const from = join(repo, "packages", name === "uqr" ? "cloud-contract" : "protocol", "node_modules", name);
      await cp(await realpath(from), join(root, "node_modules", name), { recursive: true });
    }
    await writeFile(join(root, "probe.mjs"), `
      import assert from "node:assert/strict";
      import { AUTHORING_SKILL_INDEX as skills, composeAuthorContext } from "@pressmake/core/authoring";
      import { cloudHostCapabilities } from "@pressmake/protocol";
      import { defaultComposeContext } from "./dist/author/context.js";
      assert.equal(skills.length, 12);
      assert.equal(skills.flatMap(s => s.references).length, 11);
      for (const skill of skills) {
        const engine = skill.id === "phaser-2d" ? "phaser-2d" : "three-3d";
        for (const ref of [skill, ...skill.references]) {
          const out = composeAuthorContext({ brief: ref.id, engine, phase: "edit",
            skills: [skill.id], capabilities: cloudHostCapabilities() }, "cloud");
          const id = skill.id + (ref === skill ? "" : "/" + ref.id);
          assert.ok(out.system.includes("## " + id + "\\n"), id);
        }
      }
      for (const engine of ["phaser-2d", "three-3d"]) {
        const result = defaultComposeContext({ brief: "Platformer", edit: null, engine,
          phase: "create", locks: [], mediaPolicy: {}, capabilities: [] });
        assert.match(result.context, /Art Style Bible/);
        assert.match(result.context, /LookSpec:/);
      }
      console.log("12 skills, 11 references");
    `);
    const image = process.env.VOXA_TEST_AUTHORING_IMAGE;
    const output = image
      ? execFileSync("docker", ["run", "--rm", "--network", "none", "--read-only", "-v", root + ":/opt/voxa:ro",
        "--entrypoint", "node", image, "/opt/voxa/probe.mjs"])
      : execFileSync(process.execPath, [join(root, "probe.mjs")], { cwd: tmpdir(), env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } });
    expect(output.toString()).toContain("12 skills, 11 references");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("recovers v0.3.12 explicit 3D skill bodies only for the sealed lease", () => {
  // Captured with the v0.3.12 catalog before the two 3D skill revisions.
  const input = { brief: "Make a garden with $three-3d-creator and $3d-asset-pipeline", engine: "three-3d" as const,
    edit: null, hasDesignFile: true, locks: [], capabilities: ["deepseek" as const], mediaPolicy: {} };
  const pinned = "602d36c4c611d6792a0633cc9fb45eb6c9e75d6a6ce39ce73d875751d4e3b3cb";
  for (const phase of ["create", "repair"] as const) {
    const previous = defaultComposeContext({ ...input, phase }, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(previous.directionPatches).toBe(true);
    expect(createHash("sha256").update(previous.system).digest("hex")).toBe(phase === "create"
      ? "4949091cdfcd0386788c663087b3ac9da0b254b005acf37da787b6f1c69e8715"
      : "0b36e894b444797e7a3fd19b4061db435c8644fbcf4b004ab2ba2f092c2f20e1");
    expect(defaultComposeContext({ ...input, phase }).policyDigest).not.toBe(pinned);
    expect(defaultComposeContext({ ...input, phase, locks: ["Keep the gates"] }, pinned).policyDigest).not.toBe(pinned);
  }
});

it("restores the exact v0.3.5 create and repair system without adopting its policy for new work", () => {
  const input = {brief: "Make a garden with two gates", engine: "three-3d" as const, edit: null,
    locks: [], capabilities: ["deepseek" as const], phase: "create" as const, mediaPolicy: {}};
  const pinned = "289d3b92ac1dce39680065ea69685ebbb0181caebe6ca6bc6959c7f55062722f";
  expect(defaultComposeContext(input).policyDigest).not.toBe(pinned);
  for (const phase of ["create", "repair"] as const) {
    const previous = defaultComposeContext({...input, phase}, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(createHash("sha256").update(previous.system).digest("hex")).toBe(phase === "create"
      ? "4975b4ad16cbb70b84c57c814ffe5df356209729017746778a371816d6207e8f"
      : "94b739e6a2975f742b38a334e198823eaeb48a19e58561956e66fc632b9b3a3f");
  }
  expect(defaultComposeContext({...input, edit: "Remove a gate"}, pinned).policyDigest).not.toBe(pinned);
});

it("reproduces only an exact v0.3.4 cloud policy for a checkpoint and never for a new job", () => {
  const input = {brief: "Make a garden with two gates", engine: "three-3d" as const, edit: null,
    locks: [], capabilities: ["deepseek" as const], phase: "create" as const, mediaPolicy: {}};
  // Captured by running the v0.3.4 author composer for these exact inputs.
  const pinned = "e5cab9042f76bf75ca2532da796e9dc7a394bb691c616d12c3f2044811d0134f";
  const current = defaultComposeContext(input);
  expect(current.policyDigest).not.toBe(pinned);
  expect(current.system).toContain("gameplayRule");
  for (const phase of ["create", "repair"] as const) {
    const previous = defaultComposeContext({...input, phase}, pinned);
    expect(previous.policyDigest).toBe(pinned);
    expect(createHash("sha256").update(previous.system).digest("hex")).toBe(phase === "create"
      ? "0a77c4430e214145bdfff63e85bce3d8f18d3b1dd722363332de75b51294a546"
      : "bf33117b919fc9b86209a3c0056a01f34b6693e5859e23c71981d474505dd06c");
  }
  const answer = defaultComposeContext({...input, decisions: [{question: "Blue?", answer: "Blue please"}]}, pinned);
  expect(answer.policyDigest).toBe(pinned);
  expect(answer.context).toContain("Blue please");
  expect(answer.system).not.toContain("exclusivity");
  expect(defaultComposeContext({...input, locks: ["No audio"]}, pinned).policyDigest).not.toBe(pinned);
});
