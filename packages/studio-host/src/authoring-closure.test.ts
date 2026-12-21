import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";
import { expect, it } from "vitest";

const cwd = dirname(fileURLToPath(import.meta.url));

it("resolves one restored skill catalog for source tests and packaged authoring", async () => {
  const { metafile } = await build({
    absWorkingDir: cwd, entryPoints: { source: "../../core/src/authoring/index.ts", packaged: "@pressmake/core/authoring" },
    platform: "browser", bundle: true, write: false, metafile: true, format: "esm", outdir: "out",
  });
  const catalog = resolve(cwd, "../../core/dist/authoring/reviewed.generated.json");
  expect(Object.keys(metafile.outputs)).toHaveLength(2);
  for (const [entry, output] of Object.entries(metafile.outputs)) {
    expect(Object.keys(output.inputs).map(name => resolve(cwd, name)), entry).toContain(catalog);
  }
});

it("bundles the public authoring export without host code, IO or dynamic loading", async () => {
  const { metafile } = await build({
    absWorkingDir: cwd, stdin: { contents: 'export * from "@pressmake/core/authoring";', resolveDir: cwd },
    platform: "browser", bundle: true, write: false, metafile: true, format: "esm", treeShaking: false,
  });
  const inputs = Object.keys(metafile.inputs).filter(name => name !== "<stdin>");
  expect(inputs.some(name => name.endsWith("core/dist/authoring/index.js"))).toBe(true);
  expect(inputs.some(name => name.endsWith("protocol/dist/index.js"))).toBe(true);
  for (const name of inputs) {
    const file = resolve(cwd, name);
    const path = file.replaceAll("\\", "/");
    expect(path).not.toMatch(/\/(?:electron|playwright(?:-core)?|apps\/(?:desktop|workbench)|cli|agent)\//i);
    expect(metafile.inputs[name]!.imports.filter(dep => dep.external)).toEqual([]);
    if (path.includes("/node_modules/")) {
      expect(path).toMatch(/\/node_modules\/(?:zod|acorn)\//);
      continue;
    }
    expect(path).toMatch(/\/packages\/(?:core\/dist\/authoring|protocol\/dist)\//);
    const ast = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    // Nonliteral loads may disappear from a bundler's dependency graph.
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        throw new Error("Runtime load in " + file + ": " + node.getText(ast));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
});
