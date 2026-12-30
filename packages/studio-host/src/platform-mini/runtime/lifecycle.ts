export const lifecycleRuntime = String.raw`
let hidden = false;
function surfaceError(error) {
  console.error(error);
  if (host.showToast) host.showToast({title:"Game error", icon:"none"});
}
if (host.onError) host.onError(surfaceError);
if (host.onUnhandledRejection) host.onUnhandledRejection(e => surfaceError(e.reason));
const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame :
  fn => setTimeout(() => fn(win.performance.now()), 16);
const waiting = new Map();
let nextId = 0;
function schedule(fn, delay, repeat, frame) {
  if (typeof fn !== "function") throw TypeError("Callback required");
  const id = ++nextId;
  function queue() {
    if (hidden || !waiting.has(id)) return;
    const tick = time => {
      if (!waiting.has(id) || hidden) return;
      if (repeat) queue();
      else waiting.delete(id);
      fn(time);
    };
    const token = frame ? raf(tick) : setTimeout(tick, delay);
    waiting.get(id).cancel = () => frame && typeof cancelAnimationFrame === "function"
      ? cancelAnimationFrame(token) : clearTimeout(token);
  }
  waiting.set(id, {queue});
  queue();
  return id;
}
win.requestAnimationFrame = fn => schedule(fn, 0, false, true);
function timer(repeat) {
  return (fn, ms, ...args) => {
    if (typeof fn !== "function") throw TypeError("String timers are unavailable");
    return schedule(() => fn(...args), ms, repeat, false);
  };
}
win.setTimeout = timer(false);
win.setInterval = timer(true);
win.cancelAnimationFrame = win.clearTimeout = win.clearInterval = id => {
  const task = waiting.get(id);
  if (task && task.cancel) task.cancel();
  waiting.delete(id);
};
function visibility(value) {
  if (hidden === value) return;
  hidden = doc.hidden = value;
  doc.visibilityState = hidden ? "hidden" : "visible";
  if (hidden) cancelAll();
  for (const task of [...waiting.values()]) {
    if (!hidden) task.queue();
    else if (task.cancel) task.cancel();
  }
  for (const sound of sounds) sound.sync();
  doc.dispatchEvent({type:"visibilitychange"});
  win.dispatchEvent({type:hidden?"blur":"focus"});
}
host.onHide(() => visibility(true));
host.onShow(() => visibility(false));
`;
