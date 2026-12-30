import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detectTools, runTool } from "./tools.js";

let root: string;
let workspace: string;
const tool = { file: process.execPath, version: "test", args: ["-e",
  'console.log(JSON.stringify({args:process.argv.slice(1),key:process.env.MOCK_SECRET})); process.exitCode=13'] };
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "publish test ")));
  workspace = path.join(root, "workspace");
  await mkdir(workspace);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

it("preserves spaces and metacharacters as one argument, strips secrets and returns the exit code", async () => {
  vi.stubEnv("MOCK_SECRET", "sensitive");
  const arg = root + "/folder name $(whoami) & test";
  const result = await runTool(tool, [arg], root, new AbortController().signal);
  expect(result.code).toEqual(13);
  expect(JSON.parse(result.output)).toEqual({ args: [arg] });
});

it("caps and redacts diagnostic data", async () => {
  const result = await runTool({ ...tool, args: ["-e", 'console.log("token=private Authorization: Bearer sensitive "+"x".repeat(30000))'] },
    [], root, new AbortController().signal);
  expect(result.output).not.toMatch(/sensitive|private/);
  expect(result.output.length).toBeLessThanOrEqual(16384);
});

it.each(["bad\npath", "name\rtest", "bad\0argument"])("rejects controls in %j before spawning", async arg => {
  await expect(runTool(tool, [arg], root, new AbortController().signal)).rejects.toMatchObject({ code: "SECURITY_ERROR" });
});

it("ignores PATH and rejects npm identity mismatches, project-owned binaries and escaping links", async () => {
  vi.stubEnv("PATH", workspace);
  const dir = path.join(root, process.platform === "win32" ? "" : "lib", "node_modules/tt-minigame-ide-cli");
  await mkdir(path.join(dir, "bin"), { recursive: true });
  await mkdir(path.join(root, "bin"));
  const script = path.join(dir, "bin/tmg.js");
  const bin = path.join(root, process.platform === "win32" ? "node.exe" : "bin/node");
  await writeFile(bin, "stub");
  await writeFile(script, "stub");
  await writeFile(path.join(workspace, "tmg"), "stub");
  const manifest = (name: string) => writeFile(path.join(dir, "package.json"),
    JSON.stringify({ name, version: "2.1.2", bin: { tmg: "bin/tmg.js" } }));
  const detect = (project = workspace) => detectTools(project, [root], root);
  await manifest("tma");
  expect((await detect()).tmg).toBeUndefined();
  await manifest("tt-minigame-ide-cli");
  expect((await detect()).tmg?.args).toEqual([script]);
  expect((await detect(root)).tmg).toBeUndefined();
  await rm(script);
  await symlink(path.join(workspace, "tmg"), script);
  expect((await detect()).tmg).toBeUndefined();
});

it.each(["TIMEOUT", "CANCELLED"])("terminates a process tree on %s", async code => {
  const controller = new AbortController();
  const file = path.join(root, "child.pid");
  const child = "setInterval(()=>{},500)";
  const script = 'const p=require("node:child_process").spawn(process.execPath,["-e",process.argv[1]],{stdio:"inherit"});' +
    'require("node:fs").writeFileSync(process.argv[2],String(p.pid));setInterval(()=>{},500)';
  const result = runTool({ ...tool, args: ["-e", script] }, [child, file], root, controller.signal,
    code === "TIMEOUT" ? 1200 : 5000);
  const rejection = expect(result).rejects.toMatchObject({ code });
  await vi.waitFor(async () => { expect(Number(await readFile(file, "utf8"))).toBeGreaterThan(1); });
  const pid = Number(await readFile(file, "utf8"));
  if (code === "CANCELLED") controller.abort();
  await rejection;
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
});
