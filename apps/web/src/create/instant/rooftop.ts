import Phaser from "phaser";
import { disposePhaserGame } from "@pressmake/game-sdk/voxa-play";
import { DashAudio } from "../../../../../packages/engines/phaser-2d/templates/pixel-dash/src/game/audio.js";
import { PixelDashScene } from "../../../../../packages/engines/phaser-2d/templates/pixel-dash/src/game/phaserScene.js";
import { FIXED_DT, PLAYER_HALF_H, PixelDashSim, type SimInput } from "../../../../../packages/engines/phaser-2d/templates/pixel-dash/src/game/sim.js";
import { defaultDash } from "./catalog.js";
import { RecentPlay } from "@pressmake/game-sdk/recent-play";
import type { SceneBindings, Stage } from "./controls.js";

// Vite keeps the original sprites in the lazy game chunk. No asset request
// can depend on text, paths or executable content supplied by a visitor.
const files = import.meta.glob<string>([
  "../../../../../packages/engines/phaser-2d/templates/pixel-dash/assets/*.png",
  "../../../../../packages/engines/phaser-2d/templates/pixel-dash/assets/*.webp",
  "!../../../../../packages/engines/phaser-2d/templates/pixel-dash/assets/title-backdrop.png",
], { eager: true, import: "default", query: "?inline" });
function art(name: string) {
  const file = Object.entries(files).find(([path]) => path.endsWith("/" + name))?.[1];
  if (!file) throw new Error("Missing rooftop artwork");
  return file;
}

export async function mount(opts: SceneBindings): Promise<Stage> {
  const { node, sample, controls, signal, playback, feedback, stats } = opts;
  const zh = sample.locale === "zh-CN";
  const audio = new DashAudio();
  const sim = new PixelDashSim({ ...defaultDash, jumpVelocity: opts.initial });
  const opening = () => {
    const run = new PixelDashSim(sim.getTuning());
    run.start();
    return run.state;
  };
  sim.start();
  // The same approach, take-off and release on every example attempt.
  const example = Array.from({ length: 128 }, (_, i): SimInput =>
    ({ left: false, right: true, jump: i >= 64 && i < 100, dash: false }));
  const tape = new RecentPlay<typeof sim.state, SimInput>(1 / FIXED_DT, playback);
  let takeoff: number | undefined;
  let apex = 0;
  function finishJump(landed: boolean) {
    if (takeoff === undefined) return;
    const height = Math.round(apex);
    const result = landed ? (zh ? "落地" : "Landed") : (zh ? "贴墙下滑" : "Wall slide");
    const higher = !landed && sample.options.find(choice => choice.value > sim.getTuning().jumpVelocity);
    const suggestion = higher ? (zh ? `，试试「${higher.title}」` : `. Try “${higher.title}”.`) : "";
    feedback(zh ? `跳高 ${height} 像素 · ${result}${suggestion}` : `Jumped ${height} px · ${result}${suggestion}`);
    takeoff = undefined;
  }
  let disposed = false;
  let lastSummary = "";
  const showScore = () => {
    const s = sim.state;
    const summary = (zh ? "星币 " : "Coins ") + s.lanternsCollected + "  /  " + s.totalLanterns;
    if (summary !== lastSummary) stats(lastSummary = summary);
  };
  const scene = new PixelDashScene(sim, () => {
    const input = controls.read();
    if (sim.state.phase !== "playing") return input;
    if (takeoff !== undefined) apex = Math.max(apex, takeoff - sim.state.player.y - PLAYER_HALF_H);
    const prior = tape.take;
    const move = tape.next(sim.state, input, input.left || input.right || input.jump || input.dash || input.down);
    if (tape.take !== prior) opts.recorded();
    return move;
  }, events => {
    for (const event of events) {
      audio.playEvent(event);
      if (event.cue === "jump") { takeoff = event.y; apex = 0; }
      if (event.cue === "wall_slide") finishJump(false);
      if (event.cue === "land") finishJump(true);
      if (event.event === "upgrade_offered") {
        // The short practice session keeps moving with the collection bonus.
        sim.selectUpgrade("lantern-aura");
        feedback(zh ? "已获得星币磁吸。" : "Coin magnet unlocked.");
      }
      if (event.event === "hazard_hit") {
        takeoff = undefined;
        feedback(zh ? "碰到危险了。可以重试刚才的操作。" : "Ouch! Retry your last move.");
      }
      if (event.event === "run_clear" || event.event === "run_fail") {
        feedback(event.event === "run_clear" ? (zh ? "成功抵达终点！" : "Finish reached!") : (zh ? "本局结束。可以重新开始。" : "Run over. Start again."));
        playback(null);
      }
    }
    showScore();
  }, {
    heroUrl: art("hero-fox.png"), heroIdle1Url: art("hero-fox-idle-1.png"),
    heroRunUrls: Array.from({ length: 6 }, (_, i) => art("hero-fox-run-" + i + ".png")),
    heroJumpUrl: art("hero-fox-jump.png"), heroFallUrl: art("hero-fox-fall.png"),
    heroDashUrl: art("hero-fox-dash.png"), skylineUrl: art("skyline-bg.webp"),
    crystalUrl: art("dash-crystal.png"), jumpPadUrl: art("jump-pad-idle.png"),
    jumpPadCompressedUrl: art("jump-pad-compressed.png"), jumpPadExtendedUrl: art("jump-pad-extended.png"),
    portalUrl: art("neon-portal.png"),
  }, zh ? "zh-CN" : "en");
  const game = new Phaser.Game({
    type: Phaser.AUTO, parent: node, width: node.clientWidth, height: node.clientHeight, banner: false,
    audio: { noAudio: true }, input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    backgroundColor: "#121329", pixelArt: true,
    scale: { mode: Phaser.Scale.RESIZE, autoCenter: Phaser.Scale.CENTER_BOTH }, scene: [scene],
  });
  const resize = new ResizeObserver(() => {
    if (!disposed && scene.isSceneReady()) game.scale.resize(node.clientWidth, node.clientHeight);
  });
  resize.observe(node);
  function restore(next: typeof sim.state) {
    controls.clear();
    takeoff = undefined;
    sim.state = next;
    scene.handleJuiceEvents([{ event: "game_restart", tick: next.tick }]);
    showScore();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    resize.disconnect();
    audio.close();
    disposePhaserGame(game, { forceLoseContext: true, removeCanvas: true });
  }
  signal.addEventListener("abort", dispose, { once: true });
  await new Promise<void>((resolve, reject) => {
    const painted = () => {
      if (!scene.isSceneReady()) return;
      game.events.off(Phaser.Core.Events.POST_RENDER, painted);
      resolve();
    };
    game.events.on(Phaser.Core.Events.POST_RENDER, painted);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  showScore();
  return {
    retry(value) {
      sim.applyTuningPatch({ jumpVelocity: value });
      restore(tape.retry({ initial: opening, inputs: example }));
    },
    restart() { tape.clear(); restore(opening()); },
    pause(hidden) { scene.setExternalPaused(hidden); if (hidden) audio.suspendAll(); },
    sound(enabled) { audio.setMuted(!enabled); if (enabled) void audio.unlock(); },
    dispose,
  };
}
