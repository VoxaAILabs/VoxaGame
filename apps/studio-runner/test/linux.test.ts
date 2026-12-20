import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { containerArgs } from "../src/linux.js";

const profile = fileURLToPath(new URL("../deploy/check-seccomp.json", import.meta.url));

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
    expect(args).toEqual(expect.arrayContaining([
      "--pull=never", "--network=none", "--read-only", "--read-only-tmpfs=false", "--userns=keep-id",
      "--cap-drop=all", "--http-proxy=false", "--pids-limit=160", "--cpus=1", "--memory=600m",
      "--memory-swap=600m", "--cgroup-parent=voxa-build.slice", "/src:/input:ro", "/dest:/out:rw",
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
