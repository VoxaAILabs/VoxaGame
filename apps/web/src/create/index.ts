export async function openCreate(root: HTMLElement, _url: URL): Promise<number> {
  root.textContent = "Create is unavailable";
  return 503;
}
