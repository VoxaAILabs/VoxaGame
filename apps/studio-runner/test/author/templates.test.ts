import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { GameConfigSchema, WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest, runAuthorLease } from "../../src/author/index.js";
import { catalog, templateVersion } from "../../src/catalog.js";
import { harness, patch, play } from "./support.js";
import { OFFICIAL_STUDIO_TEMPLATES } from "../../../web/src/create/templates.js";

it("exports the same seven versioned flagships as Create and preserves the blank roots", () => {
  expect(Object.keys(catalog).filter(id => !id.startsWith("blank-")).sort()).toEqual([...WEB_FLAGSHIP_TEMPLATES].sort());
  for (const templateId of WEB_FLAGSHIP_TEMPLATES) {
    expect(OFFICIAL_STUDIO_TEMPLATES).toContainEqual(expect.objectContaining({
      templateId, engine: catalog[templateId], templateVersion: templateVersion(templateId),
    }));
  }
  expect(templateVersion("blank-three-3d")).toBe("7a2fc94a");
  expect(templateVersion("blank-phaser-2d")).toBe("7a2fc94a");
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
