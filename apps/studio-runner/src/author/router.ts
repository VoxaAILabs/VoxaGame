import {
  acceptsCloudModelRoute, ModelAdapterCapabilitiesSchema, ModelRouteRequestSchema, ModelRouteSchema,
  type ModelAdapterCapabilities, type ModelRoute, type ModelRouteRequest, type StudioModelRouter,
} from "@pressmake/cloud-contract";
import { z } from "zod";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { AuthorToolSchema, digest, type MediaTool } from "./tools.js";

export type Provider = ModelRoute["provider"];
export type Capability = ModelAdapterCapabilities["capabilities"][number];
export interface ImageInput { mime: "image/png" | "image/jpeg"; base64: string }
export interface TextInput {
  prompt: string;
  system?: string;
  image?: ImageInput;
  images?: ImageInput[];
  toolsDigest?: string;
  imageTokens?: number;
}
export function inputImages(input: TextInput) {
  const images = [...(input.image ? [input.image] : []), ...(input.images ?? [])];
  if (images.length > 8 || images.some(image => !image.base64 || image.base64.length > 2796204 ||
      !["image/png", "image/jpeg"].includes(image.mime))) throw Error("INVALID_SOURCE");
  return images;
}
export type CriticResult = { usage: number; verdict?: unknown; rejected?: string };
const usage = z.number().int().safe().nonnegative();
export const TextResultSchema = z.union([
  // Keep reading paid single-call checkpoints written by previous versions.
  z.object({ tool: AuthorToolSchema, usage }).strict(),
  z.object({ tools: z.array(AuthorToolSchema).min(1), usage }).strict(),
  z.object({ repair: z.enum(["INVALID_ARGUMENTS", "INVALID_TOOL", "NO_TOOL", "MAX_TOKENS", "INVALID_STREAM", "UNSAFE_PAYLOAD"]), usage }).strict(),
  z.object({ rejected: z.enum(["INVALID_ADAPTER", "PROVIDER_REQUEST_BLOCKED", "PROVIDER_REQUEST_REJECTED"]),
    status: z.number().int().min(400).max(499).optional(), usage: z.literal(0) }).strict(),
]);
export type TextResult = z.infer<typeof TextResultSchema>;

export class AmbiguousSubmission extends Error {
  constructor(readonly reason: "TRANSPORT" | "MISSING_USAGE" | "HTTP" | "RESPONSE_LIMIT", readonly status?: number) {
    super("RECONCILIATION_REQUIRED");
  }
}

export interface Operation {
  request: ModelRouteRequest;
  route: ModelRoute;
}
export interface MediaInput {
  tool: MediaTool;
  referenceDigest?: string;
}
export interface MediaSubmission {
  externalJobId: string;
}
export interface CloudAdapter {
  capabilities: ModelAdapterCapabilities;
  // Quotes run locally. They must never start paid work or expose credentials.
  estimate(request: ModelRouteRequest): number;
  text?(route: ModelRoute, input: TextInput, signal: AbortSignal): Promise<TextResult>;
  critic?(route: ModelRoute, input: TextInput, signal: AbortSignal): Promise<CriticResult>;
  submit?(operation: Operation, input: MediaInput, signal: AbortSignal): Promise<MediaSubmission>;
}

export const authorCapabilities: readonly Capability[] = Object.freeze(["text", "tools", "json", "streaming", "metering"]);
export function textCapabilities(vision: boolean): Capability[] {
  return vision ? [...authorCapabilities, "vision"] : [...authorCapabilities];
}
const mediaCapabilities = new Set<Capability>(["image", "model3d", "rig", "animation", "speech", "music", "sfx"]);
export class CloudRouter implements StudioModelRouter {
  readonly #adapters: CloudAdapter[] = [];

  constructor(adapters: readonly CloudAdapter[]) {
    for (const adapter of adapters) {
      const caps = ModelAdapterCapabilitiesSchema.parse(adapter.capabilities);
      if (caps.channel !== "cloud_api" || this.#find(caps, caps.billingUnit)) throw Error("INVALID_ADAPTER");
      this.#adapters.push({ capabilities: caps, estimate: adapter.estimate.bind(adapter),
        ...(adapter.text ? { text: adapter.text.bind(adapter) } : {}),
        ...(adapter.critic ? { critic: adapter.critic.bind(adapter) } : {}),
        ...(adapter.submit ? { submit: adapter.submit.bind(adapter) } : {}) });
    }
  }
  #find(key: Pick<ModelRoute, "provider" | "model">, unit: string) {
    return this.#adapters.find(a => a.capabilities.provider === key.provider && a.capabilities.model === key.model && a.capabilities.billingUnit === unit);
  }
  capabilities() {
    return this.#adapters.map(a => structuredClone(a.capabilities));
  }

  async resolve(raw: ModelRouteRequest, signal: AbortSignal, prior?: ModelRoute): Promise<ModelRoute> {
    signal.throwIfAborted();
    const request = ModelRouteRequestSchema.parse(raw);
    const choice = request.choice;
    const providers = choice.mode === "auto" ? choice.allowedProviders : [choice.provider];
    let overBudget = false;
    for (const provider of providers) {
      for (const adapter of this.#adapters) {
        const caps = adapter.capabilities;
        if (caps.provider !== provider || !caps.capabilities.includes("metering") ||
          (request.required.some(c => mediaCapabilities.has(c)) ? !adapter.submit : !adapter.text)) continue;
        const route = { operationId: request.operationId, requestDigest: request.requestDigest,
          provider, model: caps.model, effort: choice.effort, estimate: 0 };
        if (!acceptsCloudModelRoute(request, caps, route, prior)) continue;
        signal.throwIfAborted();
        route.estimate = prior?.estimate ?? adapter.estimate(structuredClone(request));
        ModelRouteSchema.parse(route);
        if (route.estimate > request.budget) { overBudget = true; continue; }
        return route;
      }
    }
    throw Error(overBudget ? "BUDGET_EXCEEDED" : "ROUTE_UNAVAILABLE");
  }

  #bound(op: Operation, input: TextInput | MediaInput, required: readonly Capability[]) {
    const request = ModelRouteRequestSchema.parse(op.request);
    const route = ModelRouteSchema.parse(op.route);
    const adapter = this.#find(route, request.billingUnit);
    if (!adapter || !acceptsCloudModelRoute(request, adapter.capabilities, route) ||
      digest(input) !== request.requestDigest || required.some(c => !request.required.includes(c)) ||
      (adapter.capabilities.requiresReferenceImage && !("referenceDigest" in input && input.referenceDigest))) {
      throw Error("OPERATION_CONFLICT");
    }
    return adapter;
  }

  // Invoke only after the control plane has fenced and persisted submission.
  async text(op: Operation, input: TextInput, signal: AbortSignal): Promise<TextResult> {
    const adapter = this.#bound(op, input, textCapabilities(inputImages(input).length > 0));
    if (!adapter.text) return { rejected: "INVALID_ADAPTER", usage: 0 };
    signal.throwIfAborted();
    try {
      const reply = await adapter.text(op.route, input, signal);
      const checked = TextResultSchema.safeParse(reply);
      if (checked.success) return checked.data;
      const metered = z.object({ usage }).safeParse(reply);
      if (metered.success) return { repair: "INVALID_TOOL", usage: metered.data.usage };
      throw new AmbiguousSubmission("MISSING_USAGE");
    } catch (error) {
      // Never forward vendor messages, partial output, request bodies or headers.
      if (error instanceof AmbiguousSubmission) throw error;
      throw new AmbiguousSubmission("TRANSPORT");
    }
  }

  async critic(op: Operation, input: TextInput, signal: AbortSignal): Promise<CriticResult> {
    const adapter = this.#bound(op, input, textCapabilities(true));
    if (!adapter.critic || inputImages(input).length !== 8) throw Error("ROUTE_UNAVAILABLE");
    signal.throwIfAborted();
    try {
      const reply = await adapter.critic(op.route, input, signal);
      if (!usage.safeParse(reply.usage).success) throw new AmbiguousSubmission("MISSING_USAGE");
      return reply;
    } catch (error) {
      throw error instanceof AmbiguousSubmission ? error : new AmbiguousSubmission("TRANSPORT");
    }
  }

  async submit(op: Operation, input: MediaInput, signal: AbortSignal): Promise<MediaSubmission> {
    const adapter = this.#bound(op, input, [input.tool.media.kind, "metering"]);
    if (!adapter.submit) throw Error("ROUTE_UNAVAILABLE");
    signal.throwIfAborted();
    try {
      const ack = await adapter.submit(op, input, signal);
      return { externalJobId: PlayIdSchema.parse(ack.externalJobId) };
    } catch {
      throw Error("RECONCILIATION_REQUIRED");
    }
  }
}
