import {
  acceptsCloudModelRoute,
  type ModelAdapterCapabilities,
  type ModelRoute,
  type ModelRouteRequest,
} from "@pressmake/cloud-contract";
import { STUDIO_TEXT_MODELS, studioTextProviders, StudioModelChoiceSchema, type StudioModelChoice } from "@pressmake/protocol/studio";

export type StudioProvider = Extract<StudioModelChoice, { mode: "explicit" }>["provider"];

export interface StudioModelPreset {
  readonly id: string;
  readonly label: string;
  readonly provider: StudioProvider | "auto";
  readonly model: string;
  readonly defaultEffort: string;
  readonly supportedEfforts: readonly string[];
  readonly summary: string;
  readonly choice: StudioModelChoice;
}

const summaries = {
  deepseek: "Fast reasoning for iterative gameplay edits.",
  gemini: "Multimodal design and scene iteration.",
  codex: "Code generation for mechanics and physics.",
  claude: "Narrative and systems design.",
};

export const STUDIO_MODEL_PRESETS: readonly StudioModelPreset[] = Object.freeze([
  {
    id: "auto",
    label: "Auto Route",
    provider: "auto",
    model: "auto",
    defaultEffort: "high",
    supportedEfforts: [...new Set(STUDIO_TEXT_MODELS.flatMap(entry => Object.keys(entry.efforts)))],
    summary: "Choose from available cloud models.",
    choice: { mode: "auto", effort: "high", allowedProviders: studioTextProviders() },
  },
  ...STUDIO_TEXT_MODELS.map(({ provider, model, label, defaultEffort, efforts }): StudioModelPreset => ({
    id: provider, label, provider, model, defaultEffort, supportedEfforts: Object.keys(efforts),
    summary: summaries[provider],
    choice: { mode: "explicit", provider, model, effort: defaultEffort },
  })),
]);

export const DEFAULT_STUDIO_MODEL_CHOICE: StudioModelChoice = STUDIO_MODEL_PRESETS[0]!.choice;

export type ModelChoiceValidationResult =
  | { readonly ok: true; readonly choice: StudioModelChoice; readonly pinned: boolean }
  | {
      readonly ok: false;
      readonly code: "ROUTE_UNAVAILABLE" | "INVALID_MODEL_CHOICE";
      readonly reason: string;
    };

export function describeModelChoice(choice: StudioModelChoice): {
  readonly title: string;
  readonly detail: string;
  readonly pinned: boolean;
} {
  if (choice.mode === "auto") {
    return {
      title: "Auto Route",
      detail: `${choice.effort} effort`,
      pinned: false,
    };
  }
  const preset = STUDIO_MODEL_PRESETS.find(
    (entry) => entry.provider === choice.provider && entry.model === choice.model,
  );
  const title = preset?.label ?? `${choice.provider} / ${choice.model}`;
  return {
    title,
    detail: `${choice.model} · ${choice.effort}`,
    pinned: true,
  };
}

/**
 * Enforces user-pinned model choices without silent downgrade.
 * When `adapters` are provided, verifies that an explicit selection matches an available
 * adapter with the exact provider, model, and effort rather than falling back.
 */
export function validateModelChoiceSelection(
  rawChoice: StudioModelChoice,
  options?: {
    readonly adapters?: readonly ModelAdapterCapabilities[];
    readonly permittedProviders?: readonly StudioProvider[];
    readonly requireCloudChannel?: boolean;
  },
): ModelChoiceValidationResult {
  const parsed = StudioModelChoiceSchema.safeParse(rawChoice);
  if (!parsed.success) {
    return { ok: false, code: "INVALID_MODEL_CHOICE", reason: "Model selection does not match studio contract" };
  }
  const choice = parsed.data;
  const permitted = options?.permittedProviders;
  const adapters = options?.adapters;
  const requireCloud = options?.requireCloudChannel ?? true;

  if (choice.mode === "explicit") {
    if (permitted && !permitted.includes(choice.provider)) {
      return {
        ok: false,
        code: "ROUTE_UNAVAILABLE",
        reason: `Pinned provider "${choice.provider}" is not permitted; refusing silent downgrade`,
      };
    }
    if (adapters) {
      const matched = adapters.find(
        (adapter) =>
          adapter.provider === choice.provider &&
          adapter.model === choice.model &&
          (!requireCloud || adapter.channel === "cloud_api") &&
          adapter.efforts.includes(choice.effort),
      );
      if (!matched) {
        return {
          ok: false,
          code: "ROUTE_UNAVAILABLE",
          reason: `Pinned model "${choice.provider}/${choice.model}" (${choice.effort}) is unavailable; refusing silent downgrade`,
        };
      }
    }
    return { ok: true, choice, pinned: true };
  }

  const allowed = permitted
    ? choice.allowedProviders.filter((provider) => permitted.includes(provider))
    : [...choice.allowedProviders];
  if (allowed.length === 0) {
    return {
      ok: false,
      code: "ROUTE_UNAVAILABLE",
      reason: "No allowed providers are currently permitted for auto routing",
    };
  }
  if (adapters) {
    const anyAvailable = adapters.some(
      (adapter) =>
        allowed.includes(adapter.provider) &&
        (!requireCloud || adapter.channel === "cloud_api") &&
        adapter.efforts.includes(choice.effort),
    );
    if (!anyAvailable) {
      return {
        ok: false,
        code: "ROUTE_UNAVAILABLE",
        reason: `No permitted provider supports auto route at effort "${choice.effort}"`,
      };
    }
  }
  return { ok: true, choice: { ...choice, allowedProviders: allowed }, pinned: false };
}

export function verifyResolvedModelRoute(
  request: ModelRouteRequest,
  adapter: ModelAdapterCapabilities,
  route: ModelRoute,
  prior?: ModelRoute,
): boolean {
  return acceptsCloudModelRoute(request, adapter, route, prior);
}
