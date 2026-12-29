import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));

it.each([
  ["voxa-humanoid-skeleton", "core/dist/voxa-humanoid-skeleton"],
  ["draco-wasm", "protocol/dist/draco-limits"],
])("ships %s as an identical, import-free implementation and declaration", (name, canonical) => {
  for (const extension of [".js", ".d.ts"]) {
    const file = name + extension;
    const standalone = readFileSync(path.join(dist, file), "utf8");
    const original = readFileSync(path.resolve(dist, "../..", canonical + extension), "utf8");
    // The public Draco subpath has a different name from its protocol counterpart.
    expect(standalone).toBe(original.replace(/\/\/# sourceMappingURL=.*$/, `//# sourceMappingURL=${file}.map`));
    expect(ts.preProcessFile(standalone, true, true).importedFiles).toEqual([]);
    const map = JSON.parse(readFileSync(path.join(dist, file + ".map"), "utf8"));
    expect(map.file).toBe(file);
    expect(map.sources).toEqual([`../../${canonical.replace("/dist/", "/src/")}.ts`]);
  }
});

it("limits staged runtime imports to Three.js and files inside dist", () => {
  const files = new Set(readdirSync(dist, { recursive: true }));
  expect(files.has("index.js")).toBe(true);
  for (const file of files) {
    if (!file.endsWith(".js") && !file.endsWith(".d.ts")) continue;
    const code = readFileSync(path.join(dist, file), "utf8");
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      if (fileName === "three" || fileName.startsWith("three/")) continue;
      const target = path.join(path.dirname(file), fileName);
      expect(fileName, file).toMatch(/^\.{1,2}\//);
      expect(files.has(target), `${file} imports ${fileName}`).toBe(true);
    }
  }
});
