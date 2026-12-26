import { getBuiltinProviderDefinition } from "@pressmake/agent/studio";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { STUDIO_TEXT_MODELS, StudioModelIdSchema } from "@pressmake/protocol/studio";
import { readFile } from "node:fs/promises";
import { MediaJobCheckpointSchema, VoxaPartReceiptSchema, type MediaJobCheckpoint } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { inspectGlbBufferAsync, probeImageBytes } from "@pressmake/core";
import {
  CloudRouter, defaultComposeContext, animationQuote, digest, type MediaScope,
  mediaAdapter,
  performMedia,
  textAdapter,
  type AuthorPolicy,
  type CloudAdapter, type ComposeContext,
  type MediaDeployment,
  type Provider,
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
const textBudget = 256_000;
function mediaConfig(): MediaDeployment[] {
  const deployments: MediaDeployment[] = [];
  for (const [provider, envName, kind] of [
    ["voxa3d", "VOXA3D_MODEL", "model3d"],
    ["voxa3d", "VOXA3D_RIG_MODEL", "rig"],
    ["voxa3d", "VOXA3D_ANIMATION_MODEL", "animation"],
    ["elevenlabs", "ELEVENLABS_SFX_MODEL", "sfx"],
    ["elevenlabs", "ELEVENLABS_MUSIC_MODEL", "music"],
    ["gemini", "GEMINI_IMAGE_MODEL", "image"],
    ["gemini", "GEMINI_SPEECH_MODEL", "speech"],
  ] as const) {
    const model = process.env[envName]?.trim();
    if (model && process.env[keyNames[provider]]?.trim() && StudioModelIdSchema.safeParse(model).success &&
        (provider !== "voxa3d" || getBuiltinProviderDefinition(provider)?.model3dModels?.includes(model)))
      deployments.push({
        provider,
        model,
        kinds: [kind],
        billingUnit: kind,
        estimate: request => kind === "animation" ? request.budget : 1,
        contextTokens: 32768,
      });
  }
  return deployments;
}

export function providers(work: Pick<PulledJob, "source">, toolchainDigest: string, composeContext?: ComposeContext) {
  const adapters: CloudAdapter[] = [];
  const allowed: Provider[] = [];
  for (const preset of STUDIO_TEXT_MODELS) {
    const { provider, maxOutputTokens } = preset;
    if (!process.env[keyNames[provider]]?.trim()) continue;
    allowed.push(provider);
    adapters.push(
      textAdapter({
        provider,
        model: process.env[provider.toUpperCase() + "_MODEL"] ?? preset.model,
        efforts: Object.keys(preset.efforts),
        contextTokens: textBudget,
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
      media[kind] = { choice: { mode: "explicit", provider, model, effort: "default" }, billingUnit, budget: kind === "animation" ? 5 : 1 };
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
      budget: textBudget,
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
  const license = process.env.STUDIO_MEDIA_LICENSE_ID?.trim();
  if (license && PlayIdSchema.safeParse(license).success) policy.mediaLicense = license;
  return { router: new CloudRouter(adapters), policy, composeContext: composeContext ?? defaultComposeContext };
}

export async function media(control: HttpAuthorControl, signal: AbortSignal) {
  const phase = control.work.checkpoint?.phase;
  if (phase?.stage !== "waiting_media") return;
  const { operation, input, externalJobId } = phase;
  const { operationId, model, provider } = operation.route;
  const deployment = mediaConfig().find((item) => item.provider === provider && item.model === model &&
    item.billingUnit === operation.request.billingUnit && item.kinds.includes(input.tool.media.kind));
  if (!deployment) throw Error("ROUTE_UNAVAILABLE");
  const spec = input.tool.media;
  const taskId = await control.rpc<string | null>("mediaTask", { operationId }, signal);
  const journal = await control.rpc<{ etag: string | null; state: MediaJobCheckpoint }>("mediaState", { operationId }, signal);
  let state = MediaJobCheckpointSchema.parse(journal.state);
  let dirty = false;
  async function flush() {
    if (!dirty) return;
    journal.etag = await control.rpc<string>("mediaState", { operationId, state, etag: journal.etag }, signal);
    dirty = false;
  }
  type Parts = NonNullable<MediaScope["partStore"]>;
  function receipt(identity: Parameters<Parts["read"]>[0], contentHash: string, bytes: number) {
    const part = { version: 1, taskId: identity.taskId, contentHash, bytes,
      inputGlbHash: input.referenceDigest, actionSetFingerprint: operation.route.requestDigest };
    return VoxaPartReceiptSchema.parse({ ...part, bindingFingerprint: digest([operationId, identity, part]) });
  }
  const partStore: Parts = {
    async read(identity, saved, limit) {
      if (!saved && spec.kind === "animation" && !identity.animation && input.referenceDigest &&
          identity.rigTaskId === source?.rig?.rigTaskId) {
        // Reuse the exact project rig. A refreshed vendor URL might now
        // resolve to a different rig, even when the task handle is unchanged.
        const bytes = await control.read(input.referenceDigest, signal);
        if (bytes.length > limit || sha256Hex(bytes) !== input.referenceDigest) throw Error("INVALID_SOURCE");
        return { bytes, contentHash: input.referenceDigest, mediaType: "model/gltf-binary" };
      }
      if (!saved) return;
      if (saved.bytes > limit || digest(saved) !== digest(receipt(identity, saved.contentHash, saved.bytes)))
        throw Error("OPERATION_CONFLICT");
      const bytes = await control.rpc<Uint8Array>("mediaPart", { operationId, hash: saved.contentHash }, signal);
      if (bytes.length !== saved.bytes || sha256Hex(bytes) !== saved.contentHash) throw Error("INVALID_SOURCE");
      return { bytes, mediaType: "model/gltf-binary", contentHash: saved.contentHash };
    },
    async put(identity, artifact, previous) {
      const hash = await control.put(artifact.bytes, signal);
      if (hash !== artifact.contentHash || (previous && previous.contentHash !== hash)) throw Error("INVALID_SOURCE");
      return receipt(identity, hash, artifact.bytes.length);
    },
  };
  let source: Awaited<ReturnType<NonNullable<MediaScope["model"]>>> | undefined;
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
      partStore, flush, resume: state,
      async model(hash) {
        if (hash !== input.referenceDigest) throw Error("OPERATION_CONFLICT");
        source = await control.rpc<NonNullable<typeof source>>("mediaModel", { operationId, hash }, signal);
        if (spec.kind === "rig" && source.rig) throw Error("INVALID_SOURCE");
        return source;
      },
      checkpoint(patch) {
        state = MediaJobCheckpointSchema.parse({ ...state, ...patch });
        dirty = true;
      },
      async download(href) {
        const url = new URL(href);
        if (url.origin !== "https://cdn.voxa3d.ai" || url.username || url.password)
          throw Error("INVALID_SOURCE");
        // Bound a stalled CDN transfer separately from the resumable media job.
        const idle = new AbortController();
        const timer = setTimeout(() => idle.abort(), 120_000);
        try {
          const res = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, idle.signal]) });
          if (!res.ok || !res.body) throw Error("INVALID_SOURCE");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of res.body) {
            if (!chunk.length) continue;
            timer.refresh();
            if ((size += chunk.length) > 15 * 1024 * 1024) throw Error("INVALID_SOURCE");
            chunks.push(Buffer.from(chunk));
          }
          return Buffer.concat(chunks);
        } finally {
          clearTimeout(timer);
        }
      },
    },
    { deployment, credential },
    signal,
  );
  if (output.status === "pending") {
    if (!taskId && spec.kind === "model3d") await control.rpc("mediaTask", { operationId, taskId: output.taskId }, signal);
    return;
  }
  const hash = await control.put(output.bytes, signal);
  control.attachment = { hash, bytes: output.bytes };
  const glb =
    output.mediaType === "model/gltf-binary" ? await inspectGlbBufferAsync(output.bytes, { signal }) : null;
  const rigged = !!(glb?.valid && glb.selfContained && glb.hasSkinningAttributes && glb.skinCount &&
    glb.jointCount && !glb.invalidSkinningAttributes && !glb.unsupportedSkinningInfluences);
  if (glb) {
    const budget = "triangles" in spec ? spec.triangles : source?.budget;
    if (!budget || !glb.valid || !glb.selfContained || !glb.triangleCount || glb.triangleCount > budget ||
        (spec.kind !== "model3d" && !rigged)) throw Error("INVALID_SOURCE");
    if (spec.kind === "model3d" || spec.kind === "rig") {
      await control.rpc("mediaModel", { operationId, hash, register: { taskId: source?.taskId ?? taskId,
        budget, triangles: glb.triangleCount, ...(spec.kind === "rig" ? { rig: state } : {}) } }, signal);
    }
  }
  control.work.resume = {
    kind: "media",
    externalJobId,
    operationId,
    digest: hash,
    bytes: output.bytes.length,
    usage: spec.kind === "animation" ? animationQuote(spec).units : 1,
    ...(rigged ? { rigged } : {}),
    ...(output.clips ? { clips: output.clips } : {}),
    ...(glb?.triangleCount ? { triangles: glb.triangleCount } : {}),
  };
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
    process.env.UGC_STATIC_KEY ? {
      pem: await readFile(required("UGC_STATIC_KEY"), "utf8"), issuer: required("UGC_STATIC_KID"),
    } : undefined,
  );
  await drain(
    {
      ...workers,
      toolchain,
      version: required("STUDIO_POLICY_VERSION"),
      media,
      fastPreview: true,
      providers: (work) => providers(work, toolchain),
      http: new ControlHttp(required("STUDIO_ORIGIN"), required("STUDIO_RUNNER_TOKEN")),
    },
    stop.signal,
  );
}
