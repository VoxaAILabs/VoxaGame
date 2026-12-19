import { interactiveInputDuration, type InteractiveInput } from "@pressmake/protocol";
import { HeldControls } from "./browser-keys.js";
import type { PlaySessionPage, PlaySessionPoint } from "./play-session.js";

type SampleRequest = NonNullable<InteractiveInput["samples"]>[number];

// MouseEvent.button indices differ from MouseEvent.buttons bit positions.
export const mouseButtons = {
  MouseLeft: { button: "left", index: 0, mask: 1 },
  MouseRight: { button: "right", index: 2, mask: 2 },
  MouseMiddle: { button: "middle", index: 1, mask: 4 },
} as const;
export function mouseButton(code: string) {
  return Object.hasOwn(mouseButtons, code) ? mouseButtons[code as keyof typeof mouseButtons] : undefined;
}
export function pointerCommand(point: PlaySessionPoint, event: "down" | "move" | "up", touch: boolean,
  button: "left" | "right" | "middle" = "left", buttons = event === "up" ? 0 : 1, modifiers = 0) {
  return touch ? {
    method: "Input.dispatchTouchEvent" as const,
    params: {
      type: ({ down: "touchStart", move: "touchMove", up: "touchEnd" } as const)[event],
      touchPoints: event === "up" ? [] : [{ ...point, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
    },
  } : {
    method: "Input.dispatchMouseEvent" as const,
    params: {
      type: ({ down: "mousePressed", move: "mouseMoved", up: "mouseReleased" } as const)[event],
      ...point, button, buttons, modifiers, clickCount: 1,
    },
  };
}

export function createInputScope(page: Pick<PlaySessionPage, "key" | "pointer">, touch: boolean, outerSignal: AbortSignal) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, outerSignal]);
  let mouse: PlaySessionPoint | undefined;
  let buttons = 0;
  const keys = new HeldControls(async (code, down, modifiers) => {
    const button = mouseButton(code);
    if (!button) return page.key(code, down, modifiers);
    if (!mouse || !page.pointer) throw Error("Mouse chord requires a desktop point");
    buttons = down ? buttons | button.mask : buttons & ~button.mask;
    await page.pointer(pointerCommand(mouse, down ? "down" : "up", false, button.button, buttons, modifiers));
  });
  let point: PlaySessionPoint | undefined;
  let releasing: Promise<void> | undefined;
  let releaseFailed = false;
  const release = (codes?: string[]) => {
    if (releasing) return releasing;
    const pending = point ? page.pointer!(pointerCommand(point, "up", touch)) : keys.release(codes);
    point = undefined;
    releasing = pending.then(() => {}, error => {
      releaseFailed = true;
      throw error;
    }).finally(() => { releasing = undefined; });
    return releasing;
  };
  const finish = async () => {
    try {
      // A close can interrupt a partial key-up group.
      await releasing;
    } finally {
      await release();
    }
  };
  return {
    keys, signal, release, finish,
    get releaseFailed() { return releaseFailed; },
    get point() { return mouse ? { ...mouse, buttons } : point; },
    aim(at: PlaySessionPoint) {
      if (touch || !page.pointer) throw Error("Mouse chord requires a desktop pointer");
      mouse = at;
    },
    async cancel() {
      cancel.abort();
      await finish();
    },
    async move(to: PlaySessionPoint) {
      signal.throwIfAborted();
      const command = pointerCommand(to, point ? "move" : "down", touch);
      point = to;
      await page.pointer!(command);
    },
  };
}

export async function runTimedInput(
  scope: ReturnType<typeof createInputScope>,
  step: InteractiveInput,
  pointAt: (x: number, y: number) => PlaySessionPoint,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  sample: (request: SampleRequest, elapsed: () => number) => void,
) {
  const { keys, signal } = scope;
  const duration = interactiveInputDuration(step);
  const starts = new Map<number, string[]>();
  const ends = new Map<number, string[]>();
  const moves = new Map<number, PlaySessionPoint[]>();
  const add = <T>(map: Map<number, T[]>, at: number, value: T) => map.set(at, [...map.get(at) ?? [], value]);
  if (step.type === "tap") {
    add(moves, 0, pointAt(step.x, step.y));
  } else if (step.type === "drag") {
    const count = step.steps ?? 8;
    const ms = step.durationMs ?? 16 * count;
    for (let i = 0; i <= count; i++) {
      add(moves, i * ms / count, pointAt(
        step.fromX + (step.toX - step.fromX) * i / count,
        step.fromY + (step.toY - step.fromY) * i / count,
      ));
    }
  } else {
    if (step.type === "chord" && step.at) scope.aim(pointAt(step.at.x, step.at.y));
    const codes = step.type === "key" ? [step.code] : step.codes;
    codes.forEach((code, i) => {
      add(starts, step.type === "key" ? 0 : step.downMs?.[i] ?? 0, code);
      add(ends, step.type === "key" ? duration : step.upMs?.[i] ?? duration, code);
    });
  }
  const held = new Map<number, SampleRequest[]>();
  const released = new Map<number, SampleRequest[]>();
  for (const request of step.samples ?? []) {
    if (request.phase === "before") continue;
    add(request.phase === "held" ? held : released, request.offsetMs ?? 0, request);
  }

  // Only wait for input delivery, never for PNG encoding, transport or snapshot hooks.
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const waitUntil = async (at: number) => {
    signal.throwIfAborted();
    while (elapsed() < at) await sleep(Math.ceil(at - elapsed()), signal);
    signal.throwIfAborted();
  };
  try {
    const times = new Set([duration, ...starts.keys(), ...ends.keys(), ...moves.keys(), ...held.keys()]);
    for (const at of [...times].sort((a, b) => a - b)) {
      await waitUntil(at);
      for (const point of moves.get(at) ?? []) await scope.move(point);
      if (starts.has(at)) await keys.press(starts.get(at)!, signal);
      if (ends.has(at)) await scope.release(ends.get(at));
      signal.throwIfAborted();
      for (const request of held.get(at) ?? []) sample(request, elapsed);
    }
  } finally {
    await scope.finish();
  }
  const releaseElapsedMs = elapsed();
  for (const [at, requests] of [...released].sort(([a], [b]) => a - b)) {
    await waitUntil(releaseElapsedMs + at);
    for (const request of requests) sample(request, elapsed);
  }
  return releaseElapsedMs;
}
