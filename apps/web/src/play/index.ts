export async function openPlay(root: HTMLElement, _url: URL): Promise<number> {
  root.textContent = "Play is unavailable";
  return 503;
}
