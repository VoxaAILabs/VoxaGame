import { parseCreatePath } from "@pressmake/cloud-contract";
import {
  createCloudStudioTransport,
  createStudioRuntime,
  type CloudStudioTransport,
  type RemixProvenanceInfo,
  type StudioPublishInput,
  type StudioPublishResult,
  type StudioRuntimeController,
  type StudioTransport,
} from "@pressmake/studio-ui/runtime";
import { studioTextProviders } from "@pressmake/protocol/studio";
import { PlayReleaseIdSchema } from "@pressmake/protocol/play";
import { resolveCreateLocale, type CreateMessageBundle, type StudioLocale } from "./i18n.js";
import {
  OFFICIAL_STUDIO_TEMPLATES,
  resolveFallbackRemixProvenance,
  type OfficialStudioTemplate,
} from "./templates.js";
import { mountCreateWorkbench, type CreateWorkbenchHandle } from "./workbench-view.js";
import { suggestedEdit } from "./instant/catalog.js";

export * from "./i18n.js";
export * from "./styles.js";
export * from "./templates.js";
export * from "./workbench-view.js";

export interface ParsedCreateRoute {
  readonly remixReleaseId: string | null;
  readonly templateId: string | null;
  readonly prompt: string | null;
  readonly locale: StudioLocale;
}

export interface OpenCreateOptions {
  readonly transport?: StudioTransport;
  readonly signal?: AbortSignal;
  readonly onCreated?: (projectId: string) => void;
  readonly onAccessLost?: () => void;
  readonly document?: Document;
  readonly locale?: StudioLocale;
  readonly localeOverrides?: Readonly<Partial<Record<StudioLocale, CreateMessageBundle>>>;
  readonly templates?: readonly OfficialStudioTemplate[];
  readonly playFeedHref?: string;
  readonly fetchRemixProvenance?: (releaseId: string, signal: AbortSignal) => Promise<RemixProvenanceInfo | null>;
  readonly onPublish?: (input: StudioPublishInput, signal: AbortSignal) => Promise<StudioPublishResult>;
  readonly onMounted?: (handle: CreateWorkbenchHandle) => void;
  readonly onNavigate?: (href: string) => void;
}

export function parseCreateRoute(url: URL, documentLang?: string | null): ParsedCreateRoute {
  const home = url.pathname === "/create";
  const rawRemix = url.searchParams.get("remix")?.trim() ?? "";
  const remixParsed = PlayReleaseIdSchema.safeParse(rawRemix);
  const templateId = url.searchParams.get("template")?.trim() || null;
  const prompt = url.searchParams.get("prompt")?.trim() || null;
  const locale = resolveCreateLocale({
    url,
    ...(documentLang !== undefined ? { documentLang } : {}),
    ...(typeof document !== "undefined" ? { cookie: document.cookie } : {}),
  });
  return {
    remixReleaseId: home && remixParsed.success ? remixParsed.data : null,
    templateId: home ? templateId : null,
    prompt: home ? prompt : null,
    locale,
  };
}

function resolveMountDocument(root: HTMLElement, explicitDoc?: Document): Document | null {
  if (explicitDoc && typeof explicitDoc.createElement === "function") return explicitDoc;
  if (root && root.ownerDocument && typeof root.ownerDocument.createElement === "function") {
    return root.ownerDocument;
  }
  if (typeof globalThis.document !== "undefined" && typeof globalThis.document.createElement === "function") {
    return globalThis.document;
  }
  return null;
}

function isMountableContainer(root: HTMLElement | null | undefined, doc: Document | null): boolean {
  return Boolean(
    doc &&
    root &&
    typeof (root as Partial<HTMLElement>).appendChild === "function" &&
    typeof (root as Partial<HTMLElement>).removeChild === "function",
  );
}

/**
 * Primary entrypoint called by `apps/web/src/router.ts` for `/create` and `/create?remix=<releaseId>`.
 *
 * - Fails closed with `503` when no mountable browser DOM is available.
 * - On `/create?remix=<releaseId>`, performs ONLY a read-only GET provenance lookup (zero side effects,
 *   zero `fork` POST, zero charges) and displays the Remix banner until the creator explicitly clicks.
 */
export async function openCreate(root: HTMLElement, url: URL, options: OpenCreateOptions = {}): Promise<number> {
  const doc = resolveMountDocument(root, options.document);
  if (!isMountableContainer(root, doc)) {
    root.textContent = "Create is unavailable";
    return 503;
  }

  const path = parseCreatePath(url.pathname);
  if (!path || path.kind === "preview") return 404;
  const route = parseCreateRoute(url, options.locale ?? doc?.documentElement?.lang ?? null);
  const transport: StudioTransport =
    options.transport ??
    createCloudStudioTransport({
      baseOrigin: url.origin,
    });

  // Only the Worker-rendered shell can opt in. Never infer the policy from a grant URL.
  const previewDomain = root.getAttribute("data-preview-domain");
  const sandboxHostPattern = root.getAttribute("data-sandbox");
  const previewPolicy = previewDomain
    ? {
        previewDomain,
        hostPrefix: root.getAttribute("data-preview-host-prefix") ?? "d",
        allowSameSite: root.getAttribute("data-preview-same-site") === "1",
      }
    : undefined;
  const providerSetting = root.getAttribute("data-studio-providers");
  const permittedProviders = providerSetting === null ? undefined : studioTextProviders(providerSetting);
  if (permittedProviders?.length === 0) {
    root.setAttribute("data-models-unavailable", "1");
  }
  const runtime: StudioRuntimeController = createStudioRuntime({
    transport,
    workspace: true,
    ...(permittedProviders?.length
      ? {
          permittedProviders,
          initialModelChoice: { mode: "auto", effort: "high", allowedProviders: permittedProviders },
        }
      : {}),
    ...(previewPolicy ? { previewPolicy } : {}),
    ...(sandboxHostPattern ? { originConfig: { portalOrigin: url.origin, sandboxHostPattern } } : {}),
    ...(options.onPublish ? { onPublish: options.onPublish } : {}),
  });

  if (route.remixReleaseId) {
    // Strictly read-only GET lookup: never invokes POST /forks or charges credits on GET /create?remix=...
    const lookupSignal = options.signal ?? new AbortController().signal;
    let provenance: RemixProvenanceInfo | null = null;
    try {
      if (options.fetchRemixProvenance) {
        provenance = await options.fetchRemixProvenance(route.remixReleaseId, lookupSignal);
      } else if (
        "fetchRemixProvenance" in transport &&
        typeof (transport as CloudStudioTransport).fetchRemixProvenance === "function"
      ) {
        provenance = await (transport as CloudStudioTransport)
          .fetchRemixProvenance(route.remixReleaseId, lookupSignal)
          .catch(() => null);
      }
    } catch {
      provenance = null;
    }
    if (!provenance && !options.fetchRemixProvenance) {
      provenance = resolveFallbackRemixProvenance(route.remixReleaseId);
    }
    if (provenance) {
      runtime.prepareRemix(provenance);
    }
  }

  if (options.signal?.aborted) {
    runtime.dispose();
    return 404;
  }
  const query = new URLSearchParams();
  if (route.templateId && OFFICIAL_STUDIO_TEMPLATES.some((t) => t.templateId === route.templateId))
    query.set("template", route.templateId);
  if (route.remixReleaseId) query.set("remix", route.remixReleaseId);
  const loginTo = url.pathname + (query.size ? "?" + query : "");
  const initialPrompt = route.prompt ?? suggestedEdit(url, route.locale);
  const handle = mountCreateWorkbench({
    ...(path.kind === "project" ? { projectId: path.projectId } : {}),
    ...(route.templateId ? { templateId: route.templateId } : {}),
    ...(route.remixReleaseId || (path.kind === "create" && url.searchParams.has("remix"))
      ? { remixReleaseId: route.remixReleaseId ?? "invalid" } : {}),
    loginTo,
    ...(options.onCreated ? { onCreated: options.onCreated } : {}),
    ...(options.onAccessLost ? { onAccessLost: options.onAccessLost } : {}),
    root,
    runtime,
    usePreviewMount: previewPolicy?.allowSameSite === true,
    document: doc!,
    locale:
      options.locale ??
      (doc?.getElementById?.("vg-context") &&
      (doc.documentElement.lang === "zh-CN" || doc.documentElement.lang === "en-US")
        ? doc.documentElement.lang
        : route.locale),
    ...(options.localeOverrides ? { localeOverrides: options.localeOverrides } : {}),
    templates: options.templates ?? OFFICIAL_STUDIO_TEMPLATES,
    ...(options.playFeedHref ? { playFeedHref: options.playFeedHref } : {}),
    ...(initialPrompt ? { initialPrompt } : {}),
    ...(options.onNavigate ? { onNavigate: options.onNavigate } : {}),
  });

  options.signal?.addEventListener("abort", handle.dispose, { once: true });
  options.onMounted?.(handle);
  return 200;
}
