interface RoundActions {
  enabled(): boolean;
  playing(): boolean;
  start(): void;
  move(dx: number, dy: number, source: "grab" | "drag" | "keyboard"): void;
  confirm(): void;
  restart(): void;
}

// Replace these bindings without changing the scene's rules or reset logic.
export function bindRoundInput(canvas: HTMLCanvasElement, actions: RoundActions) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const movement = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyW", "KeyA", "KeyS", "KeyD"]);
  const keys = new Set<string>();
  let pointer: { id: number; x: number; y: number; dragging: boolean } | undefined;
  canvas.style.touchAction = "none";

  const button = (name: string, position: string, action: () => void) => {
    const element = document.createElement("button");
    element.type = "button";
    element.id = "btn-" + name.toLowerCase();
    element.textContent = name;
    element.style.cssText = `position:absolute;z-index:1;min-height:44px;padding:0 20px;
      border:0;border-radius:10px;background:#38bdf8;color:#0d1117;font:600 16px system-ui;${position}`;
    element.addEventListener("click", () => {
      element.blur();
      if (actions.enabled()) action();
    }, { signal });
    canvas.parentElement!.append(element);
    return element;
  };
  const start = button("Start", "left:50%;top:calc(50% + min(8vw, 14vh));transform:translateX(-50%)", actions.start);
  const top = "top:calc(12px + env(safe-area-inset-top));";
  const restart = button("Restart", top + "right:calc(12px + env(safe-area-inset-right))", actions.restart);
  const score = document.createElement("output");
  score.style.cssText = top + "position:absolute;left:calc(16px + env(safe-area-inset-left));font:600 16px/44px system-ui;pointer-events:none";
  canvas.parentElement!.append(score);

  function clearPointer() {
    if (pointer && canvas.hasPointerCapture(pointer.id)) canvas.releasePointerCapture(pointer.id);
    pointer = undefined;
  }
  function clear() {
    keys.clear();
    clearPointer();
  }
  window.addEventListener("blur", clear, { signal });
  window.addEventListener("keyup", event => keys.delete(event.code), { signal });
  window.addEventListener("keydown", event => {
    if (event.ctrlKey || event.altKey || event.metaKey || !actions.enabled()) return;
    const code = event.code;
    if (!movement.has(code) && code !== "Space" && code !== "Enter" && code !== "KeyR") return;
    if (event.target === restart && (code === "Space" || code === "Enter")) return;
    event.preventDefault();
    if (event.repeat) return;
    if (!actions.playing()) {
      if (code === "Space" || code === "Enter") actions.start();
    } else if (code === "Space") actions.confirm();
    else if (code === "KeyR") actions.restart();
    else if (movement.has(code)) keys.add(code);
  }, { signal });

  canvas.addEventListener("pointerdown", event => {
    if (pointer || !event.isPrimary || event.button !== 0 || !actions.enabled() || !actions.playing()) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
  }, { signal });
  function drag(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    // Classify in CSS pixels. Once a drag begins even returning to the origin cannot confirm.
    if ((!dx && !dy) || (!pointer.dragging && Math.hypot(dx, dy) < 8)) return;
    const source = pointer.dragging ? "drag" : "grab";
    pointer.dragging = true;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    const rect = canvas.getBoundingClientRect();
    if (rect.width && rect.height) actions.move(dx * canvas.width / rect.width, dy * canvas.height / rect.height, source);
  }
  canvas.addEventListener("pointermove", drag, { signal });
  canvas.addEventListener("pointerup", event => {
    if (pointer?.id !== event.pointerId) return;
    drag(event);
    const tap = !pointer.dragging;
    clearPointer();
    if (tap) actions.confirm();
  }, { signal });
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    canvas.addEventListener(type, event => {
      if (pointer?.id === event.pointerId) clearPointer();
    }, { signal });
  }

  return {
    clear,
    step(distance: number) {
      if (!keys.size) return;
      const down = (arrow: string, key: string) => Number(keys.has(arrow) || keys.has(key));
      const x = down("ArrowRight", "KeyD") - down("ArrowLeft", "KeyA");
      const y = down("ArrowDown", "KeyS") - down("ArrowUp", "KeyW");
      const length = Math.hypot(x, y);
      if (length) actions.move(distance * x / length, distance * y / length, "keyboard");
    },
    render(points: number) {
      start.hidden = actions.playing();
      restart.hidden = !start.hidden;
      score.hidden = !start.hidden;
      score.textContent = "Score " + points;
    },
    dispose() {
      clear();
      listeners.abort();
      start.remove();
      restart.remove();
      score.remove();
    },
  };
}
