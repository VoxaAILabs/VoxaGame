import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// tsc preserves the packages/ tree. Stage pure modules and their relative
// dependencies locally for both the browser and the sealed typechecker.
const leaves = new Map([
  ["voxa-humanoid-skeleton", "core/src/voxa-humanoid-skeleton"],
  ["draco-wasm", "protocol/src/draco-limits"],
  [path.join("vfx-lab", "recipe-core"), "protocol/src/vfx-recipe"],
  [path.join("vfx-lab", "vfx-preset-facts"), "protocol/src/vfx-preset-facts"],
]);
const runtime = "build/three-runtime/src";
for (const file of readdirSync(runtime, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const relative = path.relative(runtime, path.join(file.parentPath, file.name));
  const stem = relative.replace(/(?:\.d\.ts|\.js)(?:\.map)?$/, "");
  if (!leaves.has(stem)) emit(path.join(runtime, relative), path.join("dist", relative));
}
// A transitive dependency such as preset facts has no runtime re-export stub.
for (const [stem, source] of leaves) {
  for (const ext of [".js", ".js.map", ".d.ts", ".d.ts.map"]) {
    emit(path.join("build", source + ext), path.join("dist", stem + ext));
  }
}

function emit(input, output) {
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
  } else if (path.basename(input) !== path.basename(output)) {
    const code = readFileSync(input, "utf8");
    const link = `//# sourceMappingURL=${path.basename(output)}.map`;
    writeFileSync(output, code.replace(/\/\/# sourceMappingURL=.*$/, link));
  } else {
    copyFileSync(input, output);
  }
}
