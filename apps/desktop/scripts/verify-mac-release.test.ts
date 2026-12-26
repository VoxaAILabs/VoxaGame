import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { verifyMacFeed, verifyMacRun } from "./verify-mac-release.mjs";
import { planCiMatrix } from "../../../.github/scripts/plan-ci-matrix.mjs";

const sha = "a".repeat(40);
const mac = "macOS arm64";
const jobs = [
  `Build shared outputs (${mac})`, `Build, Typecheck & Unit (${mac})`,
  `Blender and Seatbelt (${mac}) (${mac})`,
  ...["host-core", "playtest-core", "workbench-cli", "host-templates", "host-e2e", "mobile-shell", "playtest-pilots"]
    .map(shard => `Browser Gates (${mac} · ${shard})`),
  `Desktop Package & Smoke (${mac})`,
].map(name => ({ name, conclusion: "success" }));
const run = {
  url: "https://github.com/VoxaAILabs/VoxaGame/actions/runs/1",
  headSha: sha, workflowName: "VoxaGame Cross-Platform CI",
  status: "completed", event: "workflow_dispatch", conclusion: "success", jobs,
};

it.each([{ include_macos: true }, { run_all_platforms: true }])("accepts the manual target matrix %o", inputs => {
  const plan = planCiMatrix({ eventName: "workflow_dispatch", inputs, ref: "refs/heads/main" });
  const checks = [
    "Plan CI Matrix", `Blender and Seatbelt (${mac}) (${mac})`,
    ...plan.platforms.flatMap(({ label }) =>
      ["Build shared outputs", "Build, Typecheck & Unit", "Desktop Package & Smoke"].map(name => `${name} (${label})`)),
    ...plan.browser_shards.map(shard => `Browser Gates (${shard.displayName})`),
  ].map(name => ({ name, conclusion: "success" }));
  expect(verifyMacRun({ ...run, jobs: checks }, sha)).toEqual({ otherFailures: [], macCiSmoke: "success" });
  const failedWindows = checks.map(job => job.name === "Desktop Package & Smoke (Windows x64)"
    ? { ...job, conclusion: "failure" } : job);
  expect(verifyMacRun({ ...run, jobs: failedWindows, conclusion: "failure" }, sha))
    .toEqual({ otherFailures: ["Desktop Package & Smoke (Windows x64)"], macCiSmoke: "success" });
});

it("requires complete Mac evidence on the same commit, including smoke and the core browser journeys", () => {
  expect(() => verifyMacRun(run, sha)).not.toThrow();
  expect(() => verifyMacRun(run, "b".repeat(40))).toThrow(/commit/);
  expect(() => verifyMacRun({ ...run, event: "pull_request" }, sha)).toThrow();
  expect(() => verifyMacRun({ ...run, conclusion: "failure" }, sha)).toThrow();
  for (const job of jobs) {
    const rest = jobs.filter(other => other !== job);
    for (const conclusion of ["skipped", "failure"]) {
      expect(() => verifyMacRun({ ...run, jobs: [...rest, { ...job, conclusion }] }, sha)).toThrow(job.name);
    }
    expect(() => verifyMacRun({ ...run, jobs: rest }, sha)).toThrow(job.name);
  }
});

it("separates a Windows-only failure from missing Mac evidence without ignoring shared failures", () => {
  const matrixSkipped = { name: "Desktop Package & Smoke (${{ matrix.label }})", conclusion: "skipped" };
  const windows = { name: "Browser Gates (Windows arm64 · workbench-cli)", conclusion: "failure" };
  const partial = { ...run, conclusion: "failure", jobs: [...jobs.slice(0, -1), matrixSkipped, windows] };
  expect(verifyMacRun(partial, sha)).toEqual({ otherFailures: [windows.name], macCiSmoke: "matrix-skipped" });
  expect(() => verifyMacRun({ ...partial, jobs: partial.jobs.slice(1) }, sha)).toThrow(/Mac checks/);
  expect(() => verifyMacRun({ ...partial, jobs: [...partial.jobs, {
    name: "Browser Gates (Linux x64 · heavy-evals)", conclusion: "failure",
  }] }, sha)).toThrow(/shared/);
  expect(() => verifyMacRun({ ...partial, jobs: [...partial.jobs, {
    name: jobs.at(-1)!.name, conclusion: "failure",
  }] }, sha)).toThrow(/Smoke/);
});

it("uses the updater resolver and rejects a replaced ZIP, stale DMG, wrong architecture and stale top-level metadata", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mac-feed-"));
  try {
    const files = await Promise.all(["zip", "dmg"].map(async ext => {
      const url = "VoxaGame-1.2.3-mac-arm64." + ext;
      await writeFile(path.join(dir, url), ext);
      return { url, sha512: createHash("sha512").update(ext).digest("base64"), size: ext.length };
    }));
    const feed = { version: "1.2.3", files, path: files[0]!.url, sha512: files[0]!.sha512 };
    const write = (data: unknown) => writeFile(path.join(dir, "latest-mac.yml"), JSON.stringify(data));
    const verify = () => verifyMacFeed(dir, feed.version);
    await write(feed);
    expect((await verify()).zip.file).toBe(feed.path);
    for (const patch of [
      { version: "1.2.4" }, { sha512: "stale" }, { path: files[1]!.url }, { files: [files[0]] },
      { files: [...files, files[0]] }, { files: [files[0], { ...files[1], size: 123 }] },
      { files: files.map(f => ({ ...f, url: f.url.replace("arm64", "x64") })) },
    ]) {
      await write({ ...feed, ...patch });
      await expect(verify()).rejects.toThrow();
    }
    await write(feed);
    await writeFile(path.join(dir, feed.path), "bad");
    await expect(verify()).rejects.toThrow(/Stale release metadata/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
