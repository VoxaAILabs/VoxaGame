import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DesignConstraintsSchema } from "@pressmake/protocol";
import * as protocol from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { AuthorVfs, EditRejected } from "../../src/author/index.js";
import { brokenConstraints } from "./project-json.fixture.js";
import { patch, scaffold, signal, write } from "./support.js";

const path = "design-constraints.json";
const original = readFileSync(new URL("../../../../packages/engines/three-3d/templates/blank/" + path, import.meta.url), "utf8");
const broken = brokenConstraints(original);

it("reproduces all 44 Wave B schema errors in the same eight categories", () => {
  expect(DesignConstraintsSchema.safeParse(JSON.parse(original)).success).toBe(true);
  const result = DesignConstraintsSchema.safeParse(JSON.parse(broken));
  if (result.success) throw Error("Expected invalid constraints");
  const groups: Record<string, number> = {};
  for (const issue of result.error.issues) {
    const missing = issue.code === "invalid_type" && issue.received === "undefined";
    const key = issue.path[0] + " " + issue.code + (missing ? " missing" : "");
    groups[key] = (groups[key] ?? 0) + 1;
  }
  expect(result.error.issues).toHaveLength(44);
  expect(groups).toEqual({
    "lockedRules invalid_type": 6, "visualDirection invalid_type missing": 1,
    "customInstructions invalid_type": 1, "artDirection unrecognized_keys": 1,
    "experienceProbe invalid_type missing": 4, "experienceProbe unrecognized_keys": 1,
    "regressionProbes invalid_type missing": 24, "regressionProbes unrecognized_keys": 6,
  });
});

function setup(design = original) {
  const { manifest, policy, read, blobs } = scaffold();
  const bytes = Buffer.from(design);
  const digest = sha256Hex(bytes);
  manifest.files.push({ path, usage: "config", bytes: bytes.length, digest });
  blobs.set(digest, bytes);
  const vfs = new AuthorVfs(manifest, 1, { ...policy, maxTextBytes: 512000 }, { read });
  return { run: (input: unknown) => vfs.execute(input, null, signal), vfs, manifest };
}

it.runIf("boundGameplayContrast" in protocol)("keeps omitted rule fields on recolor and permits an explicit change", async () => {
  const quote = "Buy only once";
  const binding = {creatorRequest: quote,
    experienceProbe: {action: "Buy", expected: "One item", metric: {name: "items", equals: 1},
      desktop: [{type: "key", code: "Space"}], mobile: [{type: "tap", at: {x: .5, y: .5}}]},
    gameplayRule: {kind: "contrast", quote, path: "repeat", expected: "Denied", metric: {name: "denied", equals: true}}};
  const base = JSON.parse(original);
  const old = JSON.stringify({...base, ...binding});
  const {run} = setup(old);
  const blue = {...base, visualDirection: {...base.visualDirection, palette: ["blue", "white"]}};
  const content = (result: Awaited<ReturnType<typeof run>>) => JSON.parse(Buffer.from(result.change!.blob!.bytes).toString());
  expect(content(await run({...write, path, content: JSON.stringify(blue)}))).toEqual({...blue, ...binding});
  const patch = (replace: string) => run({name: "edit_file", path, parentRevision: 1, find: old, replace});
  expect(content(await patch(JSON.stringify(blue)))).toEqual({...blue, ...binding});
  const revised = {...blue, gameplayRule: {kind: "open"}};
  expect(content(await patch(JSON.stringify(revised)))).toEqual(revised);
  await expect(patch(JSON.stringify({...blue, gameplayRule: null}))).rejects.toThrow("SCHEMA_INVALID");
});

it.each(["write_file", "edit_file", "patch_file"])("rejects the full candidate before %s can replace v1", async name => {
  const { run, manifest, vfs } = setup();
  const fields = name === "write_file" ? { content: broken } : { find: original, replace: broken };
  const error = await run({ name, parentRevision: 1, path, ...fields }).catch(e => e);
  expect(error).toBeInstanceOf(EditRejected);
  expect(error).toMatchObject({ message: "SCHEMA_INVALID", detail: {
    path, hint: expect.stringContaining("read_file"), issues: expect.arrayContaining([
      { path: "lockedRules[0]", code: "invalid_type", message: expect.stringContaining("Expected object with id, statement") },
      { path: "visualDirection", code: "invalid_type", message: expect.stringContaining("Required object") },
      { path: "artDirection", code: "unrecognized_keys", message: expect.any(String) },
      { path: "regressionProbes[0].action", code: "invalid_type", message: "Required string" },
    ]),
  } });
  expect(error.detail.issues.length).toBeLessThanOrEqual(12);
  expect(JSON.stringify(error.detail)).not.toMatch(/Users|privateFixture|hiddenValue|scenario/);
  expect(vfs.manifest()).toEqual(manifest);
  expect(Buffer.from(await vfs.bytes(path, signal))).toEqual(Buffer.from(original));
  expect((await run({ ...write, path, content: original + "\n" })).change?.previous).toBe(sha256Hex(original));
});

it.each([path, "src/config.json", "src/assets.manifest.json", "src/editable-document.json",
  "voxa.project.json", "src/voxa-play.json", "voxa-play.json"])("validates structure and syntax for %s", async file => {
  const { run } = setup();
  await expect(run({ ...write, path: file, content: "{}" })).rejects.toMatchObject({
    message: "SCHEMA_INVALID", detail: { path: file, issues: expect.arrayContaining([expect.objectContaining({ path: expect.any(String) })]) },
  });
  await expect(run({ ...write, path: file, content: '{"bad": /private/hiddenValue}' })).rejects.toMatchObject({
    message: "SCHEMA_INVALID", detail: { path: file, issues: [{ path: "$", code: "invalid_json", message: "Invalid JSON syntax" }] },
  });
});

it("keeps the adapter's editable extensions and file limits, and omits caller-defined record keys", async () => {
  const { run } = setup();
  const content = JSON.stringify({ schemaVersion: 1, custom: true });
  expect((await run({ ...write, path: "src/editable-document.json", content })).change).toBeDefined();
  for (const [file, limit] of [["src/voxa-play.json", 8192], ["voxa.project.json", 65536]] as const)
    await expect(run({ ...write, path: file, content: " ".repeat(limit + 1) })).rejects.toMatchObject({
      detail: { issues: [{ code: "too_big" }] },
    });
  const error = await run({ ...write, path: patch.path, content: JSON.stringify({
    schemaVersion: 1, specs: [], values: { "/private/hiddenValue": "bad" },
  }) }).catch(e => e);
  expect(error.detail.issues[0].path).toBe("values");
  expect(JSON.stringify(error.detail)).not.toContain("hiddenValue");
});

it("rejects a tuning patch on imported invalid JSON without a parser exception", async () => {
  const { manifest, policy, blobs, read } = scaffold();
  const bytes = Buffer.from("{");
  const file = manifest.files.find(f => f.path === patch.path)!;
  file.digest = sha256Hex(bytes);
  file.bytes = bytes.length;
  blobs.set(file.digest, bytes);
  const vfs = new AuthorVfs(manifest, 1, policy, { read });
  await expect(vfs.execute(patch, null, signal)).rejects.toMatchObject({
    message: "SCHEMA_INVALID", detail: { path: patch.path, issues: [{ code: "invalid_json" }] },
  });
});

it("prevents a delete followed by a failed replacement from erasing a required config", async () => {
  const { run } = setup();
  await expect(run({ name: "delete_file", path, parentRevision: 1 })).rejects.toMatchObject({
    message: "SCHEMA_INVALID", detail: { path, issues: [{ code: "required" }] },
  });
  await expect(run({ ...write, path, content: "{" })).rejects.toThrow("SCHEMA_INVALID");
  expect((await run({ name: "read_file", path })).output).toEqual({ content: original, next: null });
});
