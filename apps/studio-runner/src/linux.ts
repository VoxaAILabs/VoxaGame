import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { mkdir, open, readFile, readdir, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest } from "./author/index.js";
import { launchPlan } from "./launcher.js";
import { verifyBundle, type Compilation } from "./build/isolated.js";
import { RejectionSchema, verifyDiagnostics } from "./build/diagnostics.js";
import { confirmRenderer, unsafeFlags } from "./check/sandbox.js";
import { checkFailure, type CheckProfile } from "./check/contract.js";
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
  let file: FileHandle | undefined;
  try {
    // Windows may lack O_NOFOLLOW. Inspect the entry before opening it on every platform.
    const entry = lstatSync(path, { bigint: true });
    if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink !== 1n) throw Error("INVALID_OUTPUT");
    // Keep the POSIX flags in case a symlink or FIFO replaces the entry during open.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > limit ||
        (entry.dev !== 0n && stat.dev !== 0n && entry.dev !== stat.dev) ||
        (entry.ino !== 0n && stat.ino !== 0n && entry.ino !== stat.ino)) throw Error("INVALID_OUTPUT");
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw Error("INVALID_OUTPUT");
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    return bytes.subarray(0, offset);
  } catch {
    throw Error("INVALID_OUTPUT");
  } finally {
    await file?.close();
  }
}

export async function readBuildResult(out: string, input: Compilation) {
  if (digest(input.source) !== input.request.manifestDigest) throw Error("INVALID_SOURCE");
  const names = await readdir(out);
  const success = names.includes("build.json");
  if (success === names.includes("diagnostics.json")) throw Error("INVALID_OUTPUT");
  const path = join(out, success ? "build.json" : "diagnostics.json");
  let raw: unknown;
  try {
    raw = JSON.parse((await result(path, success ? 1024 * 1024 : 4096)).toString("utf8"));
    if (success) return verifyBundle(input, raw);
  } catch {
    throw Error("INVALID_OUTPUT");
  }
  const rejection = RejectionSchema.safeParse(raw);
  if (rejection.success) throw Error(rejection.data.code);
  throw verifyDiagnostics(raw, input);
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
        if (unsafeFlags(main[2]!.split(/\s+/))) return false;
        const parent = await readFile("/proc/" + main[1]! + "/status", "utf8");
        for (const [, pid, cmd] of entries) {
          const flags = cmd?.split(/\s+/);
          if (!flags?.includes("--type=renderer")) continue;
          if (unsafeFlags(flags) || !await confirmRenderer(pid!, parent)) return false;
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

export function checkLimits(env: NodeJS.ProcessEnv) {
  function setting(name: string, fallback: number, min: number, max: number) {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || value < min || value > max) throw Error("Invalid " + name);
    return value;
  }
  return {
    memoryMB: setting("STUDIO_CHECK_MEMORY_MB", 960, 600, 1536),
    timeoutMs: setting("STUDIO_CHECK_TIMEOUT_MS", 1_500_000, 180_000, 1_800_000),
  };
}

// Quota alone leaves Chromium sizing its pools for every host CPU. Restrict
// affinity too, choosing a CPU actually delegated to the unprivileged runner.
export function checkCpu(status: string) {
  const first = /^Cpus_allowed_list:[ \t]*(\d+)(?:[-,]|$)/m.exec(status)?.[1];
  if (!first) throw Error("ISOLATION_UNAVAILABLE");
  return first;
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
  limits = checkLimits({}),
  cpu = "0",
) {
  const memory = (task === "check" ? limits.memoryMB : 600) + "m";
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
    "--memory=" + memory,
    "--memory-swap=" + memory,
    ...(task === "check" ? ["--cpuset-cpus=" + cpu] : []),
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

// Some rootless Podman versions report OOMKilled=false even when the kernel
// killed the process. The service keeps this dedicated single-slot slice alive
// across container removal. Never compare counters from different slice instances.
type MemoryEvents = { inode: bigint; kills: bigint };
async function memoryEvents(uid: number): Promise<MemoryEvents | undefined> {
  const path = "/sys/fs/cgroup/user.slice/user-" + uid + ".slice/user@" + uid +
    ".service/voxa.slice/voxa-build.slice/memory.events";
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const inode = (await file.stat({ bigint: true })).ino;
      const count = /^oom_kill\s+(\d+)$/m.exec(await file.readFile("utf8"))?.[1];
      if (count) return { inode, kills: BigInt(count) };
    } finally {
      await file.close();
    }
  } catch {
    // A missing or inaccessible counter provides no evidence.
  }
  return undefined;
}

export function observedKill(before?: MemoryEvents, after?: MemoryEvents) {
  return !!before && !!after && before.inode === after.inode && after.kills > before.kills;
}

export function containerFailure(code: unknown, timedOut: boolean, oomKilled: boolean) {
  if (timedOut) return "TIMEOUT";
  if (oomKilled) return "OOM";
  if (code === 125 || code === 126 || code === 127 ||
      (typeof code === "string" && ["ENOENT", "EACCES", "EPERM", "EAGAIN"].includes(code)))
    return "ISOLATION_UNAVAILABLE";
  return "CRASH";
}

// The build and checker share one slice and its OOM counters. Do not allow
// an overlapping launch, including during cancellation and forced removal.
export function singleSlot() {
  let occupied = false;
  return async function run<T>(launch: () => Promise<T>) {
    if (occupied) throw Error("ISOLATION_UNAVAILABLE");
    occupied = true;
    try {
      return await launch();
    } finally {
      occupied = false;
    }
  };
}

const slot = singleSlot();

async function container(
  limits: ReturnType<typeof checkLimits>,
  task: "check" | "build",
  image: string,
  input: string,
  out: string,
  command: string,
  signal: AbortSignal,
  artifact?: string,
) {
  signal.throwIfAborted();
  const uid = process.getuid?.();
  if (
    process.platform !== "linux" ||
    !uid ||
    !/^[-a-z0-9./:]+@sha256:[a-f0-9]{64}$/.test(image) ||
    !(await readFile("/sys/fs/cgroup/cgroup.controllers", "utf8").catch(() => "")).includes("memory")
  )
    throw Error("ISOLATION_UNAVAILABLE");
  const name = "voxa-" + randomUUID();
  const env = managerEnv();
  const cpu = task === "check" ? checkCpu(await readFile("/proc/self/status", "utf8")) : undefined;
  const args = containerArgs(task, name, uid, image, input, out, command, artifact, limits, cpu);
  const before = await memoryEvents(uid);
  signal.throwIfAborted();
  const stopped = new AbortController();
  const observation = task === "check" ? observe(name, stopped.signal) : Promise.resolve(false);
  const deadline = AbortSignal.timeout(task === "check" ? limits.timeoutMs : 180_000);
  let failure: ReturnType<typeof containerFailure> | undefined;
  try {
    // Podman proxies SIGTERM into the container, where PID 1 may ignore it.
    // Always regain control on timeout or cancellation for the forced removal below.
    await exec(podman, args, { env, signal: AbortSignal.any([signal, deadline]), killSignal: "SIGKILL", maxBuffer: 65536 });
    if (before && observedKill(before, await memoryEvents(uid))) failure = "OOM";
  } catch (error) {
    const timedOut = deadline.aborted;
    const code = (error as { code?: unknown }).code;
    // SIGKILL / 137 alone cannot distinguish OOM from an external kill.
    const killed = !signal.aborted && !timedOut && (observedKill(before, await memoryEvents(uid)) || await exec(podman,
      ["inspect", "--type", "container", "--format", "{{.State.OOMKilled}}", name],
      { env, timeout: 1500, maxBuffer: 1024 }).then(({ stdout }) => stdout.trim() === "true", () => false));
    failure = containerFailure(code, timedOut, killed);
  } finally {
    stopped.abort();
    await exec(podman, ["rm", "--force", "--ignore", name], { env, timeout: 15000 })
      .catch(() => { failure ??= "ISOLATION_UNAVAILABLE"; });
  }
  signal.throwIfAborted();
  if (failure) throw Error(task === "check" && failure === "TIMEOUT" ? "TIMEOUT_CONTAINER" : failure);
  return observation;
}

type CheckRequest = Parameters<NonNullable<Runtime["check"]>>[0];

export function checkRoute(purpose: CheckRequest["purpose"], profile: CheckProfile =
  purpose === "boot" ? "desktop_pointer" : "touch_portrait") {
  if (profile !== "desktop_pointer" && profile !== "touch_portrait" ||
      purpose === "boot" && profile !== "desktop_pointer") throw Error("PROFILE_MISMATCH");
  const policy = purpose === "boot" ? "publish_boot" :
    profile === "desktop_pointer" ? "feed_desktop" : "feed_portrait";
  const scope = purpose + "-" + profile;
  return { profile, policy, input: "check-" + scope, output: "result-" + scope } as const;
}

export function linuxWorkers(
  buildImage: string,
  checkerImage: string,
  checkerIdentity: string,
  supervisorKey: string,
  receiptKey: string,
  staticKey?: {pem: string; issuer: string},
): Pick<Runtime, "build" | "checker" | "staticSigner"> & {
  check(request: CheckRequest, signal: AbortSignal): ReturnType<NonNullable<Runtime["check"]>>;
} {
  const limits = checkLimits(process.env);
  const supervisor = createPrivateKey(supervisorKey);
  const receiptPrivateKey = createPrivateKey(receiptKey);
  const supervisorPublicKey = createPublicKey(supervisor);
  if (createPublicKey(receiptPrivateKey).equals(supervisorPublicKey)) throw Error("SEPARATE_KEYS_REQUIRED");
  const key = staticKey && createPrivateKey(staticKey.pem);
  if (key && (key.asymmetricKeyType !== "ed25519" || createPublicKey(key).equals(supervisorPublicKey)
    || createPublicKey(key).equals(createPublicKey(receiptPrivateKey)))) throw Error("SEPARATE_KEYS_REQUIRED");
  const toolchainDigest = checkerImage.split("@sha256:")[1]!;
  return {
    ...(key && staticKey ? {staticSigner: {issuer: staticKey.issuer,
      sign: (bytes: Uint8Array) => sign(null, bytes, key).toString("base64url")}} : {}),
    checker: { id: checkerIdentity, toolchain: toolchainDigest },
    async build(input, dir, signal) {
      signal.throwIfAborted();
      const plan = launchPlan("build", input.request);
      if (!buildImage.endsWith("@sha256:" + plan.request.toolchainDigest)) throw Error("LOCK_MISMATCH");
      await writeFile(join(dir, "input/build.json"), JSON.stringify(input), { flag: "wx" });
      await slot(() => container(limits, "build", buildImage, join(dir, "input"), join(dir, "out"), plan.command, signal));
      signal.throwIfAborted();
      try {
        return await readBuildResult(join(dir, "out"), input);
      } finally {
        signal.throwIfAborted();
      }
    },
    async check({ jobId, dir, play, build, purpose, challenge, profile, rule }, signal) {
      const route = checkRoute(purpose, profile);
      const input = join(dir, route.input);
      const output = join(dir, route.output);
      await mkdir(join(input, "artifact"), { recursive: true });
      await mkdir(output);
      let proof: AttestedOutput;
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
            policy: route.policy,
            policyVersion: build.policyVersion,
            ...(rule ? {rule} : {}),
          },
          supervisor: {
            async stageCheck(plan, bytes) {
              await writeFile(join(input, "request.json"), JSON.stringify(plan.request), { flag: "wx" });
              await writeFile(join(input, "check.json"), bytes, { flag: "wx" });
            },
            async launch(task, request) {
              if (task !== "check") throw Error("INVALID_REQUEST");
              const browserSandboxActive = await slot(() => container(
                limits,
                task,
                checkerImage,
                input,
                output,
                launchPlan(task, request).command,
                signal,
                join(dir, "out/artifact"),
              ));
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
      if (checked.result !== "passed" && !checked.receipt) return checkFailure(purpose, checked, route.profile);
      return checked.receipt ?? null;
    },
  };
}
