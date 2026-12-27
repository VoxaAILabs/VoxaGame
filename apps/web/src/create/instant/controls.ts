import type { Action, Sample } from "./catalog.js";

export interface Stage {
  retry(value: number): void;
  restart(): void;
  pause(hidden: boolean): void;
  dispose(): void;
  sound?(enabled: boolean): void;
}
export interface SceneBindings {
  node: HTMLElement;
  sample: Sample;
  initial: number;
  controls: ReturnType<typeof bindControls>;
  signal: AbortSignal;
  recorded: () => void;
  playback: (source: "example" | "player" | null) => void;
  feedback: (description: string) => void;
  stats: (description: string) => void;
}

export function bindControls(
  area: HTMLElement, sample: Sample, signal: AbortSignal, restart: () => void, onPress: () => void,
) {
  const doc = area.ownerDocument;
  const win = doc.defaultView!;
  const held = new Map<string | number, Action>();
  const taps = new Set<Action>();
  const up = sample.id === "pixel-dash" ? "jump" : "go";
  const bindings: Record<string, Action> = {
    KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right",
    KeyW: up, ArrowUp: up, Space: up, KeyS: "back", ArrowDown: "back",
    ShiftLeft: "dash", ShiftRight: "dash",
  };
  function press(key: string | number, action: Action) {
    held.set(key, action);
    taps.add(action);
    onPress();
  }
  function clear() {
    held.clear();
    taps.clear();
  }
  win.addEventListener("keydown", event => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.defaultPrevented ||
      (event.target as Element | null)?.closest?.("input,textarea,select,[contenteditable=true],dialog") ||
      (event.code === "Space" && (event.target as Element | null)?.closest?.("button,a"))) return;
    if (event.code === "KeyR") { if (!event.repeat) restart(); return; }
    const action = bindings[event.code];
    if (!action || (action === "dash" && up !== "jump")) return;
    event.preventDefault();
    if (!event.repeat) press(event.code, action);
  }, { signal });
  win.addEventListener("keyup", event => held.delete(event.code), { signal });
  win.addEventListener("blur", clear, { signal });
  for (const [action, glyph, zh, en] of sample.actions) {
    const key = doc.createElement("button");
    key.type = "button";
    key.dataset.control = action;
    const label = sample.text([zh, en]);
    key.textContent = glyph || label;
    key.setAttribute("aria-label", label);
    key.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      key.setPointerCapture(event.pointerId);
      press(event.pointerId, action);
    }, { signal });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      key.addEventListener(type, event => held.delete(event.pointerId), { signal });
    }
    key.addEventListener("click", event => {
      if (event.detail === 0) { taps.add(action); onPress(); }
    }, { signal });
    area.appendChild(key);
  }
  return {
    clear,
    read() {
      const down = new Set([...held.values(), ...taps]);
      const dash = taps.has("dash");
      taps.clear();
      return { left: down.has("left"), right: down.has("right"), jump: down.has("jump"),
        // Only a direction key aims a dash upwards. Space and the jump pad
        // jump without changing aim, just as in the desktop game.
        up: up === "go" ? down.has("go") : held.has("KeyW") || held.has("ArrowUp"),
        down: down.has("back"), dash };
    },
  };
}
