import { ControlEventsSchema } from "@pressmake/protocol";

// Installed before the game. Only observe physical transitions during a scoped host action.
// Keep the pointer stream separate from mouse compatibility events (which can be suppressed).
export const INSTALL_CONTROL_TRACE = `(() => {
  const now = performance.now.bind(performance);
  const append = Function.call.bind(Array.prototype.push);
  let events, zero, serial = 0, onDelivery;
  // Install before the game's own capture listeners. Otherwise a synchronous
  // handler's effect can leak into the supposedly pre-input comparison.
  for (const name of ["keydown", "touchstart", "pointerdown", "mousedown"]) {
    window.addEventListener(name, e => {
      if (onDelivery && e.isTrusted) {
        const fn = onDelivery;
        onDelivery = undefined;
        fn(e);
      }
    }, true);
  }
  function record(e) {
    if (!events || events.length >= 64 || !e.isTrusted || e.repeat ||
        (e.pointerType && e.pointerType !== "mouse") || (e.type === "pointermove" && e.button < 0)) return;
    const item = { type: e.type, atMs: now() - zero, locked: !!document.pointerLockElement };
    if (e.code) item.code = e.code;
    if (typeof e.button === "number") { item.button = e.button; item.buttons = e.buttons; }
    append(events, item);
  }
  for (const name of ["keydown","keyup","mousedown","mouseup","pointerdown","pointermove","pointerup","pointercancel"])
    window.addEventListener(name, record, true);
  window.addEventListener("blur", record);
  document.addEventListener("pointerlockchange", record);
  Object.defineProperty(window, "__pmControlTrace", { value: Object.freeze({
    onDelivery(fn) { onDelivery = fn; },
    start() { events = []; zero = now(); return ++serial; },
    elapsed() { return now() - zero; },
    finish(id) { if (id !== serial) return null; const result = events; events = undefined; return result; },
  }) });
})()`;

type Evaluate = (script: string) => Promise<unknown>;
export async function startControlTrace(evaluate: Evaluate) {
  const id = await evaluate("window.__pmControlTrace?.start()");
  return async () => {
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return [];
    const raw = await evaluate("window.__pmControlTrace?.finish(" + id + ")");
    return ControlEventsSchema.safeParse(raw).data ?? [];
  };
}
