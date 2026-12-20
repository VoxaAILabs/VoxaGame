export interface WebFeatures {
  readonly studio: boolean;
  readonly play: boolean;
}

export async function routeWebShell(root: HTMLElement, url: URL, flags: WebFeatures) {
  if (flags.play && (url.pathname === "/play" || /^\/play\/mount\/[a-z0-9]{12,32}$/.test(url.pathname))) {
    const { openPlay } = await import("./play/index.js");
    return openPlay(
      root,
      url,
      root.dataset?.sandbox
        ? {
            origins: { sandboxHostPattern: root.dataset.sandbox },
          }
        : {},
    );
  }
  if (flags.studio && url.pathname === "/create") {
    const { openCreate } = await import("./create/index.js");
    const { createCloudStudioTransport } = await import("@pressmake/studio-ui/runtime");
    const transport = createCloudStudioTransport({ baseOrigin: url.origin });
    const publications = new Map<string, string>();
    return openCreate(root, url, {
      transport,
      fetchRemixProvenance: transport.fetchRemixProvenance,
      async onPublish(input, signal) {
        const key = JSON.stringify(input);
        const commandId = publications.get(key) ?? crypto.randomUUID();
        publications.set(key, commandId);
        const response = await fetch("/api/v1/studio/publish", {
          method: "POST",
          credentials: "same-origin",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, commandId }),
        });
        if (!response.ok) throw Error("Managed publication requires a verified revision");
        const { data } = await response.json();
        return {
          releaseId: data.releaseId,
          revision: input.revision,
          shareUrl: new URL("/g/" + data.releaseId, url).href,
        };
      },
    });
  }
  root.textContent = "Unavailable";
  return 404;
}
