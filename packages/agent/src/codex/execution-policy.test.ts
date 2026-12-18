import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { discoverPrivateRuntime } from "./discovery.js";
import {
  buildExecutionPolicy, executionPolicyArgs, matchesExecutionPolicy, resolveCodexDenials, shellProbe,
  type ExecutionPolicyInput,
} from "./execution-policy.js";

const input: ExecutionPolicyInput = {
  mode: "execute", blind: false, refinement: true, networkAllowed: true,
  cwd: "/author/work", temp: "/pool/tmp", denies: ["/author/work/.pressmake"], platform: "darwin",
};
const roots: string[] = [];
const fixture = async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "policy-")));
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it.each([
  ["darwin", "/bin/zsh", "-fc"],
  ["linux", "/bin/sh", "-fc"],
  ["win32", "D:\\Windows\\System32\\cmd.exe", "/d"],
] as const)("builds a bounded private policy with a fixed %s probe", (platform, shell, flag) => {
  const p = (suffix: string) => platform === "win32" ? "D:" + suffix.replaceAll("/", "\\") : suffix;
  const cwd = p('/stage/my project/work');
  const temp = p('/pool/tmp');
  const node = p('/runtime/node');
  const skillsRoot = p('/skills');
  const deny = p('/stage/my project/work/.pressmake');
  const policy = buildExecutionPolicy({
    ...input, platform, cwd, temp, skillsRoot, denies: [deny],
    runtime: { tools: { node }, reads: [node] },
  });
  expect(policy.grants).toEqual({
    filesystem: { ":root": "none", ":minimal": "read", [cwd]: "write", [temp]: "write",
      [node]: "read", [skillsRoot]: "read", [deny]: "none" },
    network: { enabled: false },
  });
  expect(Object.isFrozen(policy.grants.filesystem)).toBe(true);
  const probe = shellProbe(policy, p("/outside"), { SystemRoot: "D:\\Windows" }, platform);
  expect(probe.command.slice(0, 2)).toEqual([shell, flag]);
  expect(probe).toMatchObject({ cwd, permissionProfile: "pressmake-workspace",
    env: { TMPDIR: temp, PM_PROBE_CWD: cwd, PM_NODE: node, PM_CANARY: p("/outside") } });
  expect(probe).not.toHaveProperty("sandboxPolicy");
  expect(probe.command.join(" ")).not.toContain(cwd);
  expect(executionPolicyArgs(policy).filter(arg => arg.includes(".filesystem="))).toHaveLength(1);
  expect(executionPolicyArgs(policy).join(" ")).toContain(JSON.stringify(cwd) + '="write"');
});

it("preserves ordinary execution, plan, text and blind ceilings", () => {
  const policy = (mode: ExecutionPolicyInput["mode"], blind = false) =>
    buildExecutionPolicy({ ...input, refinement: false, mode, blind });
  expect(policy("execute").grants).toMatchObject({ filesystem: { ":root": "read", [input.cwd]: "write" },
    network: { enabled: true } });
  for (const spec of [policy("plan"), policy("text"), policy("text", true)]) {
    expect(spec.profile).toBe("pressmake-plan-read-only");
    expect(spec.grants.network.enabled).toBe(false);
    expect(Object.values(spec.grants.filesystem)).not.toContain("write");
    expect(spec.grants.filesystem).not.toHaveProperty(":minimal");
  }
  expect(policy("text", true).grants.filesystem[":root"]).toBe("none");
  expect(policy("plan").grants.filesystem[":root"]).toBe("read");
});

it("rejects invalid modes, nested temp, glob keys and grants conflicting with a denial", () => {
  for (const changes of [
    { blind: true }, { mode: "text" }, { mode: "plan" }, { temp: input.cwd + "/tmp" },
    { cwd: "relative" }, { skillsRoot: "/author" }, { skillsRoot: "/skills/*" },
    { denies: ["/author"] }, { denies: ["/skills"], skillsRoot: "/skills/subdir" },
    { runtime: { reads: ["/"], tools: {} } },
  ] satisfies Partial<ExecutionPolicyInput>[]) {
    expect(() => buildExecutionPolicy({ ...input, ...changes })).toThrow();
  }
});

it("quotes TOML keys literally, normalizes CLI deny and rejects added, missing or inherited rights", () => {
  const policy = buildExecutionPolicy({ ...input, cwd: '/a/b"=c.d' });
  expect(executionPolicyArgs(policy).join(" ")).toContain('"/a/b\\"=c.d"="write"');
  const filesystem = { ...policy.grants.filesystem, ":root": "deny", glob_scan_max_depth: null };
  const config = (change: Record<string, unknown>) => ({
    default_permissions: policy.profile, project_doc_max_bytes: 0, permissions: {
      [policy.profile]: { filesystem, network: { enabled: false }, ...change },
    },
  });
  expect(matchesExecutionPolicy(config({}), policy)).toBe(true);
  for (const change of [
    { extends: "other" }, { filesystem: {} }, { filesystem: { ...filesystem, ":root": "read" } },
    { filesystem: { ...filesystem, "/home": "read" } }, { network: { enabled: true } },
    { network: { enabled: false, allow_local_binding: true } },
  ]) expect(matchesExecutionPolicy(config(change), policy)).toBe(false);
  expect(matchesExecutionPolicy({ ...config({}), default_permissions: ":workspace" }, policy)).toBe(false);
  expect(matchesExecutionPolicy({ ...config({}), project_doc_max_bytes: 123 }, policy)).toBe(false);
  expect(buildExecutionPolicy({ ...input, temp: "/replacement/tmp" }).fingerprint).not.toBe(policy.fingerprint);
});

it("denies both homes, metadata and DB companions through symlinked parents", async () => {
  const root = await fixture();
  const actual = path.join(root, "actual");
  const alias = path.join(root, "alias");
  await mkdir(actual);
  await symlink(actual, alias, "junction");
  const meta = path.join(alias, ".pressmake");
  const denies = await resolveCodexDenials({ HOME: root, CODEX_HOME: alias }, [meta], true);
  expect(denies).toContain(meta);
  expect(denies).toContain(path.join(actual, ".pressmake"));
  for (const dir of [alias, actual, path.join(root, ".codex")]) {
    expect(denies).toContain(dir);
    for (const suffix of ["", "-shm", "-wal", "-journal"]) {
      expect(denies).toContain(path.join(dir, "memories_1.sqlite" + suffix));
    }
  }
});

it.skipIf(process.platform === "win32")("ignores project shims and symlinks to private files while allowing a versioned toolchain", async () => {
  const home = await fixture();
  const work = path.join(home, "run", "work");
  const prefix = path.join(home, ".nvm/versions/node/v22.0.0");
  const bin = path.join(prefix, "bin");
  const typescript = path.join(prefix, "lib/node_modules/typescript");
  const secret = path.join(home, "private");
  for (const dir of [work, bin, path.join(typescript, "bin")]) await mkdir(dir, { recursive: true });
  for (const file of [secret, path.join(work, "node"), path.join(bin, "node"), path.join(typescript, "bin/tsc")]) {
    await writeFile(file, "", { mode: 0o700 });
  }
  await symlink(secret, path.join(bin, "rg"));
  await symlink(path.join(typescript, "bin/tsc"), path.join(bin, "tsc"));
  const result = await discoverPrivateRuntime({ HOME: home, PATH: [".", work, bin].join(path.delimiter) }, work);
  expect(result.tools).toEqual({ node: path.join(bin, "node"), tsc: path.join(typescript, "bin/tsc") });
  expect(result.reads).toContain(typescript);
  for (const denied of [bin, work, home, secret, path.join(bin, "rg")]) expect(result.reads).not.toContain(denied);
});
