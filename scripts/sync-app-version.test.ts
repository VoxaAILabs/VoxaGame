// The root Vitest include list excludes scripts. Run from the repo with
// pnpm exec vitest run scripts/sync-app-version.test.ts --root .. --dir "$PWD/scripts" --no-cache
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { assembleHtmlEntry } from "../apps/workbench/scripts/build.mjs";

const script = "scripts/sync-app-version.mjs";
const desktop = "apps/desktop/package.json";
const fallbacks = ["apps/desktop/src/shared/app-version.ts", "apps/workbench/src/app-version.ts"];
const repo = path.resolve(import.meta.dirname, "..");

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "voxa-app-version-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string) => path.join(root, name);
  mkdirSync(file("scripts"));
  copyFileSync(path.join(repo, script), file(script));
  mkdirSync(file("apps/desktop"), { recursive: true });
  const bump = (version: string) => writeFileSync(file(desktop), JSON.stringify({ version }));
  bump("0.3.13");
  writeFileSync(file("package.json"), '{"version": "0.3.13", "other": ["0.3.13"]}\n');
  return { root, file, bump, read: (name: string) => readFileSync(file(name), "utf8") };
}

it("keeps the checked-in mirrors and both initial settings badges on the desktop version", () => {
  const check = run(repo, "--check");
  expect(check.status, check.stderr).toBe(0);
  const { version } = JSON.parse(readFileSync(path.join(repo, desktop), "utf8"));
  const html = assembleHtmlEntry();
  expect(html).toContain(`id="nav-badge-diagnostics">v${version}</span>`);
  expect(html).toContain(`id="app-update-version-badge">v${version}</span>`);
  expect(html).not.toContain("{{APP_VERSION}}");
});

it("detects missing outputs without creating them and skips unchanged files on repeat sync", () => {
  const { root, file } = fixture();
  const check = run(root, "--check");
  expect(check.status).toBe(1);
  for (const target of fallbacks) {
    expect(check.stderr).toContain(target);
    expect(existsSync(file(target))).toBe(false);
  }
  expect(run(root).status).toBe(0);
  const targets = ["package.json", ...fallbacks].map(file);
  for (const target of targets) utimesSync(target, 1000, 1000);
  expect(run(root).status).toBe(0);
  expect(run(root, "--check").status).toBe(0);
  for (const target of targets) expect(statSync(target).mtimeMs).toBe(1_000_000);
});

it("reports all drift before syncing a desktop bump without changing unrelated fields", () => {
  const { root, bump, read } = fixture();
  expect(run(root).status).toBe(0);
  bump("0.3.14");
  const check = run(root, "--check");
  expect(check.status).toBe(1);
  for (const target of ["package.json", ...fallbacks]) {
    expect(check.stderr).toContain(target);
    expect(read(target)).toContain('"0.3.13"');
  }
  expect(run(root).status).toBe(0);
  expect(read("package.json")).toBe('{"version": "0.3.14", "other": ["0.3.13"]}\n');
  for (const target of fallbacks) {
    expect(read(target)).toBe('export const APP_VERSION_FALLBACK = "0.3.14";\n');
  }
  expect(run(root, "--check").status).toBe(0);
});

it.each(fallbacks)("detects an edited %s even when the manifests agree", (target) => {
  const { root, file, read } = fixture();
  expect(run(root).status).toBe(0);
  const original = read(target);
  writeFileSync(file(target), "// stale\n");
  const check = run(root, "--check");
  expect(check.status).toBe(1);
  expect(check.stderr).toContain(target);
  expect(read(target)).toBe("// stale\n");
  expect(run(root).status).toBe(0);
  expect(read(target)).toBe(original);
});

it("fails before writing when the desktop version is invalid", () => {
  const { root, file, bump, read } = fixture();
  bump("bad-version");
  expect(run(root).status).toBe(1);
  expect(JSON.parse(read("package.json")).version).toBe("0.3.13");
  for (const target of fallbacks) expect(existsSync(file(target))).toBe(false);
});
