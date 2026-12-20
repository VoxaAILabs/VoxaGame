import { expect } from "vitest";
import { SourceManifestSchema, type SourceManifest, type StudioJob, type StudioProject } from "@pressmake/cloud-contract";
import { studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { sha256Hex } from "@pressmake/protocol/node";
import type { StudioStart } from "@pressmake/protocol/studio";
import type { IsolatedLauncher } from "../../src/launcher.js";
import {
  CloudRouter, digest, textAdapter, type AuthorControl, type AuthorLease, type AuthorTool,
  type Commit, type Fence, type Origin, type SourcePolicy, type TextDeployment, type Resume, type CloudAdapter,
} from "../../src/author/index.js";

export const signal = new AbortController().signal;
export const secret = "test-fake-platform-secret-912912";
export const now = "2026-12-20T00:00:00.000Z";
export const pin = { provider: "deepseek", model: "deepseek-flash", effort: "high", mode: "explicit" } as const;
export const play = { name: "request_playtest", actionId: "jump", seed: "seed1", parentRevision: 1 } as const;
export const write = { name: "write_file", path: "src/main.ts", content: "export const jump = 12;", parentRevision: 1 } as const;
export const patch = { name: "apply_tuning_patch", path: "src/config.json", key: "runSpeed", value: 310, parentRevision: 1 } as const;

export function scaffold() {
  const blobs = new Map<string, Uint8Array>();
  function add(path: string, usage: SourceManifest["files"][number]["usage"], text: string) {
    const bytes = Buffer.from(text);
    const digest = sha256Hex(bytes);
    blobs.set(digest, bytes);
    return { path, usage, bytes: bytes.length, digest };
  }
  const lock = add("studio.lock", "lock", "phaser@3.90.0");
  const files = [add("src/main.ts", "code", "export const jump = 1;"),
    add("src/config.json", "config", JSON.stringify({ schemaVersion: 1, specs: [
      { key: "runSpeed", type: "number", label: "Rooftop Run Speed", unit: "px/s", min: 180, max: 420,
        step: 10, defaultValue: 270, category: "feel" },
    ], values: { runSpeed: 270 } })), lock];
  const manifest = SourceManifestSchema.parse({ schemaVersion: 1, engine: "phaser-2d", runtimeVersion: "1",
    engineVersion: "1", dependencyLock: lock.digest, files });
  const policy: SourcePolicy = { maxFiles: 12, maxBytes: 4096, maxTextBytes: 2048, tuningFiles: ["src/config.json"],
    locks: [{ digest: lock.digest, engine: "phaser-2d", runtimeVersion: "1", engineVersion: "1",
      pinned: [{ path: lock.path, digest: lock.digest }] }] };
  const read = async (hash: string) => ({ kind: "file" as const, bytes: blobs.get(hash)! });
  return { blobs, manifest, policy, read };
}

export function stream(provider: TextDeployment["provider"], tool: AuthorTool, truncate = false) {
  const { name, ...fields } = tool;
  const args = { payload: JSON.stringify(fields) };
  const parts = JSON.stringify(args);
  const middle = Math.ceil(parts.length / 2);
  const frames = {
    deepseek: [
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name, arguments: parts.slice(0, middle) } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: parts.slice(middle) } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { total_tokens: 57 } },
    ],
    codex: [{ type: "response.created" }, { type: "response.completed", response: {
      status: "completed", output: [{ type: "function_call", name, arguments: parts }], usage: { total_tokens: 57 },
    } }],
    claude: [{ type: "message_start", message: { usage: { input_tokens: 53 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", name } },
      { type: "content_block_delta", index: 0, delta: { partial_json: parts } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } }, { type: "message_stop" }],
    gemini: [{ candidates: [{ content: { parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" }],
      usageMetadata: { totalTokenCount: 57 } }],
  }[provider];
  if (truncate) frames.pop();
  const bytes = Buffer.from(frames.map(frame => "data: " + JSON.stringify(frame) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.subarray(i, i + 17));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}

export function deployment(fetchImpl: typeof fetch, provider: TextDeployment["provider"] = "deepseek") {
  const model = { deepseek: pin.model, codex: "gpt-5.4-mini", claude: "claude-opus-5-5", gemini: "gemini-4-neon" }[provider];
  return textAdapter({ provider, model, efforts: ["high"], contextTokens: 200_000, maxOutputTokens: 16_384,
    estimate: () => 80, credential: async () => secret, fetchImpl });
}

export function harness(start: StudioStart = studioStarts[0], bestRevision = null as number | null) {
  const { read, blobs, manifest, policy } = scaffold();
  const job: StudioJob = { jobId: "job1", projectId: "draft1", userId: "user1", commandId: start.commandId,
    payloadDigest: digest(start), baseRevision: 1, kind: "author", stage: "editing", status: "running",
    leaseOwner: "runner1", leaseExpiresAt: "2026-12-21T00:00:00.000Z", generation: 1, checkpointDigest: null,
    cancelledAt: null, claimableAt: now, lastSeq: 0 };
  const project: StudioProject = { projectId: job.projectId, ownerId: job.userId, engine: manifest.engine,
    currentRevision: 1, bestRevision, revisionCount: 1, writerJobId: job.jobId, generation: 1,
    source: start.kind === "remix" ? { releaseId: start.releaseId, manifestDigest: start.expectedManifestDigest,
      licenseVersion: "1" } : null, createdAt: now, updatedAt: now };
  const origin: Origin = start.kind === "remix"
    ? { kind: start.kind, releaseId: start.releaseId, expectedManifestDigest: start.expectedManifestDigest, authorized: true }
    : start.kind === "template" ? { kind: start.kind, templateId: start.templateId, templateVersion: start.templateVersion }
    : { kind: "blank" };
  const lease: AuthorLease = {
    job, project, start, origin, signal, source: manifest, sourceManifestDigest: digest(manifest),
    policy: { text: { choice: pin, budget: 1024, billingUnit: "tokens" },
      media: { image: { choice: { mode: "explicit", provider: "gemini", model: "image-1", effort: "default" },
        billingUnit: "images", budget: 1 } },
      permittedProviders: ["deepseek", "gemini"], allowExternalAssets: true, source: policy, toolchainDigest: digest("build") },
  };
  const commits: Commit[] = [];
  const requests: { body: string; operationId: string }[] = [];
  const previews: AuthorTool[] = [];
  const commands: AuthorTool[] = [];
  const adapters: CloudAdapter[] = [];
  const state = { crashAfter: "", take: false, artifact: digest("artifact"), launches: 0 };
  const live = (f: Fence) => f.generation === job.generation && f.expectedCheckpoint === job.checkpointDigest &&
    f.leaseOwner === job.leaseOwner && f.projectId === project.projectId && f.jobId === job.jobId && f.userId === project.ownerId;
  const control: AuthorControl = {
    claim: async () => {
      if (!state.take) return null;
      state.take = false;
      return snapshot();
    },
    access: () => ({ read }),
    preview: async (f, tool) => {
      if (!live(f)) throw Error("STALE_LEASE");
      previews.push(tool);
      return "applied";
    },
    current: async () => ({ ...job }),
    commit: async (f, update) => {
      if (!live(f)) return false;
      expect(update.checkpointDigest).toEqual(digest(update.checkpoint));
      commits.push(structuredClone(update));
      if (update.change?.blob) blobs.set(update.change.file!.digest, update.change.blob.bytes);
      if (update.seal) project.revisionCount = update.seal.revision;
      if (update.adopt) {
        expect(update.adopt.expectedBest).toBe(project.bestRevision);
        project.bestRevision = update.adopt.revision;
      }
      job.checkpointDigest = update.checkpointDigest;
      lease.checkpoint = JSON.parse(JSON.stringify(update.checkpoint));
      if (state.crashAfter === update.checkpoint.phase.stage) {
        state.crashAfter = "";
        throw Error("SIMULATED_CRASH");
      }
      return true;
    },
  };
  const launcher: IsolatedLauncher = {
    async launch(task, request) {
      state.launches++;
      expect(task).toBe("build");
      expect(request.manifestDigest).toBe(digest(lease.checkpoint!.manifest));
      return { outputDigest: state.artifact };
    },
  };
  function snapshot(resume?: Resume): AuthorLease {
    return { ...lease, job: { ...job }, project: { ...project }, ...(resume ? { resume } : {}) };
  }
  function reclaim(resume?: Resume) {
    job.leaseOwner = "runner" + ++job.generation;
    project.generation = job.generation;
    return snapshot(resume);
  }
  const runtime = (send?: typeof fetch) => ({
    control, signal, now: () => new Date(now),
    router: new CloudRouter([deployment(send ?? (async (_, init) => {
      requests.push({ body: String(init!.body), operationId: new Headers(init!.headers).get("x-client-request-id")! });
      const command = commands.shift();
      if (!command) throw Error("No scripted response");
      return stream("deepseek", command);
    })), ...adapters]),
  });
  return { lease, commits, requests, previews, state, commands, launcher, control, runtime, reclaim, snapshot, blobs, adapters };
}
