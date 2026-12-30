export const inputRuntime = String.raw`
const active = new Map();
const chain = [screenCanvas, root, doc.body, doc, win];
const listens = type => chain.some(t => !!t["on"+type] || !!listeners.get(t).get(type)?.size);
function dispatch(event) {
  Object.assign(event, {
    target:screenCanvas, timeStamp:win.performance.now(), defaultPrevented:false,
    preventDefault() { this.defaultPrevented=true; }, stopPropagation() { this.stopped=true; }
  });
  for (const target of chain) {
    target.dispatchEvent(event);
    if (event.stopped) break;
  }
}
function point(touch) {
  const box = screenCanvas.getBoundingClientRect();
  const x = touch.clientX ?? touch.x ?? touch.pageX, y = touch.clientY ?? touch.y ?? touch.pageY;
  return {
    identifier:touch.identifier ?? touch.id ?? 0, target:screenCanvas,
    pageX:x, pageY:y, clientX:x, clientY:y, screenX:x, screenY:y,
    offsetX:(x-box.left)*screenCanvas.width/box.width,
    offsetY:(y-box.top)*screenCanvas.height/box.height
  };
}
let pointerMode, primary;
function touches(action, event) {
  if (hidden && action !== "cancel") return;
  const start = action === "start", release = action === "end" || action === "cancel";
  if (start) {
    unlockAudio();
    if (!active.size) pointerMode = listens("pointerdown") || !listens("touchstart");
  }
  const changed = [];
  const list = event.changedTouches || (release ? [] : event.touches) || [];
  for (const t of list) {
    const p = point(t), id = p.identifier;
    if (start === active.has(id)) continue;
    if (!active.size) primary = id;
    if (release) active.delete(id); else active.set(id, p);
    changed.push(p);
    if (pointerMode) dispatch({...p, type:"pointer"+(start?"down":action==="end"?"up":action),
      pointerId:id, isPrimary:id===primary, pointerType:"touch", button:0, buttons:release?0:1, pressure:release?0:0.5});
  }
  if (!pointerMode && changed.length) {
    const current = [...active.values()];
    dispatch({type:"touch"+action, touches:current, targetTouches:current, changedTouches:changed});
  }
}
function cancelAll() { touches("cancel", {changedTouches:[...active.values()]}); }
host.onTouchStart(e => touches("start", e));
host.onTouchMove(e => touches("move", e));
host.onTouchEnd(e => touches("end", e));
host.onTouchCancel(e => e.changedTouches?.length ? touches("cancel", e) : cancelAll());
`;
