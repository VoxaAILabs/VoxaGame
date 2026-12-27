import { parseCreatePath } from "@pressmake/cloud-contract";
import type { CreateWorkbenchHandle } from "./create/workbench-view.js";

export interface WebFeatures {
  readonly studio: boolean;
  readonly play: boolean;
}

const unavailable = { "zh-CN": "暂不可用", "en-US": "Unavailable" };
const routes = new WeakMap<HTMLElement, () => void>();
export async function routeWebShell(root: HTMLElement, url: URL, flags: WebFeatures): Promise<number> {
  routes.get(root)?.();
  const win = root.ownerDocument?.defaultView;
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let handle: Pick<CreateWorkbenchHandle, "dispose"> | undefined;
  const dispose = () => {
    lifecycle.abort();
    handle?.dispose();
    routes.delete(root);
  };
  routes.set(root, dispose);
  if (flags.play && (url.pathname === "/play" || /^\/play\/mount\/[a-z0-9]{12,32}$/.test(url.pathname))) {
    const { openPlay, teardownPreviousSession } = await import("./play/index.js");
    if (signal.aborted) return 404;
    signal.addEventListener("abort", () => teardownPreviousSession(root));
    return openPlay(
      root,
      url,
      root.dataset?.sandbox ? { origins: { sandboxHostPattern: root.dataset.sandbox } } : {},
    );
  }
  const route = flags.studio && parseCreatePath(url.pathname);
  if (route && route.kind !== "preview") {
    if (signal.aborted) return 404;
    function navigate(href: string, created = false) {
      if (!win || signal.aborted) return;
      const next = new URL(href, url);
      const path = parseCreatePath(next.pathname);
      if (next.origin !== url.origin || !path || path.kind === "preview") {
        win.location.assign(href);
        return;
      }
      win.history.pushState(null, "", next);
      if (!created) void routeWebShell(root, next, flags);
    }
    win?.addEventListener("popstate", () => void routeWebShell(root, new URL(win.location.href), flags), {
      signal,
    });
    win?.addEventListener(
      "pagehide",
      () => {
        handle?.dispose();
      },
      { signal },
    );
    win?.addEventListener(
      "pageshow",
      (ev) => {
        if (ev.persisted) void routeWebShell(root, new URL(win.location.href), flags);
      },
      { signal },
    );
    root.ownerDocument?.querySelector?.('.vg-tabs a[href="/create"]')?.addEventListener(
      "click",
      (ev) => {
        const click = ev as MouseEvent;
        if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey || click.button) return;
        ev.preventDefault();
        navigate("/create");
      },
      { signal },
    );
    if (win && url.pathname === "/create" && url.searchParams.has("play")) {
      const { readSample } = await import("./create/instant/catalog.js");
      const pick = readSample(url, root.ownerDocument.documentElement.lang === "zh-CN" ? "zh-CN" : "en-US");
      if (pick) {
        const { openSample } = await import("./create/instant/view.js");
        if (signal.aborted) return 404;
        handle = { dispose: openSample(root, url, pick, signal, navigate) };
        return 200;
      }
    }
    const { openCreate } = await import("./create/index.js");
    if (signal.aborted) return 404;
    return openCreate(root, url, {
      signal,
      onNavigate: navigate,
      onCreated: (id) => navigate("/create/" + id, true),
      onMounted: (next) => {
        if (signal.aborted) next.dispose();
        else handle = next;
      },
      onAccessLost: () => {
        if (!win || signal.aborted) return;
        win.history.replaceState(null, "", "/create");
        void routeWebShell(root, new URL("/create", url), flags);
      },
    });
  }
  root.textContent = unavailable[root.ownerDocument?.documentElement?.lang === "zh-CN" ? "zh-CN" : "en-US"];
  return 404;
}
