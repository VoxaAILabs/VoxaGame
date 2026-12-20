import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyManifest } from "./check-owners.mjs";

const script = fileURLToPath(new URL("./check-owners.mjs", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("./lanes.json", import.meta.url)));
test("all pairs and future directories are checked by path segment", () => {
  assert.equal(verifyManifest(manifest), 28);
  const bad = structuredClone(manifest);
  bad.H[0] = "apps/web/src/play/sub/**";
  assert.throws(() => verifyManifest(bad), /Overlap/);
  bad.H[0] = "apps/web/src/PLAY/sub/**";
  assert.throws(() => verifyManifest(bad), /Case collision/);
  bad.H[0] = "apps/web/src/player/**";
  assert.equal(verifyManifest(bad), 28);
});

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "voxa-owners-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=oldold-King",
    "-c", "user.email=kang953741@gmail.com", "-c", "commit.gpgSign=false", ...args], { cwd });
  git("init", "-q");
  const commit = () => { git("add", "-A"); git("commit", "-qm", "Test lane changes"); };
  const run = lane => spawnSync(process.execPath, [script, "--lane", lane, "--base", "HEAD^"], { cwd, encoding: "utf8" });
  mkdirSync(join(cwd, "apps/web/src/play"), { recursive: true });
  mkdirSync(join(cwd, "apps/web/src/create"));
  writeFileSync(join(cwd, "apps/web/src/play/a file.ts"), "sample");
  commit();
  return { cwd, git, commit, run };
}

test("rename checks both ends and returns exit 1 with the violating paths", t => {
  const { git, commit, run } = repository(t);
  git("mv", "apps/web/src/play/a file.ts", "apps/web/src/create/b.ts");
  commit();
  for (const [lane, violation] of [["E", "create/b.ts"], ["H", "play/a file.ts"]]) {
    const result = run(lane);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("apps/web/src/" + violation), result.stderr);
  }
});
test("a lane may change its own file but cannot rename only its case", t => {
  const { git, commit, run } = repository(t);
  git("mv", "apps/web/src/play/a file.ts", "apps/web/src/play/b.ts");
  commit();
  assert.equal(run("E").status, 0);
  git("mv", "apps/web/src/play/b.ts", "apps/web/src/play/temp");
  git("mv", "apps/web/src/play/temp", "apps/web/src/play/B.ts");
  commit();
  assert.match(run("E").stderr, /Case collision/);
});
test("a link inside a permitted directory cannot escape the lane", t => {
  const { git, commit, run, cwd } = repository(t);
  const path = "apps/web/src/play/link";
  if (process.platform === "win32") {
    const blob = git("hash-object", "-w", "apps/web/src/play/a file.ts").toString().trim();
    git("update-index", "--add", "--cacheinfo", "120000," + blob + "," + path);
    git("commit", "-qm", "Test staged symlink");
  } else {
    symlinkSync("../create", join(cwd, path));
    commit();
  }
  const result = run("E");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Symlink.*play\/link/);
});
