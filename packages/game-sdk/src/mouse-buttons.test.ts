import { expect, it } from "vitest";
import { bindMouseButtons } from "./mouse-buttons.js";

it("tracks only owned mouse pointers and handles partial releases, lock loss, cancellation, blur and teardown", () => {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { defaultView: win, pointerLockElement: null as unknown, hidden: false });
  const canvas = { ownerDocument: doc } as unknown as HTMLElement;
  const changes: number[][] = [];
  const buttons = bindMouseButtons(canvas, (held, down, up) => changes.push([held, down, up]));
  const send = (type: string, mask: number, owned = true, pointerType = "mouse") =>
    win.dispatchEvent(Object.assign(new Event(type), { pointerId: pointerType === "mouse" ? 1 : 2,
      pointerType, buttons: mask, composedPath: () => owned ? [canvas] : [] }));
  send("pointerdown", 1, false);
  send("pointerdown", 1, true, "touch");
  send("pointermove", 1);
  expect(changes).toEqual([]);
  send("pointerdown", 2);
  send("pointermove", 3);
  send("pointermove", 3);
  send("pointerup", 0, true, "touch");
  send("pointermove", 1, false);
  send("pointerup", 0, false);
  expect(changes).toEqual([[2,2,0], [3,1,0], [1,0,2], [0,0,1]]);
  doc.pointerLockElement = canvas;
  send("pointerdown", 4, false);
  doc.dispatchEvent(new Event("pointerlockchange"));
  expect(changes.at(-1)).toEqual([4,4,0]);
  doc.pointerLockElement = null;
  doc.dispatchEvent(new Event("pointerlockchange"));
  expect(changes.at(-1)).toEqual([0,0,4]);
  for (const cancel of [() => send("pointercancel", 0), () => win.dispatchEvent(new Event("blur")),
    () => { doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); }, buttons.clear, buttons.dispose]) {
    send("pointerdown", 1);
    expect(changes.at(-1)).toEqual([1,1,0]);
    cancel();
    send("pointermove", 1);
    expect(changes.at(-1)).toEqual([0,0,1]);
  }
  send("pointerdown", 1);
  expect(changes.at(-1)).toEqual([0,0,1]);
});
