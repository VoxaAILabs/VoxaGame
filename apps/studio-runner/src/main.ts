import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { inspectGlbBufferAsync, probeImageBytes } from "@pressmake/core";
import {
  CloudRouter,
  mediaAdapter,
  performMedia,
  textAdapter,
  type AuthorPolicy,
  type CloudAdapter,
  type MediaDeployment,
  type Provider,
  type TextDeployment,
} from "./author/index.js";
import { ControlHttp, type HttpAuthorControl, type PulledJob } from "./control-http.js";
import { drain } from "./daemon.js";
import { linuxWorkers } from "./linux.js";

const keyNames = {
  deepseek: "DEEPSEEK_API_KEY",
  gemini: "GEMINI_API_KEY",
  codex: "OPENAI_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  voxa3d: "VOXA3D_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
} as const;
function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw Error("Missing setting " + key);
  return value;
}
const credential = async (provider: keyof typeof keyNames) => required(keyNames[provider]);
const text = {
  deepseek: "deepseek-flash",
  gemini: "gemini-3.8-flash",
  codex: "gpt-6.2-sol",
  claude: "claude-sonnet-5.5",
};
function mediaConfig(): MediaDeployment[] {
  const deployments: MediaDeployment[] = [];
  for (const [provider, envName, kind] of [
    ["voxa3d", "VOXA3D_MODEL", "model3d"],
    ["elevenlabs", "ELEVENLABS_SFX_MODEL", "sfx"],
    ["elevenlabs", "ELEVENLABS_MUSIC_MODEL", "music"],
    ["gemini", "GEMINI_IMAGE_MODEL", "image"],
    ["gemini", "GEMINI_SPEECH_MODEL", "speech"],
  ] as const) {
    if (process.env[keyNames[provider]] && process.env[envName])
      deployments.push({
        provider,
        model: required(envName),
        kinds: [kind],
        billingUnit: kind,
        estimate: () => 1,
        contextTokens: 32768,
      });
  }
  return deployments;
}

export function providers(work: Pick<PulledJob, "source">, toolchainDigest: string) {
  const adapters: CloudAdapter[] = [];
  const allowed: Provider[] = [];
  for (const provider of Object.keys(text) as TextDeployment["provider"][]) {
    if (!process.env[keyNames[provider]]) continue;
    allowed.push(provider);
    const maxOutputTokens = provider === "gemini" || provider === "deepseek" ? 16_384 : 8192;
    adapters.push(
      textAdapter({
        provider,
        model: process.env[provider.toUpperCase() + "_MODEL"] ?? text[provider],
        efforts: provider === "deepseek" ? ["medium", "high"] : ["medium", "high", "xhigh"],
        contextTokens: 128000,
        maxOutputTokens,
        estimate: (req) => req.contextTokens + maxOutputTokens,
        credential: () => credential(provider),
      }),
    );
  }
  const media: AuthorPolicy["media"] = {};
  for (const deployment of mediaConfig()) {
    const { model, provider, billingUnit, kinds } = deployment;
    for (const kind of kinds)
      media[kind] = { choice: { mode: "explicit", provider, model, effort: "default" }, billingUnit, budget: 1 };
    adapters.push(
      mediaAdapter(deployment, {
        async enqueue(op) {
          // The durable submitted checkpoint owns this logical handoff. The
          // next claim drains the media request without replaying the text turn.
          return { externalJobId: op.route.operationId };
        },
      }),
    );
  }
  const { engine, engineVersion, runtimeVersion, dependencyLock } = work.source;
  const policy: AuthorPolicy = {
    text: {
      choice: { mode: "auto", allowedProviders: allowed, effort: "high" },
      budget: 128000,
      billingUnit: "tokens",
    },
    media,
    permittedProviders: [...new Set(adapters.map((item) => item.capabilities.provider))],
    allowExternalAssets: Object.keys(media).length > 0,
    toolchainDigest,
    source: {
      maxBytes: 100 * 1024 * 1024,
      maxFiles: 4096,
      maxTextBytes: 512000,
      tuningFiles: ["src/config.json"],
      locks: [{ engine, engineVersion, runtimeVersion, digest: dependencyLock, pinned: [] }],
    },
  };
  return { router: new CloudRouter(adapters), policy };
}

async function media(control: HttpAuthorControl, signal: AbortSignal) {
  const phase = control.work.checkpoint?.phase;
  if (phase?.stage !== "waiting_media") return;
  const { operation, input, externalJobId } = phase;
  const { operationId, model, provider } = operation.route;
  const deployment = mediaConfig().find((item) => item.provider === provider && item.model === model);
  if (!deployment) throw Error("ROUTE_UNAVAILABLE");
  let taskId = await control.rpc<string | null>("mediaTask", { operationId }, signal);
  for (;;) {
    const output = await performMedia(
      operation,
      input,
      {
        ...(taskId ? { taskId } : {}),
        claimEffect: (effectId, requestDigest) =>
          control.rpc<boolean>("effect", { operationId, effectId, requestDigest }, signal),
        async reference(hash) {
          const bytes = await control.read(hash, signal);
          const mediaType = probeImageBytes(bytes).mediaType;
          if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp")
            throw Error("INVALID_SOURCE");
          return { mediaType, bytesBase64: Buffer.from(bytes).toString("base64"), role: "style-reference" };
        },
        checkpoint() {
          throw Error("UNSUPPORTED_MEDIA_CHECKPOINT");
        },
        async download(href) {
          const url = new URL(href);
          if (url.origin !== "https://cdn.voxa3d.ai" || url.username || url.password)
            throw Error("INVALID_SOURCE");
          const res = await fetch(url, { redirect: "error", signal });
          if (!res.ok || !res.body) throw Error("INVALID_SOURCE");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of res.body) {
            if ((size += chunk.length) > 15 * 1024 * 1024) throw Error("INVALID_SOURCE");
            chunks.push(Buffer.from(chunk));
          }
          return Buffer.concat(chunks);
        },
      },
      { deployment, credential },
      signal,
    );
    if (output.status === "pending") {
      if (!taskId) await control.rpc("mediaTask", { operationId, taskId: output.taskId }, signal);
      taskId = output.taskId;
      await delay(5000, undefined, { signal });
      continue;
    }
    const hash = await control.put(output.bytes, signal);
    control.attachment = { hash, bytes: output.bytes };
    const glb =
      output.mediaType === "model/gltf-binary" ? await inspectGlbBufferAsync(output.bytes, { signal }) : null;
    control.work.resume = {
      kind: "media",
      externalJobId,
      operationId,
      digest: hash,
      bytes: output.bytes.length,
      usage: 1,
      ...(glb?.triangleCount ? { triangles: glb.triangleCount } : {}),
    };
    return;
  }
}

export async function main() {
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
  const build = required("STUDIO_BUILD_IMAGE");
  const toolchain = build.split("@sha256:")[1]!;
  const workers = linuxWorkers(
    build,
    required("STUDIO_CHECK_IMAGE"),
    required("STUDIO_CHECKER_ID"),
    await readFile(required("STUDIO_SUPERVISOR_KEY"), "utf8"),
    await readFile(required("STUDIO_RECEIPT_KEY"), "utf8"),
  );
  await drain(
    {
      ...workers,
      toolchain,
      version: required("STUDIO_POLICY_VERSION"),
      media,
      providers: (work) => providers(work, toolchain),
      http: new ControlHttp(required("STUDIO_ORIGIN"), required("STUDIO_RUNNER_TOKEN")),
    },
    stop.signal,
  );
}
