import { z } from "zod";
import { PlayDigestSchema, PlayIdSchema as id } from "@pressmake/protocol/play";
import { StudioProviderSchema, StudioModelChoiceSchema, StudioModelIdSchema as model } from "@pressmake/protocol/studio";

export { StudioProviderSchema, StudioModelChoiceSchema };
const capability = z.enum([
  "text", "vision", "tools", "json", "streaming", "resume", "metering",
  "image", "model3d", "rig", "animation", "speech", "sfx", "music",
]);
const count = z.number().int().safe().nonnegative();
const selection = { provider: StudioProviderSchema, model, effort: id };
export const ModelAdapterCapabilitiesSchema = z.object({
  provider: StudioProviderSchema, model, efforts: z.array(id).min(1),
  channel: z.enum(["cloud_api", "desktop_cli", "desktop_acp"]),
  capabilities: z.array(capability).min(1), contextTokens: count,
  billingUnit: id, requiresReferenceImage: z.boolean(),
}).strict();
export type ModelAdapterCapabilities = z.infer<typeof ModelAdapterCapabilitiesSchema>;

export const ModelRouteRequestSchema = z.object({
  operationId: id, jobId: id, projectId: id, requestDigest: PlayDigestSchema,
  choice: StudioModelChoiceSchema,
  permittedProviders: z.array(StudioProviderSchema), allowExternalAssets: z.boolean(),
  required: z.array(capability).min(1), contextTokens: count, billingUnit: id, budget: count,
}).strict();
export type ModelRouteRequest = z.infer<typeof ModelRouteRequestSchema>;
export const ModelRouteSchema = z.object({
  ...selection, operationId: id, requestDigest: PlayDigestSchema, estimate: count,
}).strict();
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

// A retry must reuse the persisted binding. Unknown upstream outcomes require reconciliation.
export function acceptsCloudModelRoute(request: ModelRouteRequest, adapter: ModelAdapterCapabilities,
  route: ModelRoute, prior?: ModelRoute): boolean {
  const { choice } = request;
  return route.operationId === request.operationId && route.requestDigest === request.requestDigest
    && (!prior || (prior.operationId === route.operationId && prior.requestDigest === route.requestDigest
      && prior.model === route.model && prior.effort === route.effort && prior.provider === route.provider))
    && route.effort === choice.effort && adapter.efforts.includes(route.effort)
    && (choice.mode === "explicit" ? choice.provider === route.provider && choice.model === route.model
      : choice.allowedProviders.includes(route.provider))
    && request.permittedProviders.includes(route.provider) && adapter.channel === "cloud_api"
    && adapter.provider === route.provider && adapter.model === route.model
    && adapter.contextTokens >= request.contextTokens && adapter.billingUnit === request.billingUnit
    && route.estimate <= request.budget && request.required.every(c => adapter.capabilities.includes(c))
    && (request.allowExternalAssets || (!adapter.requiresReferenceImage && !request.required.some(c =>
      ["image", "model3d", "rig", "animation", "speech", "sfx", "music"].includes(c))));
}

export interface StudioModelRouter {
  capabilities(): readonly ModelAdapterCapabilities[];
  resolve(request: ModelRouteRequest, signal: AbortSignal): Promise<ModelRoute>;
}
