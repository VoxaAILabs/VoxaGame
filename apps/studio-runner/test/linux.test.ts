import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCpu, checkLimits, checkRoute, containerArgs, containerFailure, observedKill, readBuildResult, singleSlot } from "../src/linux.js";
import { scaffold } from "./author/support.js";
import { digest } from "../src/author/index.js";
import { checkFailure, CheckFailureSchema, checkRejection } from "../src/check/contract.js";

const profile = fileURLToPath(new URL("../deploy/check-seccomp.json", import.meta.url));

it("requires positive evidence for OOM and separates timeouts and launch failures from crashes", () => {
  const before = { inode: 42n, kills: 1n };
  expect(observedKill(before, before)).toBe(false);
  expect(observedKill(undefined, before)).toBe(false);
  expect(observedKill(before, { inode: 50n, kills: 2n })).toBe(false);
  expect(observedKill(before, { inode: 42n, kills: 2n })).toBe(true);
  expect(containerFailure(137, false, false)).toBe("CRASH");
  expect(containerFailure(137, true, true)).toBe("TIMEOUT");
  expect(containerFailure(137, false, true)).toBe("OOM");
  for (const code of ["ENOENT", 125, 126, 127]) expect(containerFailure(code, false, false)).toBe("ISOLATION_UNAVAILABLE");
});

it("accepts only mutually exclusive, bounded, regular and request-bound build outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "protocol-"));
  const source = scaffold().manifest;
  const request = { jobId: "job1", toolchainDigest: digest("tool"), manifestDigest: digest(source) };
  const input = { source, request, projectId: "project", revision: 1, policyVersion: "v1" };
  const diagnostic = { file: "src/main.ts", line: 2, col: 4, code: "TS2339", message: "Property 'speed' /private/foo" };
  const detail = { kind: "tsc", diagnostics: [diagnostic] };
  const report = { code: "BUILD_DIAGNOSTICS", ...request, detail };
  const path = join(dir, "diagnostics.json");
  const build = join(dir, "build.json");
  const target = join(dir, "target");
  const read = () => readBuildResult(dir, input);
  try {
    await expect(read()).rejects.toThrow("INVALID_OUTPUT");
    await writeFile(target, JSON.stringify(report));
    for (const make of [link, symlink]) {
      for (const output of [build, path]) {
        await make(target, output);
        await expect(read()).rejects.toThrow("INVALID_OUTPUT");
        await rm(output);
      }
    }
    await writeFile(path, JSON.stringify(report));
    await expect(read()).rejects.toMatchObject({ message: "BUILD_DIAGNOSTICS",
      detail: { diagnostics: [{ ...diagnostic, message: "Property 'speed' [redacted]" }] } });
    await writeFile(build, "{}");
    await expect(read()).rejects.toThrow("INVALID_OUTPUT");
    await rm(build);
    for (const raw of [
      { ...report, jobId: "other" }, { ...report, manifestDigest: digest(9) }, { ...report, toolchainDigest: digest(8) },
      { ...report, extra: true }, { ...report, detail: { ...detail, text: "untrusted" } },
      { ...report, detail: { ...detail, diagnostics: [{ ...diagnostic, file: "/input/source/src/main.ts" }] } },
      { ...report, detail: { ...detail, diagnostics: [{ ...diagnostic, extra: true }] } },
      { ...report, detail: { ...detail, diagnostics: [{ ...diagnostic, message: "é".repeat(161) }] } },
      { ...report, detail: { ...detail, diagnostics: Array(9).fill(diagnostic) } },
      { code: "LOCK_MISMATCH", stderr: "private" }, { code: "OOM" },
    ]) {
      await writeFile(path, JSON.stringify(raw));
      await expect(read()).rejects.toThrow("INVALID_OUTPUT");
    }
    await writeFile(path, JSON.stringify(report).padEnd(4097));
    await expect(read()).rejects.toThrow("INVALID_OUTPUT");
    const corrupt = Buffer.from(JSON.stringify(report));
    corrupt[corrupt.indexOf("speed")] = 0xff;
    await writeFile(path, corrupt);
    await expect(read()).rejects.toThrow("INVALID_OUTPUT");
    for (const code of ["LOCK_MISMATCH", "OFFICIAL_BUILD_FAILED"]) {
      await writeFile(path, JSON.stringify({ code }));
      await expect(read()).rejects.toThrow(code);
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("never accepts a policy failure as an infrastructure reason or echoes a browser exception", () => {
  const report = { purpose: "play", profile: "touch_portrait", result: "failed", reason: "PAUSE_DRIFT" };
  expect(CheckFailureSchema.parse(report)).toEqual(report);
  for (const invalid of [{ ...report, result: "unverifiable" }, { ...report, reason: "TIMEOUT_HELLO" },
    { ...report, purpose: "boot" }, { ...report, log: "private" }, { ...report, reason: "UNKNOWN" }])
    expect(CheckFailureSchema.safeParse(invalid).success).toBe(false);
  expect(checkRejection("failed", "Private message")).toEqual({ result: "unverifiable", reason: "EXECUTION_UNAVAILABLE" });
});

it("only switches the checker to the packaged profile and retains the common isolation flags", () => {
  for (const task of ["build", "check"] as const) {
    const image = "localhost/" + task + "@sha256:" + "a".repeat(64);
    const command = "/app/dist/" + task + "/index.js";
    const args = containerArgs(task, "test", 1000, image, "/src", "/dest", command,
      task === "check" ? "/artifact" : undefined);
    expect(args.filter(arg => arg.startsWith("--security-opt="))).toEqual([
      "--security-opt=no-new-privileges",
      ...(task === "check" ? ["--security-opt=seccomp=" + profile] : []),
    ]);
    const memory = task === "check" ? "960m" : "600m";
    expect(args.filter(arg => arg.startsWith("--cpuset-cpus="))).toEqual(task === "check" ? ["--cpuset-cpus=0"] : []);
    expect(args).toEqual(expect.arrayContaining([
      "--pull=never", "--network=none", "--read-only", "--read-only-tmpfs=false", "--userns=keep-id",
      "--cap-drop=all", "--http-proxy=false", "--pids-limit=160", "--cpus=1", "--memory=" + memory,
      "--memory-swap=" + memory, "--cgroup-parent=voxa-build.slice", "/src:/input:ro", "/dest:/out:rw",
    ]));
    expect(args[args.indexOf("--user") + 1]).toBe("1000");
    expect(args.filter(arg => arg.includes(":/input/artifact"))).toEqual(task === "check" ? ["/artifact:/input/artifact:ro"] : []);
    expect(args.some(arg => /^--(?:privileged|cap-add|env)/.test(arg))).toBe(false);
    expect(args.slice(args.indexOf(image) + 1)).toEqual([
      "-i", "HOME=/tmp", "PATH=/usr/bin:/bin", "TMPDIR=/tmp", "GOMAXPROCS=1", "GOMEMLIMIT=192MiB",
      "PLAYWRIGHT_BROWSERS_PATH=/toolchain/browsers", "/usr/bin/node", command,
    ]);
  }
});

it("keeps the x86-64 checker default-deny and limits namespace creation to the sandbox", () => {
  const policy = JSON.parse(readFileSync(profile, "utf8"));
  expect(policy).toMatchObject({ defaultAction: "SCMP_ACT_ERRNO", defaultErrnoRet: 38, architectures: ["SCMP_ARCH_X86_64"] });
  const rules = (name: string) => policy.syscalls.filter((rule: { names: string[] }) => rule.names.includes(name));
  expect(rules("chroot")).toEqual([expect.objectContaining({ action: "SCMP_ACT_ALLOW" })]);
  expect(rules("unshare")).toEqual([{
    names: ["unshare"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, op: "SCMP_CMP_EQ", value: 0x10000000 }],
  }]);
  expect(rules("clone")).toEqual([{
    names: ["clone"], action: "SCMP_ACT_ALLOW",
    args: [{ index: 0, op: "SCMP_CMP_MASKED_EQ", value: 0x0e020000, valueTwo: 0 }],
  }]);
  for (const name of ["clone3", "pivot_root", "mount", "setns", "ptrace", "bpf", "keyctl"]) {
    expect(rules(name)).toEqual([]);
  }
});

it("isolates boot, desktop play and portrait play and retains failure reasons", () => {
  const routes = [checkRoute("boot"), checkRoute("play", "desktop_pointer"), checkRoute("play", "touch_portrait")];
  expect(routes.map(route => route.policy)).toEqual(["publish_boot", "feed_desktop", "feed_portrait"]);
  expect(new Set(routes.flatMap(route => [route.input, route.output])).size).toBe(6);
  expect(() => checkRoute("boot", "touch_portrait")).toThrow("PROFILE_MISMATCH");
  for (const profile of ["desktop_pointer", "touch_portrait"] as const) {
    const failure = { result: "failed", reason: "PAUSE_DRIFT" } as const;
    expect(checkFailure("play", failure, profile)).toEqual({ ...failure, purpose: "play", profile });
  }
});

it("bounds check resources at startup without passing environment or changing build limits", () => {
  expect(checkLimits({})).toEqual({ memoryMB: 960, timeoutMs: 1_500_000 });
  for (const value of ["599", "1537", "0", "", "600.5", "900m", " 900", "+960", "1e3"]) {
    expect(() => checkLimits({ STUDIO_CHECK_MEMORY_MB: value })).toThrow("STUDIO_CHECK_MEMORY_MB");
  }
  for (const value of ["179999", "1800001", "0", "", "NaN", "5e5", "240000ms"]) {
    expect(() => checkLimits({ STUDIO_CHECK_TIMEOUT_MS: value })).toThrow("STUDIO_CHECK_TIMEOUT_MS");
  }
  const cpu = checkCpu("Name: runner\nCpus_allowed_list:\t3-5,8\n");
  expect(cpu).toBe("3");
  expect(checkCpu("Cpus_allowed_list: 8\n")).toBe("8");
  expect(() => checkCpu("Cpus_allowed: ff")).toThrow("ISOLATION_UNAVAILABLE");
  for (const [memoryMB, timeoutMs] of [[600, 180_000], [1536, 1_800_000]] as const) {
    const limits = checkLimits({ STUDIO_CHECK_MEMORY_MB: String(memoryMB), STUDIO_CHECK_TIMEOUT_MS: String(timeoutMs) });
    expect(limits).toEqual({ memoryMB, timeoutMs });
    for (const task of ["build", "check"] as const) {
      const args = containerArgs(task, "job", 1000, "image", "/src", "/out", "cmd", undefined, limits, cpu);
      const memory = (task === "build" ? 600 : memoryMB) + "m";
      expect(args).toContain("--memory=" + memory);
      expect(args).toContain("--memory-swap=" + memory);
      expect(args.includes("--cpuset-cpus=3")).toBe(task === "check");
      expect(args.some(arg => arg.includes("STUDIO_CHECK_"))).toBe(false);
    }
  }
});

it("keeps the shared slot occupied until cleanup finishes even on failure", async () => {
  const run = singleSlot();
  let finish!: () => void;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  const active = run(async () => { await cleanup; throw Error("TIMEOUT_CONTAINER"); });
  await expect(run(async () => true)).rejects.toThrow("ISOLATION_UNAVAILABLE");
  finish();
  await expect(active).rejects.toThrow("TIMEOUT_CONTAINER");
  await expect(run(async () => true)).resolves.toBe(true);
});
