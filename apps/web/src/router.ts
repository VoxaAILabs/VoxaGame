export interface WebFeatures {
  readonly studio: boolean;
  readonly play: boolean;
}

export async function routeWebShell(root: HTMLElement, url: URL, flags: WebFeatures) {
  root.textContent = "Unavailable";
  if (flags.play && (url.pathname === "/play" || /^\/play\/mount\/[a-z0-9]{12,32}$/.test(url.pathname))) {
    const { openPlay } = await import("./play/index.js");
    return openPlay(root, url);
  }
  if (flags.studio && url.pathname === "/create") {
    const { openCreate } = await import("./create/index.js");
    return openCreate(root, url);
  }
  return 404;
}
