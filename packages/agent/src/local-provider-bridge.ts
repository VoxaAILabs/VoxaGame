import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import type {
  Model3dGenerationRequest, Model3dJobPollResult, MusicGenerationResult, SfxGenerationResult, TtsGenerationResult,
} from "@pressmake/protocol";
import type { MediaImageGenerateResult, ProtocolImageDispatchRequest, ProtocolSpeechDispatchRequest } from "./media-adapters.js";
import type { ProtocolMusicDispatchRequest, ProtocolSfxDispatchRequest } from "./elevenlabs-audio.js";
import type { Model3dSubmitResult } from "./model3d-shared.js";
import type { VoxaMcpToolCapabilities } from "./voxa-mcp.js";

// Adapter projections may include explicit undefined optionals. JSON omits them.
type WireFields<T, K extends keyof T> = {
  [P in keyof Pick<T, K>]: undefined extends T[P] ? T[P] | undefined : T[P];
};

interface Inputs {
  image: WireFields<ProtocolImageDispatchRequest, "prompt" | "model" | "aspectRatio" | "transparentBackground" | "referenceImages">;
  speech: WireFields<ProtocolSpeechDispatchRequest, "text" | "model" | "voice" | "stylePrompt" | "speakers">;
  sfx: WireFields<ProtocolSfxDispatchRequest, "prompt" | "model" | "durationSec" | "promptInfluence" | "loop">;
  music: WireFields<ProtocolMusicDispatchRequest, "prompt" | "model" | "durationSec" | "instrumental" | "loop">;
  "model3d.submit": Omit<Model3dGenerationRequest, "providerId">;
  "model3d.poll": { jobId: string; mode?: "text-to-3d" | "image-to-3d"; model?: string; waitSeconds?: number };
  "model3d.refine": { previewTaskId: string; enablePbr: boolean; model?: string };
  "model3d.betaTask": { taskId: string };
  "mcp.list": Record<string, never>;
  "mcp.call": { name: string; arguments: Record<string, unknown> };
}

interface Outputs {
  image: Omit<MediaImageGenerateResult, "bytes">;
  speech: TtsGenerationResult;
  sfx: SfxGenerationResult;
  music: MusicGenerationResult;
  "model3d.submit": Model3dSubmitResult;
  "model3d.poll": Model3dJobPollResult;
  "model3d.refine": Model3dSubmitResult;
  "model3d.betaTask": Record<string, unknown> | null;
  "mcp.list": VoxaMcpToolCapabilities | null;
  "mcp.call": Record<string, unknown>;
}

export type LocalProviderOperation = keyof Inputs;
interface ReadyProvider { id: string; operations: LocalProviderOperation[] }

export interface LocalProviderBridge {
  readonly providers: readonly ReadyProvider[];
  execute<K extends LocalProviderOperation>(
    providerId: string, operation: K, input: Inputs[K], signal?: AbortSignal,
  ): Promise<Outputs[K]>;
}

function defaultDirectory(): string | undefined {
  if (process.env.PRESSMAKE_USER_DATA_DIR) return path.resolve(process.env.PRESSMAKE_USER_DATA_DIR);
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Application Support", "Press Make");
  if (process.platform === "linux") return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "Press Make");
  return undefined;
}

function live(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return undefined; // An inaccessible process is not evidence of a crash.
  }
}

/** POSIX only. A unique name per launch lets a concurrent reaper unlink a
 * dead launch without ever removing a replacement descriptor. */
export function localProviderBridgeDirectory(userData: string, create = false) {
  if (!process.getuid || !path.isAbsolute(userData)) throw new Error("Private user directory required");
  const root = lstatSync(userData);
  const uid = process.getuid();
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o022)) throw new Error("Unsafe user directory");
  const dir = path.join(userData, "local-provider-bridge");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw new Error("Unsafe bridge directory");
  const launches: { file: string; pid: number }[] = [];
  for (const name of readdirSync(dir)) {
    const match = /^([1-9]\d{0,9})-[a-f0-9]{32}\.(json|tmp)$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const file = path.join(dir, name);
    if (pid > 0x7fffffff) continue;
    const running = live(pid);
    if (running === undefined) continue;
    if (!running) {
      try { unlinkSync(file); } catch { /* Concurrent cleanup. */ }
    } else if (match[2] === "json") {
      launches.push({ file, pid });
    }
  }
  return { dir, launches };
}

function readDescriptor(file: string, pid: number): { token: string; port: number } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600 || stat.size > 1024) throw new Error("Invalid bridge file");
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (data.version !== 1 || data.pid !== pid || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535 ||
        typeof data.token !== "string" || !/^[a-f0-9]{64}$/.test(data.token)) throw new Error("Invalid bridge descriptor");
    return { token: data.token, port: data.port };
  } finally {
    closeSync(fd);
  }
}

// Use a direct socket even when a global fetch dispatcher or HTTP proxy is installed.
// Never follow redirects, expose transport errors, or replay an ambiguous submission.
function exchange(port: number, token: string, signal: AbortSignal, body?: string): Promise<unknown> {
  const limit = body ? 48 * 1024 * 1024 : 64 * 1024;
  const failure = new Error("Local provider request failed");
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port, agent: false, signal,
      method: body ? "POST" : "GET", path: body ? "/execute" : "/health",
      headers: {
        Authorization: "Bearer " + token,
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
      },
    }, async res => {
      try {
        if (res.statusCode !== 200 || Number(res.headers["content-length"]) > limit) throw failure;
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > limit) throw failure;
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        res.destroy();
        reject(failure);
      }
    });
    req.once("error", () => reject(failure));
    req.end(body);
  });
}

/** Opt in from a local CLI or automation process. Null leaves existing direct
 * credentials and offline behavior intact. The launch bearer stays in this closure. */
export async function discoverLocalProviderBridge(userData = defaultDirectory()): Promise<LocalProviderBridge | null> {
  if (!userData) return null;
  try {
    for (const { file, pid } of localProviderBridgeDirectory(userData).launches) {
      try {
        const { port, token } = readDescriptor(file, pid);
        const health = await exchange(port, token, AbortSignal.timeout(3000)) as { version: number; providers: ReadyProvider[] };
        if (health.version !== 1 || !Array.isArray(health.providers) || !health.providers.every(p =>
          typeof p.id === "string" && Array.isArray(p.operations) && p.operations.every(op => typeof op === "string"))) continue;
        return {
          providers: health.providers.map(({ id, operations }) => ({ id, operations })),
          async execute<K extends LocalProviderOperation>(providerId: string, operation: K, input: Inputs[K], signal?: AbortSignal) {
            if (!health.providers.some(p => p.id === providerId && p.operations.includes(operation))) {
              throw new Error("Local provider operation unavailable");
            }
            try {
              if (!live(pid) || readDescriptor(file, pid).token !== token) throw new Error();
            } catch {
              throw new Error("Local provider bridge stopped");
            }
            const timeout = AbortSignal.timeout(185_000);
            const response = await exchange(port, token, signal ? AbortSignal.any([signal, timeout]) : timeout,
              JSON.stringify({ providerId, operation, input })) as { result: Outputs[K] };
            return response.result;
          },
        };
      } catch { /* Stopped, unsafe, unreachable, or not an authenticated desktop. */ }
    }
  } catch { /* No private descriptor directory. */ }
  return null;
}
