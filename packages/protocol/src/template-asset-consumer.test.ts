import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { sha256Hex } from "./node-hash.js";
import { upgradeTemplateAssetConsumers } from "./node/template-asset-consumer.js";
import { recoverEditionReference, renderConsumerEdition } from "./node/consumer-edition.js";

const roots: string[] = [];
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });

it("requires the complete pinned program and independent metadata when the inactive file is missing", () => {
  const pinned = "const scene = {};\nplay(scene);\n";
  const hash = sha256Hex(pinned);
  const metadata = 'window.__edition = "winter";\n';
  const authored = metadata + pinned;
  const recovered = recoverEditionReference(authored, pinned.length, hash);
  expect(recovered).toBe(pinned);
  expect(renderConsumerEdition(recovered!, recovered!, authored, "")).toBe(authored);
  expect(renderConsumerEdition(recovered!, recovered!, authored, "if(window.__edition) skip()")).toBeNull();
  expect(recoverEditionReference(authored.replace("play", "skip"), pinned.length, hash)).toBeNull();
  expect(recoverEditionReference("window.__edition = invoke();\n" + pinned, pinned.length, hash)).toBeNull();
});

it("retains independent edition metadata across a loader change and declines executable or overlapping edits", () => {
  const original = "const scene = {};\nload(scene.original);\nplay(scene);\n";
  const current = original.replace("scene.original", "scene.selected");
  const mark = 'globalThis.__caption = "夜景";\r\n';
  for (const seam of ["load(scene.original);", "play(scene);"]) {
    const edition = original.replace(seam, mark + seam);
    const currentSeam = seam.replace("original", "selected");
    expect(renderConsumerEdition(original, current, edition, "")).toBe(current.replace(currentSeam, mark + currentSeam));
  }
  for (const extra of ["globalThis.__caption = choose();", "globalThis.__proto__ = true;", "disableLoader();"]) {
    expect(renderConsumerEdition(original, current, extra + "\n" + original, "")).toBeNull();
  }
  expect(renderConsumerEdition(original, current, original.replace("scene.original", "scene.custom"), "")).toBeNull();
  expect(renderConsumerEdition(original, current, mark + original, "if (globalThis.__caption) skip()")).toBeNull();
  const commented = original + "/* end */\n";
  expect(renderConsumerEdition(commented, current + "/* end */\n", mark + "/*\n" + commented, "")).toBeNull();
  const nested = "function play() {\nload();\n}\n";
  expect(renderConsumerEdition(nested, nested, nested.replace("load();", mark + "load();"), "")).toBeNull();
  const edition = original.replaceAll("\n", "\r\n").replace("play(scene);", mark + "play(scene);");
  expect(renderConsumerEdition(original, current, edition, "")).toBe(current.replace("play(scene);", mark + "play(scene);"));
});

it.each([false, true])("only migrates an exact template consumer (authored changes: %s)", async (customized) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "voxa-slot-upgrade-"));
  roots.push(root);
  const template = path.join(root, "templates/scene/src");
  const work = path.join(root, "work");
  await mkdir(template, { recursive: true });
  await mkdir(path.join(work, "src"), { recursive: true });
  const old = 'load("./original.png");\n';
  const current = 'load(manifest.slots[0].adoptedPath);\n';
  const author = old + "// author keeps the original silhouette\n";
  const script = path.join(work, "src/main.js");
  await writeFile(script, customized ? author : old.replace(/\n/g, "\r\n"));
  await writeFile(path.join(template, "main.js"), current);
  const manifest = path.join(work, "src/assets.manifest.json");
  const original = { schemaVersion: 1, slots: [{ slotId: "hero", kind: "sprite", label: "Hero",
    adoptedPath: "assets/hero.png", adoptedHash: "b".repeat(64), provenance: { source: "procedural", license: "MIT" } }] };
  await writeFile(manifest, JSON.stringify(original));
  const rule = { template: "scene", slotId: "hero", file: "src/main.js", previousHash: sha256Hex(old), currentHash: sha256Hex(current) };
  await writeFile(path.join(root, "templates/asset-slot-consumers.json"), JSON.stringify([rule]));
  await upgradeTemplateAssetConsumers(work, path.join(root, "templates"), async () => {});
  expect(await readFile(script, "utf8")).toBe(customized ? author : current);
  expect(JSON.parse(await readFile(manifest, "utf8")).slots[0].runtimeUsage).toBe(customized ? undefined : "manifest-texture");
});
