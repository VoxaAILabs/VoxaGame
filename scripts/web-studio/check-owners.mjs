import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifestFile = fileURLToPath(new URL("./lanes.json", import.meta.url));
const lanes = [..."ABCDEFGH"];
const fold = path => path.normalize("NFC").toLowerCase();
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd();
const root = () => git("rev-parse", "--show-toplevel");
const matches = (rule, path) => rule.endsWith("/**") ? path.startsWith(rule.slice(0, -2)) : path === rule;
const base = rule => rule.replace(/\/\*\*$/, "");

function checkPath(path) {
  if (!path || path.includes("\\") || path.split("/").some(s => !s || s === "." || s === ".." || s === ".git")) {
    throw new Error("Invalid path " + JSON.stringify(path));
  }
}

function recordCase(cases, path, errors) {
  const parts = path.split("/");
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? prefix + "/" + part : part;
    const key = fold(prefix);
    if (cases.has(key) && cases.get(key) !== prefix) {
      errors.add("Case collision: " + cases.get(key) + " and " + prefix + " in " + path);
    }
    cases.set(key, prefix);
  }
}

function inspectLocal(dir, path, errors, recursive = false) {
  let prefix = "";
  for (const part of path.split("/")) {
    prefix = prefix ? prefix + "/" + part : part;
    const stat = lstatSync(resolve(dir, prefix), { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      errors.add("Symlink: " + prefix + " in " + path);
      return;
    }
    if (!stat.isDirectory()) return;
  }
  if (recursive) {
    for (const name of readdirSync(resolve(dir, path))) inspectLocal(dir, path + "/" + name, errors, true);
  }
}

function readTree(ref, cases, errors) {
  const links = new Set();
  for (const record of git("ls-tree", "-rz", "--full-tree", ref).split("\0").filter(Boolean)) {
    const path = record.slice(record.indexOf("\t") + 1);
    recordCase(cases, path, errors);
    if (/^(120000|160000) /.test(record)) links.add(path);
  }
  return links;
}

export function verifyManifest(manifest, dir = root()) {
  if (Object.keys(manifest).sort().join(",") !== lanes.join(",") ||
    !lanes.every(l => Array.isArray(manifest[l]) && manifest[l].length) ||
    Object.values(manifest).flat().length !== 41) throw new Error("Expected A-H with 41 paths");
  const errors = new Set();
  const cases = new Map();
  const rules = [];
  for (const lane of lanes) {
    for (const rule of manifest[lane]) {
      const path = base(rule);
      checkPath(path);
      if (!/^[A-Za-z0-9._/-]+$/.test(path)) throw new Error("Invalid rule " + rule);
      recordCase(cases, path, errors);
      inspectLocal(dir, path, errors, rule.endsWith("/**"));
      for (const other of rules) {
        if (fold(path) === fold(base(other.rule)) || matches(fold(rule), fold(base(other.rule))) ||
            matches(fold(other.rule), fold(path))) {
          errors.add("Overlap: " + other.lane + " " + other.rule + " and " + lane + " " + rule);
        }
      }
      rules.push({ lane, rule });
    }
  }
  for (const link of readTree("HEAD", cases, errors)) {
    if (rules.some(({ rule }) => matches(rule, link) || (base(rule) + "/").startsWith(link + "/"))) {
      errors.add("Symlink or submodule: " + link);
    }
  }
  if (errors.size) throw new Error([...errors].join("\n"));
  return lanes.length * (lanes.length - 1) / 2;
}

export function checkLane(manifest, lane, ref) {
  if (!lanes.includes(lane) || !ref || ref.startsWith("-")) throw new Error("Invalid lane or base");
  const commit = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
  const mergeBase = git("merge-base", commit, "HEAD");
  const changes = git("diff", "--name-status", "-z", "-M", commit + "...HEAD", "--").split("\0");
  const errors = new Set();
  const cases = new Map();
  const oldLinks = readTree(mergeBase, cases, errors);
  const newLinks = readTree("HEAD", cases, errors);
  const dir = root();
  for (let i = 0; i < changes.length && changes[i];) {
    const status = changes[i++];
    const count = /^[RC]/.test(status) ? 2 : 1;
    for (let j = 0; j < count; j++) {
      const path = changes[i++];
      checkPath(path);
      if (!manifest[lane].some(rule => matches(rule, path))) errors.add("Outside lane " + lane + ": " + path);
      if (oldLinks.has(path) || newLinks.has(path)) errors.add("Symlink or submodule: " + path);
      inspectLocal(dir, path, errors);
    }
  }
  if (errors.size) throw new Error([...errors].join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (lstatSync(manifestFile).isSymbolicLink()) throw new Error("Symlink: " + manifestFile);
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--verify-manifest") {
      const pairs = verifyManifest(manifest);
      console.log("41 paths, " + pairs + " lane pairs, 0 overlaps");
    } else if (args.length === 4 && args[0] === "--lane" && args[2] === "--base") {
      checkLane(manifest, args[1], args[3]);
      verifyManifest(manifest);
      console.log("Lane " + args[1] + " owns every changed path");
    } else throw new Error("Use --verify-manifest or --lane A..H --base <ref>");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
