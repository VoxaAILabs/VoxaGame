import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { canonicalJson, GameConfigSchema, WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest, runAuthorLease } from "../../src/author/index.js";
import { catalog, scaffoldOfficial, templateVersion } from "../../src/catalog.js";
import { harness, patch, play } from "./support.js";
import { OFFICIAL_STUDIO_TEMPLATES } from "../../../web/src/create/templates.js";
import { rootSource } from "../../../pressmake-cloud/src/studio/sources.js";

it("exports the same versioned flagships as Create and versions the 2D starter independently", () => {
  expect(Object.keys(catalog).filter(id => !id.startsWith("blank-")).sort()).toEqual([...WEB_FLAGSHIP_TEMPLATES].sort());
  for (const templateId of WEB_FLAGSHIP_TEMPLATES) {
    expect(OFFICIAL_STUDIO_TEMPLATES).toContainEqual(expect.objectContaining({
      templateId, engine: catalog[templateId], templateVersion: templateVersion(templateId),
    }));
  }
  expect(templateVersion("blank-three-3d")).toBe("7a2fc94a");
  expect(templateVersion("blank-phaser-2d")).toBe("round-input-v1");
});

it("reads the exported 2D starter through the Worker and falls back only for an absent pointer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blank-catalog-"));
  const id = "blank-phaser-2d";
  const root = "studio/templates/" + id + "/" + templateVersion(id);
  const legacy = "studio/templates/" + id + "/7a2fc94a";
  const reads: string[] = [];
  const files = new Map<string, Buffer>();
  const ctx = { objects: { async get(key: string) {
    reads.push(key);
    const data = files.get(key);
    return data ? Object.assign(new Response(data), { size: data.length }) : null;
  } } } as unknown as Parameters<typeof rootSource>[0];
  const open = (engine: "phaser-2d" | "three-3d") =>
    rootSource(ctx, { kind: "blank", engine, commandId: "starter", prompt: "Make a game", constraints: [] });
  try {
    const manifest = await scaffoldOfficial(id, dir);
    const input = manifest.files.find(file => file.path === "src/round-input.ts")!;
    expect(input.usage).toBe("code");
    const bytes = await readFile(join(dir, input.path));
    const json = Buffer.from(canonicalJson(manifest));
    const hash = sha256Hex(json);
    files.set(root + "/root", Buffer.from(hash));
    files.set(root + "/manifest/" + hash, json);
    files.set(root + "/cas/" + input.digest, bytes);
    const { source } = await open("phaser-2d");
    expect(source.manifest).toEqual(manifest);
    expect(Buffer.from(await source.read(input.path))).toEqual(bytes);
    expect(reads.every(key => key.startsWith(root + "/"))).toBe(true);

    files.set(root + "/root", Buffer.from("corrupt"));
    await expect(open("phaser-2d")).rejects.toMatchObject({ code: "INVALID_SOURCE" });
    expect(reads).not.toContain(legacy + "/root");
    files.delete(root + "/root");
    files.set(legacy + "/root", Buffer.from(hash));
    files.set(legacy + "/manifest/" + hash, json);
    reads.length = 0;
    expect((await open("phaser-2d")).source.manifest).toEqual(manifest);
    await open("three-3d");
    expect(reads).toEqual([
      root + "/root", legacy + "/root", legacy + "/manifest/" + hash, "studio/templates/blank-three-3d/7a2fc94a/root",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const templateId of WEB_FLAGSHIP_TEMPLATES) it("uses declared tuning or source edits for " + templateId, async () => {
  const engine = catalog[templateId];
  // Fixed repository fixtures only. The author receives a scoped digest reader.
  const base = new URL("../../../../packages/engines/" + engine + "/templates/" + templateId + "/src/", import.meta.url);
  const bytes = readFileSync(new URL("config.json", base));
  const main = readFileSync(new URL("main.ts", base));
  const config = GameConfigSchema.parse(JSON.parse(bytes.toString()));
  const h = harness({ kind: "template", templateId, templateVersion: templateVersion(templateId), commandId: "template",
    prompt: "Change the gameplay.", constraints: [] });
  const { project, policy, source } = h.lease;
  project.engine = source.engine = policy.source.locks[0]!.engine = engine;
  policy.source.maxBytes = 5_000_000;
  policy.source.maxTextBytes = 2_000_000;
  for (const [path, buffer] of [["src/config.json", bytes], ["src/main.ts", main]] as const) {
    const file = source.files.find(f => f.path === path)!;
    file.digest = sha256Hex(buffer);
    file.bytes = buffer.length;
    h.blobs.set(file.digest, buffer);
  }
  h.lease.sourceManifestDigest = digest(source);
  const spec = config.specs[0];
  if (spec) {
    const value = spec.type === "boolean" ? !config.values[spec.key] :
      spec.min === config.values[spec.key] ? spec.max : spec.min;
    h.commands.push({ ...patch, key: spec.key, value });
  } else {
    h.commands.push(patch, { name: "edit_file", parentRevision: 1, path: "src/main.ts",
      find: "race.raceClock < 0.72", replace: "race.raceClock < 0.80" });
  }
  h.commands.push(play);
  const result = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  expect(result.stage).toBe("waiting_playtest");
  const configFile = h.lease.checkpoint!.manifest.files.find(f => f.path === patch.path)!;
  if (spec) {
    expect(h.previews).toHaveLength(1);
    const updated = GameConfigSchema.parse(JSON.parse(Buffer.from(h.blobs.get(configFile.digest)!).toString()));
    expect(updated.specs).toEqual(config.specs);
    expect(updated.values[spec.key]).not.toBe(config.values[spec.key]);
  } else {
    expect(h.requests[1]!.body).toContain("INVALID_TUNING");
    expect(h.previews).toEqual([]);
    expect(configFile.digest).toBe(sha256Hex(bytes));
    expect(h.commits.find(c => c.change)?.change?.path).toBe("src/main.ts");
  }
});
