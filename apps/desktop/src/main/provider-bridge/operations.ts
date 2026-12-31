import { z } from "zod";
import {
  callVoxaMcpTool, createProviderBridgeFetch, fetchVoxaRestTaskWithBeta, generateImageViaProtocol, generateMusicViaProtocol,
  generateSfxViaProtocol, generateSpeechViaProtocol, listVoxaMcpToolCapabilities, pollModel3dJob, submitModel3dJob,
  submitMeshyRefineTask, type LocalProviderOperation,
} from "@pressmake/agent";
import {
  ImageGenerationRequestSchema, Model3dGenerationRequestSchema, MusicGenerationRequestSchema,
  SfxGenerationRequestSchema, TtsGenerationRequestSchema, isDeployCredentialId, type ProviderCatalogEntry,
} from "@pressmake/protocol";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const key = z.string().min(1).max(256);
const generation = {
  mode: z.enum(["mesh", "textured", "lowpoly"]), idempotency_key: key, face_count: z.number().int().positive().optional(),
};
const waitSeconds = z.number().int().min(1).max(20).optional();
const tool = <N extends string, S extends z.ZodRawShape>(name: N, args: S) =>
  z.object({ name: z.literal(name), arguments: z.object(args).strict() }).strict();

// Only adapter-owned tools and their data arguments. No arbitrary RPC, URLs,
// resource reads, caller-selected headers, or provider/account administration.
const mcpCall = z.discriminatedUnion("name", [
  tool("get_balance", {}),
  tool("get_task", { task_id: id, wait_seconds: waitSeconds, include_beta: z.boolean().optional() }),
  tool("upload_image", { image_base64: z.string().min(1), file_name: z.enum(["reference.png", "reference.jpg", "reference.webp"]) }),
  tool("image_to_3d", { ...generation, image_id: id }),
  tool("text_to_3d", { ...generation, prompt: z.string().min(1).max(8000) }),
  tool("create_export", {
    task_id: id, format: z.literal("glb"), target_polycount: z.number().int().positive(), texture_size: z.number().optional(),
  }),
  tool("get_export", { export_id: id }),
  tool("remesh_model", {
    model_id: id, target_faces: z.number().int().positive(), texture_resolution: z.number().int().positive(), idempotency_key: key,
  }),
  tool("rig_model", { model_id: id, idempotency_key: key }),
  tool("animate_model", {
    model_id: id.optional(), rig_version_id: id.optional(), preset: id.optional(),
    prompt: z.string().max(8000).optional(), idempotency_key: key,
  }),
]);

const model = z.string().trim().min(1).max(160).optional();
const image = ImageGenerationRequestSchema.pick({ aspectRatio: true, transparentBackground: true }).extend({
  prompt: z.string().trim().min(1).max(32000), model,
  referenceImages: z.array(z.object({
    dataBase64: z.string().optional(), bytesBase64: z.string().optional(),
    mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(), role: z.string().max(64).optional(),
  }).strict()).max(6).optional(),
});
const operation = <K extends LocalProviderOperation, S extends z.ZodTypeAny>(kind: K, input: S) =>
  z.object({ providerId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), operation: z.literal(kind), input }).strict();

export const BridgeRequest = z.discriminatedUnion("operation", [
  operation("image", image),
  operation("speech", TtsGenerationRequestSchema.omit({ providerId: true, idempotencyKey: true })),
  operation("sfx", SfxGenerationRequestSchema.omit({ providerId: true, idempotencyKey: true, preset: true })),
  operation("music", MusicGenerationRequestSchema.omit({ providerId: true, idempotencyKey: true })),
  operation("model3d.submit", Model3dGenerationRequestSchema.omit({ providerId: true })),
  operation("model3d.poll", z.object({
    jobId: z.string().regex(/^(?:preview:|image:|refine:)?[a-zA-Z0-9_-]{1,200}$/),
    mode: z.enum(["text-to-3d", "image-to-3d"]).optional(), model, waitSeconds,
  }).strict()),
  operation("model3d.refine", z.object({
    previewTaskId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/), enablePbr: z.boolean(), model,
  }).strict()),
  operation("model3d.betaTask", z.object({ taskId: id }).strict()),
  operation("mcp.list", z.object({}).strict()),
  operation("mcp.call", mcpCall),
]);

interface Route {
  provider: ProviderCatalogEntry;
  operations: LocalProviderOperation[];
  baseUrl: string;
  fetchImpl: typeof fetch;
}

export function providerRoute(provider: ProviderCatalogEntry): Route | undefined {
  if (!provider.enabled || !provider.connected || !provider.hasSecret || !provider.baseUrl ||
      isDeployCredentialId(provider.id) || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider.id) ||
      (provider.kind !== "byok-cloud" && provider.kind !== "custom")) return;
  const operations: LocalProviderOperation[] = [];
  const has = (kind: "image" | "speech" | "sfx" | "music" | "model3d") => provider.capabilities.includes(kind);
  if (has("image") && provider.imageProtocol && provider.imageProtocol !== "codex-cli") operations.push("image");
  if (has("speech") && provider.speechProtocol) operations.push("speech");
  if (has("sfx") && provider.sfxProtocol && provider.sfxProtocol !== "procedural-wav") operations.push("sfx");
  if (has("music") && provider.musicProtocol && provider.musicProtocol !== "procedural-wav") operations.push("music");
  if (has("model3d") && provider.model3dProtocol) {
    operations.push("model3d.submit", "model3d.poll");
    if (provider.model3dProtocol === "voxa-3d-mcp") operations.push("mcp.list", "mcp.call", "model3d.betaTask");
    if (provider.model3dProtocol === "meshy-3d") operations.push("model3d.refine");
  }
  if (!operations.length) return;
  try {
    return { provider, operations, baseUrl: provider.baseUrl, fetchImpl: createProviderBridgeFetch(provider.baseUrl) };
  } catch {
    return; // Unsafe or malformed desktop configuration is never a usable route.
  }
}

export function permits(route: Route, request: z.infer<typeof BridgeRequest>) {
  const { provider, operations } = route;
  if (provider.id !== request.providerId || !operations.includes(request.operation)) return false;
  // These protocols put the model directly into the API path. A caller must
  // not be able to run an arbitrary application under the account.
  if (request.operation === "sfx" && provider.sfxProtocol === "fal-sfx" && request.input.model) {
    return provider.sfxModels.includes(request.input.model);
  }
  if (request.operation === "music" && provider.musicProtocol === "fal-music" && request.input.model) {
    return provider.musicModels.includes(request.input.model);
  }
  return true;
}

// A JSON object has no explicit undefined properties. Preserve that invariant
// when mapping Zod optional fields to exact-optional adapter inputs.
function defined<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

export async function executeOperation(
  route: Route, request: z.infer<typeof BridgeRequest>, apiKey: string, signal: AbortSignal,
) {
  const { provider, baseUrl, fetchImpl } = route;
  const config = { providerId: provider.id, baseUrl, apiKey, fetchImpl, signal };
  const model3d = { ...config, protocol: provider.model3dProtocol! };
  switch (request.operation) {
    case "image": {
      const { referenceImages, ...params } = request.input;
      const { bytes, ...result } = await generateImageViaProtocol({
        ...config, protocol: provider.imageProtocol!, ...defined(params),
        ...(referenceImages ? { referenceImages: referenceImages.map(defined) } : {}),
      });
      return result;
    }
    case "speech":
      return generateSpeechViaProtocol({ ...config, protocol: provider.speechProtocol!, ...defined(request.input) });
    case "sfx":
      return generateSfxViaProtocol({ ...config, protocol: provider.sfxProtocol!, ...defined(request.input) });
    case "music":
      return generateMusicViaProtocol({ ...config, protocol: provider.musicProtocol!, ...defined(request.input) });
    case "model3d.submit":
      return submitModel3dJob(model3d, request.input, signal);
    case "model3d.poll": {
      const { jobId, ...opts } = request.input;
      return pollModel3dJob(model3d, jobId, { ...defined(opts), signal });
    }
    case "model3d.refine": {
      const { model, ...params } = request.input;
      return submitMeshyRefineTask({ ...model3d, ...(model ? { model } : {}) }, params, signal);
    }
    case "model3d.betaTask":
      return await fetchVoxaRestTaskWithBeta(model3d, request.input.taskId, signal) ?? null;
    case "mcp.list": {
      const caps = await listVoxaMcpToolCapabilities(model3d, signal);
      return caps && { ...caps, tools: caps.tools.filter(name => mcpCall.optionsMap.has(name)) };
    }
    case "mcp.call":
      return callVoxaMcpTool(model3d, request.input.name, request.input.arguments, signal);
  }
}
