import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest } from "./author/index.js";
import { launchPlan } from "./launcher.js";
import { rendererIsSandboxed } from "./check/isolated.js";
import { attestationBytes, runCheck, type AttestedOutput } from "./check/index.js";
import type { Runtime } from "./daemon.js";

const exec = promisify(execFile);
const podman = "/usr/bin/podman";
const checkSeccomp = fileURLToPath(new URL("../deploy/check-seccomp.json", import.meta.url));
function managerEnv() {
  // Never pass process.env to the image manager or its children.
  const { HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  return { PATH: "/usr/bin:/bin", HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS };
}

async function result(path: string, limit: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error("INVALID_OUTPUT");
  return readFile(path);
}

// Observe the renderer from outside the container. The report inside the
// checker independently verifies Chromium flags and seccomp state.
async function observe(name: string, stop: AbortSignal) {
  let observed = false;
  while (!stop.aborted) {
    try {
      const { stdout } = await exec(podman, ["top", name, "hpid", "args"], { env: managerEnv(), timeout: 1500 });
      const entries = [...stdout.matchAll(/^\s*(\d+)\s+(.+)$/gm)];
      const main = entries.find(([, , cmd]) => cmd?.includes("--enable-automation") && !cmd.includes("--type="));
      if (main) {
        const status = (pid: string) => readFile("/proc/" + pid + "/status", "utf8");
        const parent = await status(main[1]!);
        for (const [, pid, cmd] of entries) {
          if (!cmd?.includes("--type=renderer")) continue;
          if (cmd.includes("--no-sandbox") || !rendererIsSandboxed(await status(pid!), parent)) return false;
          observed = true;
        }
      }
    } catch {
      /* No observation during launch, exit or process turnover. */
    }
    await delay(125, undefined, { signal: stop }).catch(() => {});
  }
  return observed;
}

export function containerArgs(
  task: "check" | "build",
  name: string,
  uid: number,
  image: string,
  input: string,
  out: string,
  command: string,
  artifact?: string,
) {
  return [
    "run",
    "--pull=never",
    "--name",
    name,
    "--network=none",
    "--read-only",
    "--read-only-tmpfs=false",
    "--userns=keep-id",
    "--user",
    String(uid),
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    ...(task === "check" ? ["--security-opt=seccomp=" + checkSeccomp] : []),
    "--http-proxy=false",
    "--pids-limit=160",
    "--memory=600m",
    "--memory-swap=600m",
    "--cpus=1",
    "--cgroup-parent=voxa-build.slice",
    "--tmpfs=/tmp:rw,nosuid,nodev,size=256m",
    "--shm-size=96m",
    "--volume",
    input + ":/input:ro",
    "--volume",
    out + ":/out:rw",
    ...(artifact ? ["--volume", artifact + ":/input/artifact:ro"] : []),
    "--entrypoint=/usr/bin/env",
    image,
    "-i",
    "HOME=/tmp",
    "PATH=/usr/bin:/bin",
    "TMPDIR=/tmp",
    "GOMAXPROCS=1",
    "GOMEMLIMIT=192MiB",
    "PLAYWRIGHT_BROWSERS_PATH=/toolchain/browsers",
    "/usr/bin/node",
    command,
  ];
}

async function container(
  task: "check" | "build",
  image: string,
  input: string,
  out: string,
  command: string,
  signal: AbortSignal,
  artifact?: string,
) {
  const uid = process.getuid?.();
  if (
    process.platform !== "linux" ||
    !uid ||
    !/^[-a-z0-9./:]+@sha256:[a-f0-9]{64}$/.test(image) ||
    !(await readFile("/sys/fs/cgroup/cgroup.controllers", "utf8")).includes("memory")
  )
    throw Error("ISOLATION_UNAVAILABLE");
  const name = "voxa-" + randomUUID();
  const env = managerEnv();
  const args = containerArgs(task, name, uid, image, input, out, command, artifact);
  const stopped = new AbortController();
  const observation = task === "check" ? observe(name, stopped.signal) : Promise.resolve(false);
  try {
    // Podman proxies SIGTERM into the container, where PID 1 may ignore it.
    // Always regain control on timeout or cancellation for the forced removal below.
    await exec(podman, args, { env, signal, timeout: 180000, killSignal: "SIGKILL", maxBuffer: 65536 });
  } catch {
    signal.throwIfAborted();
    throw Error("ISOLATION_UNAVAILABLE");
  } finally {
    stopped.abort();
    await exec(podman, ["rm", "--force", "--ignore", name], { env, timeout: 15000 });
  }
  return observation;
}

export function linuxWorkers(
  buildImage: string,
  checkerImage: string,
  checkerIdentity: string,
  supervisorKey: string,
  receiptKey: string,
): Pick<Runtime, "build" | "check"> {
  const supervisor = createPrivateKey(supervisorKey);
  const receiptPrivateKey = createPrivateKey(receiptKey);
  const supervisorPublicKey = createPublicKey(supervisor);
  if (createPublicKey(receiptPrivateKey).equals(supervisorPublicKey)) throw Error("SEPARATE_KEYS_REQUIRED");
  const toolchainDigest = checkerImage.split("@sha256:")[1]!;
  return {
    async build(input, dir, signal) {
      const plan = launchPlan("build", input.request);
      if (!buildImage.endsWith("@sha256:" + plan.request.toolchainDigest)) throw Error("LOCK_MISMATCH");
      await writeFile(join(dir, "input/build.json"), JSON.stringify(input), { flag: "wx" });
      await container("build", buildImage, join(dir, "input"), join(dir, "out"), plan.command, signal);
      return JSON.parse((await result(join(dir, "out/build.json"), 1024 * 1024)).toString());
    },
    async check({ jobId, dir, play, build, purpose, challenge }, signal) {
      const input = join(dir, "check-" + purpose);
      const output = join(dir, "result-" + purpose);
      await mkdir(join(input, "artifact"), { recursive: true });
      await mkdir(output);
      let proof: AttestedOutput;
      const policy = purpose === "boot" ? "publish_boot" : "feed_portrait";
      const drag = play.inputCapabilities.some(
        (group) => group.devices.includes("touch") && group.gestures.includes("drag"),
      );
      const checked = await runCheck(
        { jobId, toolchainDigest, manifestDigest: digest(play) },
        {
          challenge,
          trust: {
            supervisorPublicKey,
            receiptPrivateKey,
            toolchainDigest,
            checkerIdentity,
            validityMs: 86400000,
          },
          input: {
            build,
            manifest: play,
            policy,
            policyVersion: build.policyVersion,
            ...(drag ? { action: { x: 0.4, y: 0.55, dragTo: { x: 0.7, y: 0.55 } } } : {}),
          },
          supervisor: {
            async stageCheck(plan, bytes) {
              await writeFile(join(input, "request.json"), JSON.stringify(plan.request), { flag: "wx" });
              await writeFile(join(input, "check.json"), bytes, { flag: "wx" });
            },
            async launch(task, request) {
              if (task !== "check") throw Error("INVALID_REQUEST");
              const browserSandboxActive = await container(
                task,
                checkerImage,
                input,
                output,
                launchPlan(task, request).command,
                signal,
                join(dir, "out/artifact"),
              );
              const bytes = await result(join(output, "check.json"), 65536);
              const attestation = {
                task,
                request,
                outputDigest: sha256Hex(bytes),
                checkerIdentity,
                browserSandboxActive,
              } as const;
              proof = {
                bytes,
                attestation,
                signature: sign(null, attestationBytes(attestation), supervisor).toString("base64url"),
              };
              return { outputDigest: attestation.outputDigest };
            },
            async readAttestedOutput() {
              return proof;
            },
          },
        },
        signal,
      );
      if (checked.result !== "passed") {
        console.warn("Independent verification withheld", policy, checked.result);
        return null;
      }
      return checked.receipt;
    },
  };
}
