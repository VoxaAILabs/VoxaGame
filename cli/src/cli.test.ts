import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { PUBLISH_RELEASE_MARKER_PATH, StudioHost, extractZipEntries } from "@pressmake/studio-host";
import {
  PLAYTEST_RUNNER_UNAVAILABLE_CODE,
  SIMULATE_RUNNER_UNAVAILABLE_CODE,
  createMcpStudioSession as createPlaywrightFreeMcpSession,
  servePressMakeMcpStdio,
} from "./mcp-core.js";
import { parseMcpEntryArgs } from "./mcp-entry.js";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

describe("@pressmake/cli — local zero-cloud-compute workflow, repeat-init guard, invalid-domain publish & symlink bin", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-cli-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }, 30_000);

  const cliBin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const runCli = (args: string[], timeoutMs = 120_000) =>
    spawnSync(process.execPath, [cliBin, ...args], { encoding: "utf8", timeout: timeoutMs });

  it("keeps browser tooling out of help, init and status but requires it for verification", () => {
    const guard = `import { registerHooks } from "node:module";
      registerHooks({ resolve(id, context, next) {
        if (id === "@pressmake/playtest" || id === "playwright-core") {
          throw new Error("Browser runner requested");
        }
        if (process.argv[2] === "--help" && id === "@pressmake/studio-host") {
          throw new Error("Full StudioHost requested for help");
        }
        return next(id, context);
      }});`;
    const run = (...args: string[]) => spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(guard), cliBin, ...args,
    ], { encoding: "utf8" });
    const dir = path.join(tmpDir, "offline");
    for (const args of [["--help"], ["init", dir, "--skeleton", "pixel-dash"], ["status", dir]]) {
      const result = run(...args);
      expect(result.status, result.stderr).toBe(0);
    }
    const result = run("playtest", dir, "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: "Browser runner requested" });
  });

  it("honors explicit engines and reports candidate TypeScript source locations", async () => {
    expect((await runCliCommand(["--help"])).stdout).toContain("--engine three-3d|phaser-2d|godot-4");
    for (const args of [["--engine", "unknown"], ["--engine=three-3d", "--skeleton", "pixel-dash"]]) {
      const invalid = await runCliCommand(["init", path.join(tmpDir, "invalid"), ...args]);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain("--engine");
    }
    expect(await readdir(tmpDir)).toEqual([]);
    for (const engine of ["three-3d", "phaser-2d", "godot-4"]) {
      const dir = path.join(tmpDir, engine);
      const args = engine === "three-3d" ? ["--skeleton", "blank"] : [];
      const init = await runCliCommand(["init", dir, "--engine", engine, ...args]);
      expect(init.exitCode, init.stderr).toBe(0);
      expect(init.stdout).toContain("Initialized VoxaGame project");
      expect(init.stdout).toContain("Engine: " + engine);
    }
    const dir = path.join(tmpDir, "three-3d");
    const file = path.join(dir, "src/main.ts");
    await writeFile(file, 'const broken: number = "bad";\n' + await readFile(file, "utf8"));
    const build = await runCliCommand(["build", dir]);
    expect(build.exitCode).toBe(1);
    expect(build.stderr).toMatch(/src\/main\.ts:1.*not assignable/);
  }, 60_000);

  it("prints actionable strict gate reasons, device, action and replay error in JSON and text", async () => {
    const dir = path.join(tmpDir, "strict");
    expect((await runCliCommand(["init", dir])).exitCode).toBe(0);
    const { PlaywrightPlaytestRunner } = await import("@pressmake/playtest");
    const error = "Missing trusted input or release on the intended target";
    let failed = false;
    const run = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(async params =>
      PlaytestEvidenceSchema.parse({
        evidenceId: "test", artifactDigestHex: params.artifact.artifactDigestHex, testSuiteVersion: "1",
        seed: params.seed, startSceneId: params.startSceneId, hookDetected: true, promotable: !failed,
        verificationLevel: failed ? "failed" : "gameplay_verified", visualGateMode: "visual-review-v2",
        visualDeliveryStatus: "pending_visual_review", playabilityStatus: failed ? "failed" : "verified",
        environments: [{ browserName: "chromium", browserVersion: "136", gpuBackend: "angle-metal",
          renderMode: "hardware", webgl2Available: true, viewportId: "mobile", viewportWidth: 390, viewportHeight: 844 }],
        assertions: [{ id: "quality_action_replayed", viewportId: "mobile", name: "Turn and boost",
          mandatory: true, passed: !failed, ...(failed ? { message: error } : {}) }],
        qualityAssessment: {
          schemaVersion: 1, artifactDigestHex: params.artifact.artifactDigestHex, suiteVersion: "1",
          archetypeId: "custom-2d-runtime", renderBackend: "canvas2d", tier: "playable_needs_polish",
          score0to10: 9, checks: [{ id: "audio_responsiveness", name: "Audio", required: true,
            passed: true, detail: "running", score: 1 }], rejectionReasons: [], createdAt: new Date().toISOString(),
        },
        contactSheetPaths: ["mobile.png"], consoleErrors: [], pageErrors: [], durationMs: 10, createdAt: new Date().toISOString(),
      }));
    try {
      const args = ["playtest", dir, "--require-quality", "deliverable"];
      const pending = await runCliCommand([...args, "--json"]);
      expect(pending.exitCode, pending.stderr).toBe(1);
      expect(JSON.parse(pending.stdout)).toMatchObject({
        ok: false, promotable: true, visualDeliveryStatus: "pending_visual_review",
        rejectionReasons: [expect.stringMatching(/pending_visual_review.*visual_passed/)],
        qualityAssessment: { rejectionReasons: [expect.stringContaining("pending_visual_review")] },
      });
      failed = true;
      const json = await runCliCommand([...args, "--json"]);
      expect(JSON.parse(json.stdout).failures).toEqual([
        { id: "quality_action_replayed", device: "mobile", action: "Turn and boost", error },
      ]);
      const text = await runCliCommand(args);
      expect(text.exitCode).toBe(1);
      expect(text.stdout).toContain("pending_visual_review");
      expect(text.stdout).toContain("[mobile:quality_action_replayed] Turn and boost: " + error);
    } finally {
      run.mockRestore();
    }
  }, 60_000);

  it("rejects ambiguous command arguments before project recovery and never substitutes an invalid seed", async () => {
    const absent = path.join(tmpDir, "absent");
    for (const args of [
      ["status", absent, "extra"], ["build", absent, "--bad"],
      ["commit", absent, "--message"], ["commit", absent, "--message=one", "--message", "two"],
      ["export", absent], ["export", absent, "--format=zip"], ["export", absent, "--format=single-html", "--out"],
      ["export", absent, "--format=single-html", "--revision=0"], ["verify-revision", absent, "--revision=1.5"],
      ["verify-revision", absent, "--revision=9007199254740992"], ["verify-revision", absent, "--out=bad.html"],
      ["verify-revision", absent, "--revision=1", "--revision", "2"], ["verify-revision", absent, "--json", "--json"],
      ["tune", absent, "runSpeed="], ["tune", absent, "runSpeed=300", "extra"],
      ["tune", absent, "runSpeed=300=1"], ["tune", absent, "runSpeed=300", "runSpeed=310"],
      ["publish", absent, "--target=byo-zip", "--target", "byo-zip"],
      ["rollback", "", "1"], ["mcp", "--workspace="], ["mcp", "--workspce", absent], ["mcp", absent, "extra"],
    ]) {
      const res = await runCliCommand(args);
      expect(res.exitCode, args.join(" ")).toBe(1);
      expect(res.stderr).toMatch(/argument|requires|duplicate|expected|unknown/i);
    }
    const byo = ["publish", absent, "--target=byo-zip"];
    expect(await runCliCommand(byo)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/--out .*required/) });
    expect(await runCliCommand([...byo, "--out=game.zip.bak"])).toMatchObject({
      exitCode: 1, stderr: expect.stringMatching(/--out must end with \.zip/),
    });
    expect(await runCliCommand([...byo, "--out", path.join(absent, ".pressmake/cas/out.zip")])).toMatchObject({
      exitCode: 1, stderr: expect.stringMatching(/must stay in \.pressmake\/exports/),
    });
    for (const raw of ["1.5", "not-a-seed", "9007199254740992"]) {
      const res = await runCliCommand(["playtest", absent, "--seed", raw, "--json"]);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, error: "--seed requires a safe integer" });
    }
    expect((await runCliCommand(["mcp", "--help"])).stdout).toMatch(/Usage: pressmake mcp/);
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it("documents sealed exports and ship checks and never bootstraps an empty history", async () => {
    const help = runCli(["--help"]).stdout;
    expect(help).toContain("export [dir] --format single-html");
    expect(help).toContain("verify-revision [dir] [--revision <n>]");
    const dir = path.join(tmpDir, "empty");
    await initLocalProject({ targetDir: dir, name: "Empty" });
    for (const args of [["export", dir, "--format=single-html"], ["verify-revision", dir]]) {
      const missing = await runCliCommand([...args, "--json"]);
      expect(missing.exitCode).toBe(1);
      expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/No committed revision/) });
      const unknown = await runCliCommand([...args, "--revision", "99"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toMatch(/Revision v99 not found/);
    }
    expect((await runCliCommand(["status", dir])).stdout).toContain("History: 0 committed");
  }, 30_000);

  it("sanitizes the commit title and distinguishes a recorded ship failure from a command error", async () => {
    const dir = path.join(tmpDir, "failed-ship");
    await initLocalProject({ targetDir: dir, name: "Failed ship", skeletonId: "pixel-dash" });
    const { PlaywrightPlaytestRunner } = await import("@pressmake/playtest");
    const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
    const { makePassingPlaytest } = await import(fixture.href) as { makePassingPlaytest(version: string): PlaytestExecutor };
    const runner = makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
    const playtest = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(runner.run);
    try {
      const commit = await runCliCommand(["commit", dir, "--message", "Save custom-secret api_key=fake-key\nBody"],
        { env: { GITHUB_TOKEN: "custom-secret" } });
      expect(commit.exitCode, commit.stderr).toBe(0);
      const status = await runCliCommand(["status", dir]);
      expect(status.stdout).toContain("Save ");
      expect(status.stdout).not.toMatch(/custom-secret|fake-key|Body/);
      playtest.mockImplementationOnce(async input => ({
        ...await runner.run(input), verificationLevel: "failed", promotable: false, pageErrors: ["Ship test error"],
      }));
      const failed = await runCliCommand(["verify-revision", dir, "--json"]);
      expect(failed.exitCode).toBe(1);
      expect(playtest).toHaveBeenLastCalledWith(expect.objectContaining({ fastSmoke: false }));
      const receipt = JSON.parse(failed.stdout);
      expect(receipt).toMatchObject({
        ok: false, revision: 1, verificationLevel: "failed", workbenchEvidenceUpdated: true, needsFullShipCheck: true,
      });
      expect(receipt.reasons.length).toBeGreaterThan(0);
      const { project, ledger } = await openLocalProject(dir);
      try {
        expect(ledger.getRevision(project.projectId, 1)).toMatchObject({ evidenceId: receipt.evidenceId, needsFullShipCheck: true });
      } finally { ledger.close(); }
    } finally { playtest.mockRestore(); }
  }, 60_000);

  it("preserves commit titles and session, verifies the fast tweak and exports the selected seal across reopens", async () => {
    const dir = path.join(tmpDir, "history");
    await initLocalProject({ targetDir: dir, name: "History", skeletonId: "pixel-dash" });
    const run = async (...args: string[]) => {
      const result = await runCliCommand(args);
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      return result.stdout;
    };
    const readRevision = async (n: number) => {
      const { ledger, project } = await openLocalProject(dir);
      try {
        const record = ledger.getRevision(project.projectId, n)!;
        return {
          record,
          session: ledger.getSessionSnapshot(project.projectId, n),
          evidence: ledger.getCurrentShipEvidence(record),
        };
      } finally { ledger.close(); }
    };
    await run("commit", dir, "--message", "First custom title");
    const first = await readRevision(1);
    expect(first.session).toBeTruthy();
    await appendFile(path.join(dir, "src/style.css"), "\n:root{--cli-title-marker:2}\n");
    await run("commit", dir, "--message=Second custom title");
    const second = await readRevision(2);
    expect(second.record).toMatchObject({ summary: "Second custom title", verificationTrack: "fast_tweak", needsFullShipCheck: true });
    expect(second.session).toEqual(first.session);
    expect((await readRevision(1)).record.summary).toBe("First custom title");
    const status = await run("status", dir);
    expect(status).toMatch(/v1  \w+  First custom title$/m);
    expect(status).toMatch(/v2  \w+  Second custom title$/m);

    // A dirty workspace must not change the revision under test or leak into either export.
    await appendFile(path.join(dir, "index.html"), "<!-- uncommitted-marker -->");
    const ship = JSON.parse(await run("verify-revision", dir, "--revision", "2", "--json"));
    expect(ship).toMatchObject({
      ok: true, revision: 2, artifactDigestHex: second.record.artifactDigestHex,
      verificationLevel: "gameplay_verified", verificationTrack: "full_gate",
      workbenchEvidenceUpdated: true, needsFullShipCheck: false,
    });
    expect(ship.evidenceId).not.toBe(second.record.evidenceId);
    const reopened = await readRevision(2);
    expect(reopened.record).toMatchObject({ evidenceId: ship.evidenceId, verificationTrack: "full_gate", needsFullShipCheck: false });
    expect(reopened.evidence?.evidenceId).toBe(ship.evidenceId);
    const reused = JSON.parse(await run("verify-revision", dir, "--skip-if-verified", "--json"));
    expect(reused).toMatchObject({ ok: true, revision: 2, alreadyFullVerified: true, workbenchEvidenceUpdated: false, evidenceId: ship.evidenceId });

    const output = path.join(tmpDir, "release", "game.html");
    const exported = JSON.parse(await run("export", dir, "--format", "single-html", "--revision=1", "--out", output, "--json"));
    const bytes = await readFile(output);
    expect(exported).toMatchObject({
      ok: true, revision: 1, artifactDigestHex: first.record.artifactDigestHex, htmlBytes: bytes.length,
      htmlSha256Hex: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(exported.inlinedEntryCount).toBeGreaterThanOrEqual(2);
    expect(exported.embeddedAssetCount).toBeGreaterThan(0);
    expect(bytes.toString()).toContain("<!doctype html>");
    expect(bytes.toString()).not.toMatch(/uncommitted-marker|--cli-title-marker|src="\.\/assets\/main\.js"/);
    const latest = await run("export", dir, "--format=single-html");
    expect(latest).toContain(second.record.artifactDigestHex);
    const html = await readFile(path.join(dir, ".pressmake/exports/v2.html"), "utf8");
    expect(html).toContain("--cli-title-marker");
    expect(html).not.toContain("uncommitted-marker");
    for (const dest of ["index.html", ".pressmake/cas/index.html", ".pressmake/ledger.sqlite"]) {
      const rejected = await runCliCommand(["export", dir, "--format=single-html", "--out", path.join(dir, dest)]);
      expect(rejected.exitCode).toBe(1);
    }
    expect(await readFile(path.join(dir, "index.html"), "utf8")).toContain("uncommitted-marker");
    expect((await readRevision(1)).record.evidenceId).toBe(first.record.evidenceId);
  }, 180_000);

  it("rejects malformed prompt, quality, and JSON options before accessing a workspace", async () => {
    const absent = path.join(tmpDir, "absent");
    for (const args of [[], [""], ["  "], ["--name", "Example"], ["-h"], ["--prompt=-h"]]) {
      const invalid = runCli(["init", absent, ...(args[0]?.startsWith("--prompt=") ? args : ["--prompt", ...args])]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--prompt requires a non-empty value/);
      expect(invalid.stdout).toBe("");
    }
    for (const args of [[], [""], ["  "], ["--json"], ["-h"], ["best"]]) {
      const invalid = runCli(["playtest", absent, "--require-quality", ...args]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--require-quality/);
      expect(invalid.stdout).toBe("");
    }
    for (const args of [["--json=foo"], ["--json", "foo"]]) {
      const invalid = runCli(["playtest", absent, ...args]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--json does not take a value|Unexpected argument: foo/);
      expect(invalid.stdout).toBe("");
    }
    for (const extra of [["--measure-frame-cadence=yes"], ["--measure-frame-cadence", "--measure-frame-cadence"]]) {
      const invalid = runCli(["playtest", absent, ...extra]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--measure-frame-cadence/);
      expect(invalid.stdout).toBe("");
    }
    expect(await readdir(tmpDir)).toEqual([]);
  }, 90_000);

  it.each([
    ["A hydrofoil race over ocean waves", "ocean-skiff-3d"],
    ["A rainy midnight street racer with nitro", "street-racer-3d"],
  ] as const)("keeps the CLI route and playtest profile for %s after reopening", async (prompt, archetypeId) => {
    const dir = path.join(tmpDir, archetypeId);
    const init = runCli(["init", dir, "--prompt", prompt]);
    expect(init.status, init.stderr).toBe(0);
    const ctx = await openLocalProject(dir);
    try {
      expect(ctx.project).toMatchObject({ engineId: "three-3d", skeletonId: "blank", archetypeId });
      expect(ctx.ledger.getProjectPolicy(ctx.project.projectId)?.profile).toMatchObject({ archetypeId });
    } finally { ctx.ledger.close(); }
  });

  it("rejects empty, missing, and unknown skeleton IDs before claiming the workspace", async () => {
    const dir = path.join(tmpDir, "unclaimed");
    for (const flagArgs of [[], [""], ["  \t"], ["--name", "Example"], ["unknown-template"]]) {
      const result = await runCliCommand(["init", dir, "--skeleton", ...flagArgs]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/skeleton/i);
      expect(await readdir(tmpDir)).toEqual([]);
    }
    await mkdir(dir);
    await expect(initLocalProject({ targetDir: dir, name: "Example", skeletonId: " " }))
      .rejects.toThrow(/non-empty template ID/);
    await expect(initLocalProject({ targetDir: dir, name: "Example", skeletonId: "unknown-template" }))
      .rejects.toThrow(/Unknown skeleton/);
    expect(await readdir(dir)).toEqual([]);
    expect((await runCliCommand(["--help"])).stdout).toContain("lantern-hopper");
    const valid = await runCliCommand(["init", dir, "--skeleton", "lantern-hopper"]);
    expect(valid.exitCode, valid.stderr).toBe(0);
    expect(valid.stdout).toContain('project "Lantern Hopper"');
  });
  it("rejects a linked project metadata directory before reading project.json", async () => {
    const workspace = path.join(tmpDir, "project");
    const externalMetadata = path.join(tmpDir, "metadata");
    await mkdir(workspace);
    await mkdir(externalMetadata);
    await writeFile(path.join(externalMetadata, "project.json"), "not JSON");
    await symlink(externalMetadata, path.join(workspace, ".pressmake"),
      process.platform === "win32" ? "junction" : "dir");
    await expect(openLocalProject(workspace)).rejects.toThrow(/symlink\/junction/i);
  });

  it("runs init, repeat-init rejection, build, standalone playtest, commit, tune, rollback, safe publish, and symlink bin", async () => {
    const projDir = path.join(tmpDir, "my-cove");

    const initRes = await runCliCommand(["init", projDir, "--name", "My Sunlit Cove"]);
    expect(initRes.exitCode).toBe(0);
    expect(initRes.stdout).toContain("My Sunlit Cove");

    const projectJsonBefore = await readFile(path.join(projDir, ".pressmake/project.json"), "utf8");
    const htmlPath = path.join(projDir, "index.html");
    const origHtml = await readFile(htmlPath, "utf8");
    const editedHtml = origHtml.replace("日落海湾", "用户自定义日落海湾");
    await writeFile(htmlPath, editedHtml, "utf8");

    // P0-7: Repeated `init` MUST fail WITHOUT overwriting index.html or changing projectId!
    const repeatInit = await runCliCommand(["init", projDir, "--name", "Hijack"]);
    expect(repeatInit.exitCode).toBe(1);
    expect(repeatInit.stderr).toMatch(/already an initialized Press Make project/);
    expect(await readFile(htmlPath, "utf8")).toBe(editedHtml);
    expect(await readFile(path.join(projDir, ".pressmake/project.json"), "utf8")).toBe(
      projectJsonBefore,
    );

    const buildRes = await runCliCommand(["build", projDir]);
    expect(buildRes.exitCode).toBe(0);
    expect(buildRes.stdout).toContain("digestLabel:");

    const statusRes = await runCliCommand(["status", projDir]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("My Sunlit Cove");

    // P1-4: Standalone `pressmake playtest` command with seed=0!
    const playRes = await runCliCommand(["playtest", projDir, "--seed", "0"]);
    expect(playRes.exitCode, `playtest failed:\nSTDOUT:\n${playRes.stdout}\nSTDERR:\n${playRes.stderr}`).toBe(0);
    expect(playRes.stdout).toContain("Playtest PASSED (gameplay_verified)");
    for (const extra of [[], ["--require-quality=deliverable"]] as const) {
      const json = runCli(["playtest", projDir, "--seed", "0", "--json", ...extra]);
      expect(
        json.status,
        `${json.stderr}${json.error ? `\nerror=${json.error.message}` : ""}${json.signal ? `\nsignal=${json.signal}` : ""}`,
      ).toBe(0);
      expect(JSON.parse(json.stdout)).toMatchObject({
        ok: true,
        promotable: true,
        verificationLevel: "gameplay_verified",
        qualityAssessment: { tier: "deliverable" },
      });
    }
    // Verify --require-quality=deliverable still exits 1 when a playable build lacks deliverable quality (e.g., muted audio -> unverified)
    const audioPath = path.join(projDir, "src/game/audio.ts");
    const origAudio = await readFile(audioPath, "utf8");
    try {
      await writeFile(audioPath, origAudio.replace("if (!this.unlockAttempted) return;", "return;"), "utf8");
      const unverifiedJson = runCli(["playtest", projDir, "--seed", "0", "--json", "--require-quality=deliverable"]);
      expect(
        unverifiedJson.status,
        `${unverifiedJson.stderr}${unverifiedJson.error ? `\nerror=${unverifiedJson.error.message}` : ""}${unverifiedJson.signal ? `\nsignal=${unverifiedJson.signal}` : ""}`,
      ).toBe(1);
      expect(JSON.parse(unverifiedJson.stdout)).toMatchObject({
        ok: false,
        promotable: true,
        verificationLevel: "gameplay_verified",
      });
    } finally {
      await writeFile(audioPath, origAudio, "utf8");
    }

    // Commit verified v1 (picks up user's edited index.html!)
    const commitRes = await runCliCommand(["commit", projDir, "--message", "Initial Sunlit Cove"]);
    expect(commitRes.exitCode, `commit failed:\nSTDOUT:\n${commitRes.stdout}\nSTDERR:\n${commitRes.stderr}`).toBe(0);
    expect(commitRes.stdout).toContain("Committed verified v1");

    // Tune runSpeed -> v2
    const tuneRes = await runCliCommand(["tune", projDir, "runSpeed=320"]);
    expect(tuneRes.exitCode, `tune failed:\nSTDOUT:\n${tuneRes.stdout}\nSTDERR:\n${tuneRes.stderr}`).toBe(0);
    expect(tuneRes.stdout).toContain("Committed v2");

    // Rollback v2 -> v1
    const rbRes = await runCliCommand(["rollback", projDir, "1"]);
    expect(rbRes.exitCode).toBe(0);
    expect(rbRes.stdout).toContain("Rolled back preview to v1");

    // P1-5: Invalid domain MUST fail publish WITHOUT mutating published_rev!
    const badPub = await runCliCommand(["publish", projDir, "1", "--domain", "not_a_valid_domain!"]);
    expect(badPub.exitCode).toBe(1);
    const ctxCheck = await openLocalProject(projDir);
    expect(ctxCheck.ledger.getProject(ctxCheck.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxCheck.ledger.close();

    // Valid domain publish succeeds
    const pubRes = await runCliCommand(["publish", projDir, "1", "--domain", "pmplay.gg"]);
    expect(pubRes.exitCode).toBe(0);
    expect(pubRes.stdout).toMatch(/https:\/\/[a-z2-7]{52}\.pmplay\.gg/);

    // P0-7: Concurrent `init` on the SAME empty directory -> strictly ONE succeeds and ONE fails!
    const raceDir = path.join(tmpDir, "race-empty");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(raceDir, { recursive: true });
    const [raceA, raceB] = await Promise.all([
      runCliCommand(["init", raceDir, "--name", "Race A"]),
      runCliCommand(["init", raceDir, "--name", "Race B"]),
    ]);
    const okCount = [raceA, raceB].filter((r) => r.exitCode === 0).length;
    const failCount = [raceA, raceB].filter((r) => r.exitCode !== 0).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    // P0-2: Failed init on newly created dir uses non-recursive rmdir -> NEVER deletes a succeeding init's project!
    const cleanupRaceDir = path.join(tmpDir, "cleanup-race-proj");
    const badSkeletonInit = await runCliCommand([
      "init",
      cleanupRaceDir,
      "--name",
      "Bad Skeleton",
      "--skeleton",
      "nonexistent-skeleton",
    ]);
    expect(badSkeletonInit.exitCode).toBe(1);
    const validInitAfterFail = await runCliCommand(["init", cleanupRaceDir, "--name", "Clean Recovery"]);
    expect(validInitAfterFail.exitCode).toBe(0);
    expect(await readFile(path.join(cleanupRaceDir, ".pressmake/project.json"), "utf8")).toContain(
      "Clean Recovery",
    );

    // P0-7: Initializing an existing empty directory via a symlink/junction ancestor MUST be rejected!
    const realParent = path.join(tmpDir, "real-parent");
    const emptyChild = path.join(realParent, "empty-child");
    await mkdir(emptyChild, { recursive: true });
    const symParent = path.join(tmpDir, "sym-parent");
    await symlink(realParent, symParent, process.platform === "win32" ? "junction" : "dir");
    const symInit = await runCliCommand(["init", path.join(symParent, "empty-child")]);
    expect(symInit.exitCode).toBe(1);
    expect(symInit.stderr).toMatch(/Symlink ancestor forbidden/);

    // P2-2: Invoking compiled CLI directly AND via symlink (when OS permits file symlinks) works cleanly!
    const cliDistPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const directRun = spawnSync(process.execPath, [cliDistPath, "--help"], { encoding: "utf8" });
    expect(directRun.status).toBe(0);
    expect(directRun.stdout).toContain("Press Make CLI");

    const binLink = path.join(tmpDir, "pressmake-symlink.mjs");
    let createdFileSymlink = false;
    try {
      await symlink(cliDistPath, binLink, "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }
    if (createdFileSymlink) {
      const symRun = spawnSync(process.execPath, [binLink, "--help"], { encoding: "utf8" });
      expect(symRun.status).toBe(0);
      expect(symRun.stdout).toContain("Press Make CLI");
    }
  }, 300_000);

  it("Wave 4: protects dirty source and project state when validating offline export destinations", async () => {
    const dir = path.join(tmpDir, "game");
    const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
    const { makePassingPlaytest } = await import(fixture.href);
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const snapshot = await host.createProject({
        targetDir: dir, name: "Exports", engineId: "phaser-2d", skeletonId: "pixel-dash", autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: snapshot.project.projectId });
      expect(v1?.committed).toBe(true);
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, publishedRev: null });
    } finally { await host.close(); }

    await appendFile(path.join(dir, "index.html"), "<!-- unsaved entry -->");
    await writeFile(path.join(dir, "src/template.html"), "dirty template");
    await writeFile(path.join(dir, "src/assets.zip"), "dirty assets");
    await writeFile(path.join(dir, "source.zip"), "dirty archive");
    const linked = path.join(tmpDir, "linked");
    await symlink(path.join(dir, ".pressmake/cas"), linked, process.platform === "win32" ? "junction" : "dir");
    const protectedFiles = [
      "index.html", "src/template.html", "src/assets.zip", "source.zip", ".pressmake/project.json", ".pressmake/ledger.sqlite",
    ];
    const before = await Promise.all(protectedFiles.map(file => readFile(path.join(dir, file))));
    const publish = ["publish", dir, "--target", "byo-zip", "--out"];
    const html = ["export", dir, "--format=single-html", "--out"];
    for (const [command, dest, reason] of [
      [publish, "index.html", /\.zip/],
      [publish, ".pressmake/project.json", /\.zip/],
      [publish, ".pressmake/ledger.sqlite", /\.zip/],
      [publish, ".pressmake/cas/out.zip", /\.pressmake/],
      [publish, ".pressmake/exports/../ledger.zip", /\.pressmake/],
      [publish, ".PRESSMAKE/exports-old/out.ZIP", /\.pressmake/],
      [publish, "../other/.pressmake/cas/out.zip", /\.pressmake/],
      [publish, "source.zip", /source/],
      [publish, "src/assets.zip", /source/],
      [publish, "src/new/out.zip", /source/],
      [publish, "../linked/out.zip", /symlink/i],
      [html, "src/template.html", /source/],
      [html, "index.html", /index\.html/],
      [html, ".pressmake/cas/out.html", /\.pressmake/],
    ] as const) {
      const result = await runCliCommand([...command, `${dir}/${dest}`]);
      expect(result.exitCode, dest).toBe(1);
      expect(result.stderr, dest).toMatch(reason);
      for (const [i, file] of protectedFiles.entries()) {
        expect((await readFile(path.join(dir, file))).equals(before[i]!), `${dest} changed ${file}`).toBe(true);
      }
    }
    expect(await readdir(path.join(dir, ".pressmake/cas"))).not.toContain("out.zip");
    expect(await readdir(tmpDir)).not.toContain("other");
    expect(await readdir(path.join(dir, "src"))).not.toContain("new");
    const status = await runCliCommand(["status", dir]);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.stdout).toContain("Publish: (unpublished)");

    const output = path.join(dir, ".pressmake/exports/game.zip");
    const first = await runCliCommand([...publish, output]);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(extractZipEntries(await readFile(output)).has("Launch-macOS.command")).toBe(false);
    for (const dest of [output, path.join(tmpDir, "game-release", "game.ZIP")]) {
      const result = await runCliCommand([...publish, dest, "--include-launchers"]);
      expect(result.exitCode, result.stderr).toBe(0);
      const entries = extractZipEntries(await readFile(dest));
      expect(entries.get("index.html")!.toString()).not.toContain("unsaved entry");
      for (const name of [PUBLISH_RELEASE_MARKER_PATH, "Launch-macOS.command", "Launch-Linux.sh", "Launch-Windows.bat", "README-PLAY.txt"]) {
        expect(entries.has(name), name).toBe(true);
      }
    }
    const { ledger, project } = await openLocalProject(dir);
    try {
      expect(ledger.getProject(project.projectId)!.pointers).toMatchObject({ previewRev: 1, publishedRev: null });
    } finally { ledger.close(); }
  }, 60_000);

  it("Wave 4: supports real deploy targets (byo-zip, mocked s3-r2 --no-verify-live, fail-closed env guards) and Playwright-free mcp-core/mcp-entry", async () => {
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([34, 211, 238, 255]) });
    const mockPlaytest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        const frameDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(frameDir, { recursive: true });
        const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
        await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-cli-w4-${Math.random().toString(36).slice(2)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: frameFor(vp.id),
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 10,
          createdAt: new Date().toISOString(),
        });
      },
    };

    // 1. Verify mcp-core.ts and mcp-entry.ts have ZERO Playwright imports
    const mcpCoreSrc = await readFile(fileURLToPath(new URL("./mcp-core.ts", import.meta.url)), "utf8");
    const mcpEntrySrc = await readFile(fileURLToPath(new URL("./mcp-entry.ts", import.meta.url)), "utf8");
    expect(mcpCoreSrc).not.toMatch(/@pressmake\/playtest|playwright-core/); // zero Playwright imports
    expect(mcpEntrySrc).not.toMatch(/@pressmake\/playtest|playwright-core/);
    expect(parseMcpEntryArgs(["--workspace", "/tmp/demo"])).toEqual({ help: false, workspaceDir: "/tmp/demo" });
    expect(parseMcpEntryArgs(["--workspace=/tmp/demo2"])).toEqual({ help: false, workspaceDir: "/tmp/demo2" });
    expect(parseMcpEntryArgs(["/tmp/positional"])).toEqual({ help: false, workspaceDir: "/tmp/positional" });

    // 2. Bootstrap a verified v1 project via StudioHost (fast deterministic mock playtest)
    const projDir = path.join(tmpDir, "cloud-cove");
    const setupHost = new StudioHost({ playtest: mockPlaytest });
    const created = await setupHost.createProject({
      targetDir: projDir,
      name: "Cloud Dash",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const v1 = await setupHost.ensureV1Bootstrapped({ projectId: created.project.projectId });
    expect(v1?.committed).toBe(true);
    await setupHost.closeProject();

    // 3. Missing credentials MUST fail publish WITHOUT mutating publishedRev
    const missingCf = await runCliCommand(
      ["publish", projDir, "--target", "cloudflare-pages", "--account-id", "1234567890", "--project-name", "cloud-cove"],
      { env: {} },
    );
    expect(missingCf.exitCode).toBe(1);
    expect(missingCf.stderr).toContain("CLOUDFLARE_API_TOKEN");

    const missingGh = await runCliCommand(
      ["publish", projDir, "--target", "github-pages", "--repo", "octocat/cloud-cove"],
      { env: {} },
    );
    expect(missingGh.exitCode).toBe(1);
    expect(missingGh.stderr).toContain("GITHUB_TOKEN");

    // Failed remote upload MUST redact secrets and MUST NOT mutate publishedRev
    const failingFetch: typeof fetch = async () =>
      new Response("Unauthorized using secret-aws-value-9999", { status: 403 });
    const failedS3 = await runCliCommand(
      [
        "publish",
        projDir,
        "--target",
        "s3-r2",
        "--bucket",
        "my-games",
        "--endpoint",
        "https://acct.r2.cloudflarestorage.com",
        "--custom-domain",
        "https://play.example.com",
      ],
      {
        env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-aws-value-9999" },
        fetchImpl: failingFetch,
      },
    );
    expect(failedS3.exitCode).toBe(1);
    expect(failedS3.stderr).not.toContain("secret-aws-value-9999");
    const ctxUnpublished = await openLocalProject(projDir);
    expect(ctxUnpublished.ledger.getProject(ctxUnpublished.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxUnpublished.ledger.close();

    // 4. Real offline `pressmake publish --target byo-zip --out <zip>` succeeds without creating a live publication
    const outZip = path.join(tmpDir, "release", "cloud-cove-byo.zip");
    const byoRes = await runCliCommand([
      "publish",
      projDir,
      "--target",
      "byo-zip",
      "--out",
      outZip,
      "--include-launchers",
    ]);
    expect(byoRes.exitCode, byoRes.stderr).toBe(0);
    expect(byoRes.stdout).toContain("Exported v1 as an offline deployment ZIP");
    expect(byoRes.stdout).toContain("cloud-cove-byo.zip");

    const zipEntries = extractZipEntries(await readFile(outZip));
    expect(zipEntries.has("index.html")).toBe(true);
    expect(zipEntries.has(PUBLISH_RELEASE_MARKER_PATH)).toBe(true);
    expect(zipEntries.has("Launch-macOS.command")).toBe(true);
    const marker = JSON.parse(zipEntries.get(PUBLISH_RELEASE_MARKER_PATH)!.toString("utf8")) as {
      provider: string;
      artifactDigestHex: string;
    };
    expect(marker.provider).toBe("byo-zip");
    expect(marker.artifactDigestHex).toBe(v1!.revision!.artifactDigestHex);

    const ctxPublished = await openLocalProject(projDir);
    expect(ctxPublished.ledger.getProject(ctxPublished.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxPublished.ledger.close();

    // 5. Mocked S3/R2 deploy with --no-verify-live uploads PUTs without calling live verification URL
    const uploadedUrls: string[] = [];
    const uploaded = new Map<string, string>();
    const liveRequests: string[] = [];
    const okS3Fetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        uploadedUrls.push(url);
        uploaded.set(new URL(url).pathname.replace("/my-games/releases/v1/", "/"), Buffer.from(init?.body as Uint8Array).toString("utf8"));
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected live verify fetch when --no-verify-live is set: ${url}`);
    };
    const s3Res = await runCliCommand(
      [
        "publish",
        projDir,
        "1",
        "--target",
        "s3-r2",
        "--bucket",
        "my-games",
        "--endpoint",
        "https://acct.r2.cloudflarestorage.com",
        "--prefix",
        "releases/v1",
        "--custom-domain",
        "play.example.com",
        "--no-verify-live",
      ],
      {
        env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-s3-key" },
        fetchImpl: okS3Fetch,
      },
    );
    expect(s3Res.exitCode, s3Res.stderr).toBe(0);
    expect(s3Res.stdout).toContain("live verification pending");
    expect(s3Res.stdout).toContain("https://play.example.com/");
    expect(s3Res.stdout).toContain("Verified:     no");
    expect(uploadedUrls.some((u) => u.includes("releases/v1/index.html"))).toBe(true);

    const afterSkip = await openLocalProject(projDir);
    expect(afterSkip.ledger.getProject(afterSkip.project.projectId)?.pointers.publishedRev).toBeNull();
    afterSkip.ledger.close();

    const verified = await runCliCommand([
      "publish", projDir, "1", "--target", "s3-r2", "--bucket", "my-games",
      "--endpoint", "https://acct.r2.cloudflarestorage.com",
      "--prefix", "releases/v1", "--custom-domain", "play.example.com",
    ], {
      env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-s3-key" },
      fetchImpl: async (input, init) => {
        if (init?.method === "PUT") return okS3Fetch(input, init);
        const rel = new URL(String(input)).pathname;
        liveRequests.push(rel);
        return new Response(uploaded.get(rel === "/" ? "/index.html" : rel) ?? "", { status: 200 });
      },
    });
    expect(verified.exitCode, verified.stderr).toBe(0);
    expect(verified.stdout).toContain("Published verified v1 via s3-r2");
    expect(liveRequests).toEqual(expect.arrayContaining(["/", "/assets/main.js", "/assets/style.css", `/${PUBLISH_RELEASE_MARKER_PATH}`]));
    const afterVerification = await openLocalProject(projDir);
    expect(afterVerification.ledger.getProject(afterVerification.project.projectId)?.pointers.publishedRev).toBe(1);
    afterVerification.ledger.close();

    // 6. --local backward-compatibility flag
    const localRes = await runCliCommand(["publish", projDir, "1", "--local"]);
    expect(localRes.exitCode, localRes.stderr).toBe(0);
    expect(localRes.stdout).toContain("Prepared v1 (local). Live verification pending.");

    // 7. Playwright-free MCP session over stdio: offline tools work, playtest/simulate return structured non-crashing errors
    const session = await createPlaywrightFreeMcpSession(projDir);
    const input = new PassThrough();
    const output = new PassThrough();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number;
        const w = waiters.get(id);
        if (w) {
          waiters.delete(id);
          w(msg);
        }
      }
    });
    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });

    const server = servePressMakeMcpStdio({ session, input, output });
    try {
      const info = await rpc(1, "tools/call", { name: "pressmake_project_info", arguments: {} });
      expect((info.result as { isError: boolean }).isError).toBe(false);

      const list = await rpc(2, "tools/call", { name: "pressmake_list_files", arguments: {} });
      expect((list.result as { isError: boolean }).isError).toBe(false);

      const skills = await rpc(3, "tools/call", { name: "pressmake_list_skills", arguments: {} });
      expect((skills.result as { isError: boolean }).isError).toBe(false);

      const exp = await rpc(4, "tools/call", {
        name: "pressmake_export_zip",
        arguments: { outPath: ".pressmake/exports/offline-mcp.zip" },
      });
      expect((exp.result as { isError: boolean }).isError).toBe(false);

      const ptErr = await rpc(5, "tools/call", { name: "pressmake_playtest", arguments: {} });
      expect((ptErr.result as { isError: boolean }).isError).toBe(true);
      const ptPayload = JSON.parse((ptErr.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(ptPayload.errorCode).toBe(PLAYTEST_RUNNER_UNAVAILABLE_CODE);

      const simErr = await rpc(6, "tools/call", {
        name: "pressmake_simulate_game",
        arguments: { seeds: [1] },
      });
      expect((simErr.result as { isError: boolean }).isError).toBe(true);
      const simPayload = JSON.parse((simErr.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(simPayload.errorCode).toBe(SIMULATE_RUNNER_UNAVAILABLE_CODE);
    } finally {
      await server.close();
      await server.done;
    }

    // 8. Injecting playtestRunner + simulateRunner on mcp-core enables playtest & simulate cleanly
    const simulateRunner = vi.fn(async () => ({
      ok: true,
      seedsRun: 1,
      bootPassRate: 1,
      startPassRate: 1,
      inputDivergenceRate: 1,
      meanScore: 10,
      minScore: 10,
      maxScore: 10,
      meanTicks: 20,
      perSeed: [],
      summary: "injected-sim-ok",
      durationMs: 12,
    }));
    const injectedSession = await createPlaywrightFreeMcpSession(projDir, {
      playtestRunner: mockPlaytest,
      simulateRunner,
    });
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    const waiters2 = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf2 = "";
    out2.on("data", (chunk: Buffer) => {
      buf2 += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf2.indexOf("\n")) >= 0) {
        const line = buf2.slice(0, nl).trim();
        buf2 = buf2.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const w = waiters2.get(msg.id as number);
        if (w) {
          waiters2.delete(msg.id as number);
          w(msg);
        }
      }
    });
    const rpc2 = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters2.set(id, resolve);
        in2.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });
    const server2 = servePressMakeMcpStdio({ session: injectedSession, input: in2, output: out2 });
    try {
      const ptOk = await rpc2(1, "tools/call", { name: "pressmake_playtest", arguments: { seed: 7 } });
      expect((ptOk.result as { isError: boolean }).isError).toBe(false);
      const simOk = await rpc2(2, "tools/call", {
        name: "pressmake_simulate_game",
        arguments: { seeds: [7], strategies: ["weak", "idle"] },
      });
      expect((simOk.result as { isError: boolean }).isError).toBe(false);
      expect(simulateRunner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ strategies: ["weak", "idle"] }));
    } finally {
      await server2.close();
      await server2.done;
    }

    // 3. Verify --prompt prompt routing and --json / --require-quality CLI help flags
    const helpRes = await runCliCommand(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("--prompt");
    expect(helpRes.stdout).toContain("--require-quality");

    const promptProjDir = path.join(tmpDir, "prompt-nfs");
    const promptInit = await runCliCommand([
      "init",
      promptProjDir,
      "--name",
      "Midnight Drift",
      "--prompt",
      "做一个极品飞车风格的午夜雨夜霓虹漂移赛车 3D 游戏",
    ]);
    expect(promptInit.exitCode, promptInit.stderr).toBe(0);
    const promptProjJson = await readFile(path.join(promptProjDir, ".pressmake/project.json"), "utf8");
    expect(promptProjJson).toContain('"engineId": "three-3d"');
  }, 120_000);

  it("Round 3 Lane C: pressmake bind-fighting-ui binds trusted fighting-ui-v1 under maintenance lease/CAS, stays idempotent, rejects conflicts & active writes, and keeps normal init unbound", async () => {
    const projectDir = path.join(tmpDir, "fighting-cli-proj");

    // Normal init stays 2-viewport and does NOT opt into fighting-ui-v1
    const initRes = await runCliCommand([
      "init",
      projectDir,
      "--name",
      "Arena Duel",
      "--prompt",
      "做一个 3D 格斗对战游戏",
    ]);
    expect(initRes.exitCode, initRes.stderr).toBe(0);

    const ctxBefore = await openLocalProject(projectDir, { recoverOnOpen: false });
    try {
      const policyBefore = ctxBefore.ledger.getProjectPolicy(ctxBefore.project.projectId);
      expect(policyBefore?.profile.uiCraftProfile).toBeUndefined();
      expect(policyBefore?.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile"]);
    } finally {
      ctxBefore.ledger.close();
    }

    // Missing required flags -> fails cleanly
    const missingFlags = await runCliCommand(["bind-fighting-ui", projectDir, "--fighters", "p1,p2"]);
    expect(missingFlags.exitCode).toBe(1);
    expect(missingFlags.stderr).toContain("Usage: pressmake bind-fighting-ui");

    // Wrong expected-revision -> CAS conflict rejection
    const staleRev = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "5",
    ]);
    expect(staleRev.exitCode).toBe(1);
    expect(staleRev.stderr).toMatch(/CAS conflict/i);

    // Valid bind succeeds and adds fighting-ui-v1 + mobile-landscape
    const bindRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(bindRes.exitCode, bindRes.stderr).toBe(0);
    expect(bindRes.stdout).toContain("fighting-ui-v1");
    expect(bindRes.stdout).toContain("desktop, mobile, mobile-landscape");

    // Idempotent repeat with identical binding succeeds
    const repeatRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(repeatRes.exitCode, repeatRes.stderr).toBe(0);

    // Conflicting binding is rejected
    const conflictRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,other",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(conflictRes.exitCode).toBe(1);
    expect(conflictRes.stderr).toMatch(/Conflicting fighting-ui-v1 binding/i);

    // Active write lease blocks bind-fighting-ui
    const ctxBusy = await openLocalProject(projectDir, { recoverOnOpen: false });
    let leaseId: string | undefined;
    try {
      const policyAfter = ctxBusy.ledger.getProjectPolicy(ctxBusy.project.projectId)!;
      expect(policyAfter.profile.uiCraftProfile).toBe("fighting-ui-v1");
      expect(policyAfter.profile.fighterUiEvidence).toEqual({
        fighterIds: ["hero", "rival"],
        defenderHudId: "p2",
        defenderHpMetric: "defenderHp",
      });
      expect(policyAfter.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile", "mobile-landscape"]);

      // Hold active lease while invoking bind-fighting-ui
      const lease = ctxBusy.ledger.acquireMaintenanceLease(ctxBusy.project.projectId);
      leaseId = lease.leaseId;
      const busyRes = await runCliCommand([
        "bind-fighting-ui",
        projectDir,
        "--fighters",
        "hero,rival",
        "--defender-hud",
        "p2",
        "--defender-hp",
        "defenderHp",
        "--expected-revision",
        "0",
      ]);
      expect(busyRes.exitCode).toBe(1);
      expect(busyRes.stderr).toMatch(/busy|active/i);
    } finally {
      if (leaseId) ctxBusy.ledger.releaseMaintenanceLease(ctxBusy.project.projectId, leaseId);
      ctxBusy.ledger.close();
    }
  });
});
