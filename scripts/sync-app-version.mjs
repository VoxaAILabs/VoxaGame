// Candidate versions come from the desktop package. Published links belong to sync-website-release.mjs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const root = path.resolve(import.meta.dirname, "..");

export function readAppVersion() {
  const { version } = JSON.parse(readFileSync(path.join(root, "apps/desktop/package.json"), "utf8"));
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(version)) {
    throw new Error("Invalid app version in apps/desktop/package.json");
  }
  return version;
}

function syncAppVersion(check) {
  const version = readAppVersion();
  const manifest = readFileSync(path.join(root, "package.json"), "utf8");
  // Preserve the rest of the manifest, including inline arrays and script formatting.
  const updated = JSON.parse(manifest).version === version
    ? manifest
    : manifest.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
  if (JSON.parse(updated).version !== version) throw new Error("Expected a version field in package.json");

  const fallback = `export const APP_VERSION_FALLBACK = ${JSON.stringify(version)};\n`;
  const outputs = [
    ["package.json", updated],
    ["apps/desktop/src/shared/app-version.ts", fallback],
    ["apps/workbench/src/app-version.ts", fallback],
  ];
  const stale = [];
  for (const [file, content] of outputs) {
    const target = path.join(root, file);
    if (existsSync(target) && readFileSync(target, "utf8") === content) continue;
    stale.push(file);
    if (!check) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  if (check && stale.length) {
    console.error(`App version ${version} is out of sync in ${stale.join(", ")}. Run pnpm version:sync.`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { check: { type: "boolean" } } });
  syncAppVersion(values.check);
}
