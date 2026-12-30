import { RemixProvenanceSchema } from "@pressmake/cloud-contract";
import type { CloudStudioTransport, RemixProvenanceInfo, StudioTransport } from "@pressmake/studio-ui/runtime";
import { node } from "./elements.js";
import { createCreateTranslator, type StudioLocale } from "./i18n.js";
import type { OpenCreateOptions } from "./index.js";
import { CREATE_STUDIO_CSS } from "./styles.js";
import { resolveFallbackRemixProvenance } from "./templates.js";

type ReadSource = CloudStudioTransport["fetchRemixProvenance"];
interface Lookup {
  root: HTMLElement;
  doc: Document;
  url: URL;
  locale: () => StudioLocale;
  releaseId: string | null;
  transport: StudioTransport & { fetchRemixProvenance?: ReadSource };
  options: OpenCreateOptions;
}

// The transport turns coreAction into a contextual prompt. Check the remaining
// contract fields even for injected readers that bypass the wire decoder.
const sourceSchema = RemixProvenanceSchema.omit({ coreAction: true }).strip();

async function readSource({ options, doc, transport, releaseId }: Lookup) {
  if (!releaseId) return null;
  const read = options.fetchRemixProvenance ??
    (typeof transport.fetchRemixProvenance === "function" ? transport.fetchRemixProvenance.bind(transport) : null);
  if (!read) {
    // Only offline test transports without a reader may use fixture grants.
    return options.transport && !("fetchRemixProvenance" in transport)
      ? { info: resolveFallbackRemixProvenance(releaseId) } : null;
  }
  const request = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal;
  const leave = () => request.abort();
  doc.defaultView?.addEventListener("pagehide", leave);
  const timeout = new DOMException("Remix lookup timed out", "TimeoutError");
  const timer = setTimeout(() => request.abort(timeout), 8_000);
  // One deadline covers headers and body, even when the adapter ignores abort.
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const info = await Promise.race([cancelled, read(releaseId, signal)]);
    signal.throwIfAborted();
    return { info };
  } catch (error) {
    if (signal.aborted) return signal.reason === timeout ? "retry" : "cancelled";
    if (error && typeof error === "object" && "status" in error &&
        (error.status === 403 || error.status === 404 || error.status === 410)) return null;
    return "retry";
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    doc.defaultView?.removeEventListener("pagehide", leave);
  }
}

export async function lookupRemix(input: Lookup): Promise<RemixProvenanceInfo | null> {
  const { root, doc, url, locale, releaseId, options } = input;
  if (doc.head && !doc.head.querySelector('style[data-voxa-create-style="1"]')) {
    const style = node(doc, "style", "", CREATE_STUDIO_CSS);
    style.setAttribute("data-voxa-create-style", "1");
    doc.head.appendChild(style);
  }
  const shell = node(doc, "section", "vs-shell");
  const box = shell.appendChild(node(doc, "div", "vs-empty"));
  const status = box.appendChild(node(doc, "p", "vs-stage-question"));
  const link = node(doc, "a", "vs-primary");
  const retryUrl = new URL(url);
  let message: "remix.checking" | "remix.checkFailed" | "remix.unavailable" = "remix.checking";
  function render() {
    const { t } = createCreateTranslator(locale(), options.localeOverrides);
    status.textContent = t(message);
    if (message === "remix.checking") return;
    const retry = message === "remix.checkFailed";
    link.textContent = t(retry ? "home.retry" : "nav.playFeed");
    link.setAttribute("href", retry ? retryUrl.pathname + retryUrl.search : options.playFeedHref ?? "/play");
  }
  const onLanguage = () => {
    retryUrl.searchParams.set("lang", locale().slice(0, 2));
    render();
  };
  status.setAttribute("role", "status");
  render();
  root.textContent = "";
  root.appendChild(shell);
  // The router owns the status screen until it navigates or the workbench takes over.
  const win = doc.defaultView;
  if (options.signal) win?.addEventListener("vg-locale", onLanguage, { signal: options.signal });

  const result = await readSource(input);
  if (options.signal?.aborted || result === "cancelled") {
    win?.removeEventListener("vg-locale", onLanguage);
    shell.parentNode?.removeChild(shell);
    return null;
  }
  const info = result === "retry" ? null : result?.info;
  if (info && info.releaseId === releaseId && info.allowed && info.editableSnapshot &&
      sourceSchema.safeParse(info).success && typeof info.contextualPromptStarter === "string") {
    win?.removeEventListener("vg-locale", onLanguage);
    return info;
  }

  message = result === "retry" ? "remix.checkFailed" : "remix.unavailable";
  render();
  box.appendChild(link);
  return null;
}
