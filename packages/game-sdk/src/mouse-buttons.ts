/**
 * Observe mouse presses that begin on a gameplay surface, including chord
 * transitions reported as pointermove. Leave touch, menus, pointer lock,
 * default prevention and capture ownership to the game.
 */
export function bindMouseButtons(
  surface: HTMLElement,
  change: (buttons: number, pressed: number, released: number, event?: PointerEvent) => void,
) {
  const doc = surface.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error("Mouse controls need a live document");
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  let active: number | undefined;
  let held = 0;

  function update(buttons: number, event?: PointerEvent) {
    const previous = held;
    held = buttons;
    if (!held) active = undefined;
    if (previous !== held) change(held, held & ~previous, previous & ~held, event);
  }
  function clear() { update(0); }
  function handle(event: PointerEvent) {
    if (event.pointerType !== "mouse") return;
    if (event.type === "pointerdown" &&
        (doc.pointerLockElement === surface || event.composedPath().includes(surface))) {
      active = event.pointerId;
    }
    if (active === event.pointerId) update(event.buttons, event);
  }
  win.addEventListener("pointerdown", handle, options);
  win.addEventListener("pointermove", handle, options);
  win.addEventListener("pointerup", handle, options);
  win.addEventListener("pointercancel", e => { if (active === e.pointerId) clear(); }, options);
  win.addEventListener("blur", clear, { signal: controller.signal });
  doc.addEventListener("visibilitychange", () => { if (doc.hidden) clear(); }, options);
  doc.addEventListener("pointerlockchange", () => { if (!doc.pointerLockElement) clear(); }, options);
  return {
    clear,
    dispose() { controller.abort(); clear(); },
  };
}
