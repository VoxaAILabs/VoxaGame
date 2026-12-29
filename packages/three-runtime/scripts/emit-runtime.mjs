import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// tsc preserves the packages/ tree. Stage the two pure modules in place of
// their re-exports so neither the browser nor the sealed typechecker needs it.
const leaves = new Map([
  ["voxa-humanoid-skeleton", "core/src/voxa-humanoid-skeleton"],
  ["draco-wasm", "protocol/src/draco-limits"],
]);
const runtime = "build/three-runtime/src";
for (const file of readdirSync(runtime, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const relative = path.relative(runtime, path.join(file.parentPath, file.name));
  const output = path.join("dist", relative);
  const stem = relative.replace(/(?:\.d\.ts|\.js)(?:\.map)?$/, "");
  const source = leaves.get(stem);
  const input = source ? path.join("build", source + relative.slice(stem.length)) : path.join(runtime, relative);
  mkdirSync(path.dirname(output), { recursive: true });
  // Keep debugger and declaration links pointing to the original TypeScript.
  if (output.endsWith(".map")) {
    const map = JSON.parse(readFileSync(input, "utf8"));
    map.file = path.basename(output, ".map");
    map.sources = map.sources.map((src) => {
      const original = path.resolve(path.dirname(input), src);
      return path.relative(path.dirname(output), original).split(path.sep).join("/");
    });
    writeFileSync(output, JSON.stringify(map));
  } else if (source) {
    const code = readFileSync(input, "utf8");
    const link = `//# sourceMappingURL=${path.basename(output)}.map`;
    writeFileSync(output, code.replace(/\/\/# sourceMappingURL=.*$/, link));
  } else {
    copyFileSync(input, output);
  }
}
