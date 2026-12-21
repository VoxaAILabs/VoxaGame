import {
  generateImageWithGemini, generateTtsWithGemini, generateMusicViaProtocol, generateSfxViaProtocol,
  getBuiltinProviderDefinition, pollVoxaMcpModel3dJob, redactSecrets, resolveVoxaRequestedAnimations,
  rigVoxaModel3dTask, submitVoxaMcpModel3dJob,
} from "@pressmake/agent/studio";
import { Model3dGenerationRequestSchema, type MediaJobCheckpoint, type MediaReferenceImage } from "@pressmake/protocol";
import { acceptsCloudModelRoute, ModelRouteRequestSchema, ModelRouteSchema,
  type ModelAdapterCapabilities } from "@pressmake/cloud-contract";
import { sha256Hex } from "@pressmake/protocol/node";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { digest, MediaSchema, type Media } from "./tools.js";
import type { CloudAdapter, MediaInput, MediaSubmission, Operation } from "./router.js";

type Provider = "gemini" | "elevenlabs" | "voxa3d";
const supported: Record<Provider, Media["kind"][]> = {
  gemini: ["image", "speech"], elevenlabs: ["sfx", "music"], voxa3d: ["model3d", "rig", "animation"],
};
export interface MediaDeployment {
  provider: Provider;
  model: string;
  kinds: Media["kind"][];
  requiresReferenceImage?: boolean;
  contextTokens: number;
  estimate: CloudAdapter["estimate"];
  billingUnit: string;
}

// A single durable handoff. The queue deduplicates by operationId and pins the
// complete request. The author lease never waits for the provider to finish.
export interface MediaQueue {
  enqueue(operation: Operation, input: MediaInput, signal: AbortSignal): Promise<MediaSubmission>;
}
export function animationPlan(media: Extract<Media, { kind: "animation" }>) {
  return { animationActions: animationQuote(media).animationActions };
}
export function animationQuote(media: Extract<Media, { kind: "animation" }>) {
  const animationActions = Object.fromEntries(media.actions.map(a => [a.slot, a.motion]));
  const { plan } = resolveVoxaRequestedAnimations({ animationActions });
  if (!plan || plan.warning || plan.entries.length !== media.actions.length) throw Error("INVALID_ANIMATION");
  return { animationActions, units: plan.uniqueActions.length };
}
function capabilities(config: MediaDeployment): ModelAdapterCapabilities {
  const { provider, model, kinds, billingUnit, contextTokens } = config;
  if (!kinds.length || kinds.some(kind => !supported[provider].includes(kind)) ||
    (provider === "voxa3d" && !getBuiltinProviderDefinition(provider)?.model3dModels?.includes(model))) {
    throw Error("INVALID_ADAPTER");
  }
  return { provider, model, efforts: ["default"], channel: "cloud_api", capabilities: [...kinds, "metering"],
    contextTokens, billingUnit, requiresReferenceImage: config.requiresReferenceImage ?? false };
}
export function mediaAdapter(config: MediaDeployment, queue: MediaQueue): CloudAdapter {
  return {
    capabilities: capabilities(config),
    estimate: config.estimate,
    submit: (op, input, signal) => queue.enqueue(op, input, signal),
  };
}

type RigOptions = NonNullable<Parameters<typeof rigVoxaModel3dTask>[3]>;
export interface MediaScope {
  // Persist the operation and child effect before each mutating provider
  // request. Reject replay unless reconciliation proved it never executed.
  claimEffect(effectId: string, requestDigest: string, signal: AbortSignal): Promise<boolean>;
  // All references, provider handles and rig checkpoints are operation scoped.
  reference?(digest: string): Promise<MediaReferenceImage>;
  model?(digest: string): Promise<{ taskId: string; triangles: number; budget: number; rig?: RigOptions["resumeState"] }>;
  taskId?: string;
  resume?: RigOptions["resumeState"];
  partStore?: Pick<NonNullable<RigOptions["voxaPartStore"]>, "read" | "put">;
  flush?(): Promise<void>;
  checkpoint(patch: Partial<MediaJobCheckpoint>): void;
  // The trusted downloader enforces approved destinations and byte limits.
  download(url: string, signal: AbortSignal): Promise<Uint8Array>;
}
export interface MediaWorker {
  deployment: MediaDeployment;
  credential(provider: Provider): Promise<string>;
  fetchImpl?: typeof fetch;
}
export type MediaOutput = { status: "pending"; taskId: string } |
  { status: "completed"; bytes: Uint8Array; mediaType: string; clips?: Record<string, string> };

// Called by an independent media consumer after a fenced claim, never by a tool.
// A pending task resumes by handle. Missing or ambiguous submissions must go
// through reconciliation, never a second call with an empty resume state.
export async function performMedia(op: Operation, input: MediaInput, scope: MediaScope,
  worker: MediaWorker, signal: AbortSignal): Promise<MediaOutput> {
  const { provider, model, operationId } = op.route;
  const media = MediaSchema.parse(input.tool.media);
  const caps = capabilities(worker.deployment);
  if ((provider !== "gemini" && provider !== "voxa3d" && provider !== "elevenlabs") ||
    !acceptsCloudModelRoute(ModelRouteRequestSchema.parse(op.request), caps, ModelRouteSchema.parse(op.route)) ||
    !op.request.required.includes(media.kind) || !op.request.required.includes("metering") ||
    (caps.requiresReferenceImage && !("reference" in media && media.reference)) ||
    op.route.requestDigest !== digest(input)) throw Error("OPERATION_CONFLICT");
  signal.throwIfAborted();
  let yielded = false;
  try {
    const apiKey = (await worker.credential(provider)).trim();
    if (apiKey.length < 4) throw Error();
    const safe = (value: string) => {
      if (redactSecrets(value, [apiKey]) !== value) throw Error();
      return value;
    };
    safe(JSON.stringify(media));
    const complete = (bytes: Uint8Array, mediaType: string, clips?: Record<string, string>): MediaOutput => {
      if (!bytes.byteLength || Buffer.from(bytes).includes(apiKey)) throw Error();
      if (clips) safe(JSON.stringify(clips));
      return { status: "completed", bytes, mediaType, ...(clips ? { clips } : {}) };
    };
    const transport = worker.fetchImpl ?? fetch;
    const attempted = new Set<string>();
    const fetchImpl: typeof fetch = async (url, init) => {
      signal.throwIfAborted();
      await scope.flush?.();
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        const rpc = provider === "voxa3d" ? body.params : undefined;
        const readOnly = provider === "voxa3d" &&
          (body.method === "tools/list" || (body.method === "tools/call" && rpc?.name === "get_task"));
        if (!readOnly) {
          const effect = rpc ? digest([operationId, rpc.name, rpc.arguments?.idempotency_key ?? null]) : operationId;
          const requestDigest = digest([op.route.requestDigest, rpc ?? body]);
          if (attempted.has(effect) || !await scope.claimEffect(effect, requestDigest, signal)) {
            throw new DOMException("Reconciliation required", "AbortError");
          }
          attempted.add(effect);
        }
      }
      signal.throwIfAborted();
      return transport(url, { ...init, redirect: "error" });
    };
    const reference = "reference" in media && media.reference && input.referenceDigest
      ? await scope.reference?.(input.referenceDigest) : undefined;
    if ("reference" in media && media.reference && (!reference ||
      sha256Hex(Buffer.from(reference.bytesBase64, "base64")) !== input.referenceDigest)) throw Error();
    signal.throwIfAborted();
    if (media.kind === "image" || media.kind === "speech") {
      // The shared TTS helper can retry with a different model. For cloud
      // authoring even a second call to the same endpoint needs a new claim.
      let sent = false;
      const exact = getBuiltinProviderDefinition("google")!.baseUrl + "/models/" + encodeURIComponent(model) + ":generateContent";
      const once: typeof fetch = async (url, init) => {
        if (sent || String(url) !== exact) throw Error();
        sent = true;
        return fetchImpl(url, { ...init, redirect: "error" });
      };
      const base = { model, apiKey, signal, fetchImpl: once };
      const result = media.kind === "image"
        ? await generateImageWithGemini({ ...base, prompt: media.prompt, ...(reference ? { referenceImages: [reference] } : {}) })
        : await generateTtsWithGemini({ ...base, text: media.prompt, voice: media.voice });
      if (result.model !== model) throw Error();
      return complete(Buffer.from(result.bytesBase64, "base64"), result.mediaType);
    }
    if (media.kind === "music" || media.kind === "sfx") {
      const base = { providerId: provider, prompt: media.prompt, durationSec: media.seconds, apiKey, model, signal, fetchImpl };
      const result = media.kind === "music"
        ? await generateMusicViaProtocol({ ...base, protocol: "elevenlabs-music" })
        : await generateSfxViaProtocol({ ...base, protocol: "elevenlabs-sfx" });
      if (result.model !== model) throw Error();
      return complete(Buffer.from(result.bytesBase64, "base64"), result.mediaType);
    }
    if (!getBuiltinProviderDefinition("voxa3d")!.model3dModels?.includes(model)) throw Error();
    const config = { protocol: "voxa-3d-mcp" as const, providerId: provider, apiKey, model, fetchImpl };
    if (media.kind === "model3d") {
      if (!scope.taskId) {
        const request = Model3dGenerationRequestSchema.parse({
          idempotencyKey: operationId, modelId: model, prompt: media.prompt, targetPolycount: media.triangles,
          assetProfile: media.humanoid ? "animated-humanoid" : "static", ...(media.humanoid ? { posePreset: "t-pose" } : {}),
          ...(reference ? { mode: "image-to-3d", referenceImage: reference } : { mode: "text-to-3d" }),
        });
        const task = await submitVoxaMcpModel3dJob(config, request, signal);
        if (task.model !== model) throw Error();
        return { status: "pending", taskId: PlayIdSchema.parse(safe(task.providerJobId)) };
      }
      const taskId = PlayIdSchema.parse(scope.taskId);
      const task = await pollVoxaMcpModel3dJob(config, taskId, { signal, model, useCloudExport: false });
      if (task.status === "running" || task.status === "pending") return { status: "pending", taskId };
      if (task.status !== "completed" || !task.downloadUrl) throw Error();
      return complete(await scope.download(task.downloadUrl, signal), "model/gltf-binary");
    }
    if (!input.referenceDigest || !scope.model) throw Error();
    const source = await scope.model(input.referenceDigest);
    if (media.kind === "animation" && (!source.rig?.rigTaskId ||
      (!source.rig.voxaRiggedModelId && !source.rig.voxaRigVersionId) ||
      source.triangles > source.budget)) throw Error();
    const budget = media.kind === "rig" ? Math.min(media.triangles, source.budget) : source.budget;
    // A new animation operation reuses only the source rig identity. Its
    // parts, final hash and action receipts belong to the previous operation.
    const inherited = source.rig ? {
      rigTaskId: source.rig.rigTaskId, voxaRiggedModelId: source.rig.voxaRiggedModelId,
      voxaRigVersionId: source.rig.voxaRigVersionId, voxaModelId: source.rig.voxaModelId,
      voxaRigSourceModelId: source.rig.voxaRigSourceModelId,
      voxaRigIdempotencyKey: source.rig.voxaRigIdempotencyKey,
    } : undefined;
    const resumeState = { ...inherited, ...scope.resume };
    const result = await rigVoxaModel3dTask(config, source.taskId, async (_, url) => {
      const bytes = await scope.download(url, signal);
      return { bytes, mediaType: "model/gltf-binary", contentHash: sha256Hex(bytes) };
    }, {
      ...(media.kind === "rig" ? { animationPreset: "rig-only" } : { animationActions: animationPlan(media).animationActions }),
      ...(resumeState ? { resumeState } : {}), ...(scope.partStore ? { voxaPartStore: scope.partStore as NonNullable<RigOptions["voxaPartStore"]> } : {}),
      onCheckpoint: patch => { safe(JSON.stringify(patch)); scope.checkpoint(patch); },
      // Never sleep in drain. An ambiguous mutation is still fenced by
      // claimEffect even if the shared client requests a transient retry.
      sleepImpl: async () => {
        await scope.flush?.();
        yielded = true;
        throw new DOMException("Yield", "AbortError");
      },
      signal, jobId: operationId, sourceTriangleCount: source.triangles, targetPolycount: budget,
      maxGameTriangles: budget, rethrowTransientAfterSubmit: true, lockHorizontalRootMotion: true,
    });
    if (!result.rigged || !result.artifact ||
      (media.kind === "animation" && media.actions.some(a => !result.animationClipMap?.[a.slot]))) throw Error();
    return complete(result.artifact.bytes, result.artifact.mediaType, result.animationClipMap);
  } catch {
    if (yielded && !signal.aborted) return { status: "pending", taskId: operationId };
    throw Error("RECONCILIATION_REQUIRED");
  } finally {
    await scope.flush?.();
  }
}
