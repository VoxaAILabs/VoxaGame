import { loseCanvasWebGLContext } from "@pressmake/game-sdk/voxa-play";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createView } from "../../../../../packages/engines/three-3d/templates/reedlight-post/src/game/view.js";
import { createRun, tickRun, lerp, SCENE, STEP, type Pose } from "../../../../../packages/engines/three-3d/templates/reedlight-post/src/game/state.js";
import { defaultBoat } from "./catalog.js";
import capybara from "../../../../../packages/engines/three-3d/templates/reedlight-post/assets/models/capybara.glb?inline";
import { RecentPlay } from "@pressmake/game-sdk/recent-play";
import type { SceneBindings, Stage } from "./controls.js";

async function modelBytes(signal: AbortSignal) {
  // Production keeps the model inside the lazy chunk. The development
  // server may return a same-origin module asset URL instead.
  if (capybara.startsWith("data:")) {
    const raw = atob(capybara.slice(capybara.indexOf(",") + 1));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }
  const res = await fetch(capybara, { signal, mode: "same-origin", credentials: "omit" });
  if (!res.ok) throw new Error("Model unavailable");
  return res.arrayBuffer();
}

export async function mount(opts: SceneBindings): Promise<Stage> {
  const { node, sample, controls, signal, feedback, stats } = opts;
  signal.throwIfAborted();
  const zh = sample.locale === "zh-CN";
  const view = createView(node, async () => {
    const model = await modelBytes(signal);
    signal.throwIfAborted();
    return new GLTFLoader().parseAsync(model, "");
  });
  view.setLocale(zh ? "zh-CN" : "en");
  const tuning = { ...defaultBoat, paddlePower: opts.initial };
  const initial = () => createRun(42, SCENE, "playing");
  let run = initial();
  const prev: Pose = { ...run }, pose: Pose = { ...run };
  const example = Array.from({ length: 143 }, (_, n) => ({ gas: n < 103 ? 1 : 0, steer: n >= 43 && n < 77 ? 1 : 0 }));
  let peakSpeed = 0;
  const tape = new RecentPlay<typeof run, typeof example[number]>(1 / STEP, source => {
    opts.playback(source);
    if (!source && peakSpeed) {
      feedback((zh ? "这段航程的最高船速 " : "Top speed on this run: ") + peakSpeed.toFixed(1) + " m/s");
    }
    peakSpeed = 0;
  });
  let frame = 0, prior = 0, elapsed = 0, disposed = false, paused = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    view.dispose();
    if (view.renderer !== "canvas2d") loseCanvasWebGLContext(view.canvas);
    view.canvas.remove();
  }
  signal.addEventListener("abort", dispose, { once: true });
  try {
    await view.ready;
    signal.throwIfAborted();
  } catch (err) { dispose(); throw err; }

  function render(now: number) {
    if (disposed || paused) return;
    const dt = prior ? Math.min(.09, Math.max(0, now - prior) / 1000) : 0;
    prior = now;
    elapsed += dt;
    while (elapsed >= STEP && run.phase === "playing") {
      const down = controls.read();
      const gas = Number(down.up) - Number(down.down);
      const steer = Number(down.right) - Number(down.left);
      const priorTake = tape.take;
      const input = tape.next(run, { gas, steer }, !!(gas || steer));
      if (tape.take !== priorTake) opts.recorded();
      const before = run.pile.order.length;
      const wasReplay = tape.playing;
      Object.assign(prev, run);
      tickRun(run, input, tuning);
      if (wasReplay) peakSpeed = Math.max(peakSpeed, Math.abs(run.speed));
      elapsed -= STEP;
      if (run.pile.order.length !== before) {
        feedback(run.pile.order.length > before
          ? (zh ? "水豚上船了！" : "A capybara hopped on!")
          : (zh ? "有水豚落水了，转弯缓一点。" : "A passenger fell in. Try a gentler turn."));
      }
      if (run.phase !== "playing") {
        feedback(zh ? "送达码头！" : "Everyone made it to the pier!");
        opts.playback(null);
      }
      if (wasReplay && run.lastContactTick === run.tick) feedback(zh ? "碰到障碍了，试试轻划。" : "Bumped into something. Paddle gently.");
    }
    const alpha = run.phase === "playing" ? elapsed / STEP : 1;
    for (const key of ["x", "z", "yaw", "speed", "turn"] as const) pose[key] = lerp(prev[key], run[key], alpha);
    view.render(run, pose, dt, tuning);
    stats((zh ? "乘客 " : "Aboard ") + run.pile.order.length + " / " + run.pile.riders.length + " · " + Math.abs(run.speed).toFixed(1) + " m/s");
    frame = requestAnimationFrame(render);
  }

  function restore(state: typeof run) {
    controls.clear();
    run = state;
    Object.assign(prev, run);
    elapsed = prior = 0;
    view.reset();
  }

  try { render(performance.now()); } catch (err) { dispose(); throw err; }
  return {
    retry(value) { tuning.paddlePower = value; restore(tape.retry({ initial, inputs: example })); },
    restart() { tape.clear(); restore(initial()); },
    pause(hidden) {
      if (paused === hidden || disposed) return;
      paused = hidden;
      if (hidden) cancelAnimationFrame(frame);
      else { prior = 0; frame = requestAnimationFrame(render); }
    },
    dispose,
  };
}
