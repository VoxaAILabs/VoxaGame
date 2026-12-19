import { ActionEdgeSchema, actionInputsMatch } from "@pressmake/protocol";
import type { TerminalProbeSession } from "./terminal-probe.js";
import type { Path } from "./action-plan.js";

// Injected before game code, only in disposable review pages. Capture both
// sides of real transitions, including mouse buttons added to a live pointer.
// Never infer a release time from the intended duration or a CDP send time.
export const ACTION_CLOCK = `(() => {
  const now = performance.now.bind(performance);
  const append = Function.call.bind(Array.prototype.push);
  let edges, step = 0, lost = false, serial = 0;
  const listen = e => {
    if (!edges || !e.isTrusted || e.repeat) return;
    if (e.type === "pointermove" && e.button < 0) return;
    if (edges.length >= 48 || e.type === "blur" || e.type === "pointercancel" ||
        e.type === "pagehide" || e.type === "resize" || e.type === "pointerlockchange" && !document.pointerLockElement) {
      lost = true;
      return;
    }
    if (e.type === "pointerlockchange") return;
    const control = e.code || (e.pointerType === "touch" ? "touch-" + e.pointerId :
      ["MouseLeft", "MouseMiddle", "MouseRight"][e.button]);
    const down = e.type === "keydown" || e.type === "pointerdown" ||
      (e.type === "pointermove" && !!(e.buttons & [1,4,2][e.button]));
    append(edges, { atMs: now(), step, control, down });
  };
  for (const type of ["keydown","keyup","pointerdown","pointermove","pointerup","pointercancel","pagehide","resize"])
    addEventListener(type, listen, true);
  addEventListener("blur", listen);
  document.addEventListener("pointerlockchange", listen);
  Object.defineProperty(window, "__pmActionClock", {value: Object.freeze({
    start() { lost = false; edges = []; return ++serial; },
    step(index) { step = index; return !lost; },
    bounds() {
      const last = edges?.[edges.length-1];
      if (!last || last.down || lost) return null;
      let i = edges.length-1;
      while (i && edges[i-1].step === last.step) i--;
      return [edges[i].atMs, last.atMs];
    },
    finish(id) {
      const result = !lost && serial === id && edges;
      edges = undefined;
      return result;
    }
  })});
})()`;

export async function beginEdges(session: TerminalProbeSession) {
  const id = await session.evaluate<number>("window.__pmActionClock.start()");
  if (!Number.isSafeInteger(id)) throw Error("Missing trusted input observer");
  return async (path: Path, touch: boolean) => {
    const raw = await session.evaluate("window.__pmActionClock.finish(" + id + ")");
    const parsed = ActionEdgeSchema.array().max(48).safeParse(raw);
    if (!parsed.success) throw Error("Lost focus, pointer, viewport or trusted input trace");
    if (!actionInputsMatch(path, touch, parsed.data)) throw Error("Requested control was not delivered");
    return parsed.data;
  };
}
