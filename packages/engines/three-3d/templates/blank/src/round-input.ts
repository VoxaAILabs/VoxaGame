interface RoundActions {
  enabled(): boolean;
  playing(): boolean;
  start(): void;
  move(dx: number, dz: number, source: "grab" | "drag" | "keyboard"): void;
  confirm(): void;
  restart(): void;
  syncMute(event: Event): void;
}

// Keep bindings independent of the scene. Pointer distances are in CSS pixels.
export function bindRoundInput(root: HTMLElement, actions: RoundActions) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const movement = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyW", "KeyA", "KeyS", "KeyD"]);
  const keys = new Set<string>();
  let pointer: { canvas: HTMLCanvasElement; id: number; x: number; y: number; dragging: boolean } | undefined;

  function clearPointer() {
    const held = pointer;
    pointer = undefined;
    if (held?.canvas.hasPointerCapture(held.id)) held.canvas.releasePointerCapture(held.id);
  }
  function clear() {
    keys.clear();
    clearPointer();
  }
  window.addEventListener("blur", clear, { signal });
  document.addEventListener("visibilitychange", clear, { signal });

  // The shell owns the HUD and M shortcut. Respect host input ownership and
  // forward local mute changes after the shell has updated its own button.
  root.addEventListener("click", event => {
    if (!actions.enabled()) event.stopPropagation();
  }, { capture: true, signal });
  root.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest("#btn-mute")) actions.syncMute(event);
  }, { signal });
  window.addEventListener("keydown", event => {
    if (event.code === "KeyM" && !actions.enabled()) event.stopImmediatePropagation();
  }, { capture: true, signal });
  window.addEventListener("keyup", event => keys.delete(event.code), { signal });
  window.addEventListener("keydown", event => {
    if (event.defaultPrevented || !actions.enabled()) return;
    const code = event.code;
    if (code === "KeyM" && !event.repeat) actions.syncMute(event);
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.target instanceof Element && event.target.closest("button, input, textarea, select, [contenteditable]")) return;
    if (!movement.has(code) && code !== "Space" && code !== "Enter" && code !== "KeyR") return;
    event.preventDefault();
    if (event.repeat) return;
    if (!actions.playing()) {
      if (code === "Space" || code === "Enter") actions.start();
    } else if (code === "Space") actions.confirm();
    else if (code === "KeyR") actions.restart();
    else if (movement.has(code)) keys.add(code);
  }, { signal });

  // Delegate to the root so a replacement canvas after backend recovery works too.
  root.addEventListener("pointerdown", event => {
    const canvas = event.target;
    if (!(canvas instanceof HTMLCanvasElement) || pointer || !event.isPrimary || event.button !== 0) return;
    if (!actions.enabled() || !actions.playing()) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = { canvas, id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
  }, { signal });
  function drag(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x;
    const dz = event.clientY - pointer.y;
    // Crossing the threshold permanently consumes this tap, even on a return trip.
    if ((!dx && !dz) || (!pointer.dragging && Math.hypot(dx, dz) < 8)) return;
    const source = pointer.dragging ? "drag" : "grab";
    pointer.dragging = true;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    actions.move(dx, dz, source);
  }
  root.addEventListener("pointermove", drag, { signal });
  root.addEventListener("pointerup", event => {
    if (pointer?.id !== event.pointerId) return;
    drag(event);
    const tap = !pointer.dragging;
    clearPointer();
    if (tap) actions.confirm();
  }, { signal });
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    root.addEventListener(type, event => {
      if (pointer?.id === event.pointerId) clearPointer();
    }, { signal });
  }

  return {
    clear,
    step(distance: number) {
      if (!keys.size) return;
      const down = (arrow: string, key: string) => Number(keys.has(arrow) || keys.has(key));
      const x = down("ArrowRight", "KeyD") - down("ArrowLeft", "KeyA");
      const z = down("ArrowDown", "KeyS") - down("ArrowUp", "KeyW");
      const length = Math.hypot(x, z);
      if (length) actions.move(distance * x / length, distance * z / length, "keyboard");
    },
    dispose() {
      clear();
      listeners.abort();
    },
  };
}
