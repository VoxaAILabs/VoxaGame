import { el } from "./dom.js";
import { I18N_DICTIONARIES, type WorkbenchLocale } from "./i18n.js";
import type { WorkbenchSurface } from "./types.js";

type HomeGame = { skeletonId: string; engineId: "three-3d" | "phaser-2d" };
type Feature = {
  art: string;
  poster?: string;
  movie?: string;
  game: HomeGame;
  "zh-CN": [name: string, category: string, idea: string];
  "en-US": [name: string, category: string, idea: string];
};

export const HOME_FEATURES: readonly Feature[] = [
  {
    art: "circuit", movie: "circuit", poster: "./media/tpl-citrus-circuit.webp",
    game: { skeletonId: "citrus-circuit", engineId: "three-3d" },
    "zh-CN": ["橘风冲线", "3D 卡丁车竞速", "做个 3D 卡丁车游戏。让戴护目镜的小浣熊在海边小镇漂移过弯，松开空格喷火加速，冲过终点！"],
    "en-US": ["Citrus Circuit", "3D kart racing", "Make a seaside kart racer with a raccoon at the wheel. Drift through turns and release to boost."],
  },
  {
    art: "breakwater-ops", poster: "./media/tpl-breakwater-ops.webp",
    game: { skeletonId: "breakwater-ops", engineId: "three-3d" },
    "zh-CN": ["断潮行动", "3D 战术射击", "做一个 3D 海岸战术射击游戏，在潮汐湾与掩体间滑铲交火，举枪瞄准夺回港口据点。"],
    "en-US": ["Operation Breakwater", "3D tactical FPS", "Build a 3D coastal tactical FPS. Slide between dockside cover, aim down sights, and clear the harbor."],
  },
  {
    art: "open-world-racing", poster: "./media/tpl-open-world-racing.webp",
    game: { skeletonId: "open-world-racing", engineId: "three-3d" },
    "zh-CN": ["开放世界赛车", "3D 街头赛车", "驾驶超跑在雨夜霓虹都市自由驰骋，沿湿滑街区甩尾漂移，开启氮气冲线。"],
    "en-US": ["Open-World Racing", "3D street racing", "Drive a supercar through rain-soaked neon streets. Chain drifts down coastal highways and hit nitrous."],
  },
  {
    art: "basalt-cove", movie: "cove", poster: "./media/tpl-basalt-cove.webp",
    game: { skeletonId: "basalt-cove", engineId: "three-3d" },
    "zh-CN": ["玄武岩海湾", "3D 海岸越野", "开一辆越野车横穿火山岛，在湿滑的玄武岩上找路，冲过大西洋的海浪。"],
    "en-US": ["Basalt Cove", "Off-road driving", "Take a survey truck across a volcanic island. Climb over wet basalt and splash through the Atlantic surf."],
  },
  {
    art: "runespire-vale", poster: "./media/tpl-runespire-vale.webp",
    game: { skeletonId: "runespire-vale", engineId: "three-3d" },
    "zh-CN": ["圣符峡谷", "5v5 峡谷竞技", "做一款 5v5 3D 魔幻峡谷竞技游戏，释放连招技能推掉中路防御塔，一举攻破敌方水晶。"],
    "en-US": ["Aegis of Glory", "5v5 3D arena", "Create a 5v5 3D fantasy arena battle. Cast combo abilities, push midlane towers, and shatter the nexus."],
  },
];

export const FIRST_FEATURE = HOME_FEATURES[0]!;
const posterUrl = (item: Feature) => item.poster ?? `./home-art/${item.art}.webp`;
const movieUrl = (item: Feature) => "./home-art/" + item.movie + ".mp4";

export function createHomeShowcase(options: {
  input: HTMLTextAreaElement;
  grid: HTMLElement;
  overlay: HTMLElement;
  getLocale: () => WorkbenchLocale;
  getSurface: () => WorkbenchSurface;
  hasDraft: () => boolean;
  syncPlaceholder: () => void;
  showToast: (message: string) => void;
  start: (game: HomeGame, name: string, remix: boolean) => void;
}) {
  const { input, grid, overlay, getLocale } = options;
  const visual = el("home-visual");
  const poster = el<HTMLImageElement>("home-poster");
  const preview = el<HTMLVideoElement>("home-preview");
  const motion = el<HTMLButtonElement>("home-motion");
  const expand = el<HTMLButtonElement>("home-watch");
  const play = el<HTMLButtonElement>("home-play");
  const remix = el<HTMLButtonElement>("home-remix");
  const cinema = el<HTMLDialogElement>("home-cinema");
  const film = cinema.querySelector("video")!;
  const template = el<HTMLTemplateElement>("home-tile");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const messages = () => I18N_DICTIONARIES[getLocale()];
  const listeners = new AbortController();
  const { signal } = listeners;
  let active = FIRST_FEATURE;
  let firstVisit = true;
  let failed = false;

  const tiles = HOME_FEATURES.map(item => {
    const button = template.content.firstElementChild!.cloneNode(true) as HTMLButtonElement;
    button.dataset.feature = item.game.skeletonId;
    button.querySelector("img")!.src = posterUrl(item);
    button.onclick = () => select(item);
    return { button, item };
  });

  function updateMotion() {
    motion.hidden = !active.movie || failed;
    expand.hidden = motion.hidden;
    const playing = !preview.paused && !preview.ended;
    motion.classList.toggle("playing", playing);
    motion.title = messages()[playing ? "home.pausePreview" : preview.ended ? "home.replayPreview" : "home.playPreview"];
    motion.setAttribute("aria-label", motion.title);
  }

  function pause() {
    preview.pause();
    film.pause();
  }

  function unload(video: HTMLVideoElement) {
    if (!video.hasAttribute("src")) return;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  function stop() {
    unload(preview);
    preview.classList.remove("live");
    if (cinema.open) cinema.close();
    unload(film);
    updateMotion();
  }

  function roll() {
    if (!active.movie || options.getSurface() !== "home" || document.hidden || cinema.open) return;
    if (!preview.hasAttribute("src")) preview.src = movieUrl(active);
    if (preview.ended) preview.currentTime = 0;
    preview.muted = true;
    void preview.play().catch(updateMotion);
  }

  function autoplay() {
    if (!reducedMotion.matches && !input.value && !options.hasDraft()) roll();
  }

  preview.onplaying = () => {
    preview.classList.add("live");
    updateMotion();
  };
  preview.onpause = updateMotion;
  preview.onended = () => {
    // The static circuit artwork matches the final frame. Never loop or start again on return.
    preview.classList.remove("live");
    updateMotion();
  };
  preview.onerror = () => {
    if (!preview.error) return;
    failed = true;
    preview.classList.remove("live");
    updateMotion();
  };
  motion.onclick = () => preview.paused ? roll() : pause();
  input.addEventListener("input", pause, { signal });
  input.addEventListener("compositionstart", pause, { signal });
  document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); }, { signal });
  reducedMotion.addEventListener("change", () => { if (reducedMotion.matches) pause(); }, { signal });

  function useIdea() {
    if (input.disabled || input.readOnly) return;
    if (input.value) {
      options.showToast(messages()["home.keepDraft"]);
    } else {
      input.value = active[getLocale()][2];
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    input.focus();
  }

  function watch() {
    if (!active.movie) return;
    pause();
    el("home-film-name").textContent = active[getLocale()][0];
    film.poster = posterUrl(active);
    cinema.showModal();
    film.src = movieUrl(active);
    film.muted = true;
    void film.play().catch(() => { /* Native controls remain available if playback requires another gesture. */ });
  }
  cinema.querySelector("button")!.onclick = () => cinema.close();
  cinema.onclose = () => unload(film);
  film.onerror = () => {
    if (!film.error) return;
    cinema.close();
    options.showToast(messages()["home.filmUnavailable"]);
  };

  expand.onclick = watch;
  function act(edit: boolean) {
    pause();
    options.start(active.game, active[getLocale()][0], edit);
  }
  play.onclick = () => act(false);
  remix.onclick = () => act(true);
  overlay.querySelector<HTMLButtonElement>('[data-home-inspo="next"]')!.onclick = () => {
    select(HOME_FEATURES[(HOME_FEATURES.indexOf(active) + 1) % HOME_FEATURES.length]!);
  };

  function render() {
    const lang = getLocale();
    const [name, category] = active[lang];
    el("home-feature-name").textContent = name;
    el("home-category").textContent = category;
    play.querySelector("span")!.textContent = messages()["home.play"];
    remix.querySelector("span")!.textContent = messages()["home.remix"];
    expand.title = messages()["home.watch"];
    expand.setAttribute("aria-label", expand.title);
    for (const { button, item } of tiles) {
      const [title, type] = item[lang];
      button.querySelector("b")!.textContent = title;
      button.querySelector("small")!.textContent = type;
    }
    updateMotion();
    options.syncPlaceholder();
  }

  function select(item: Feature) {
    const restoreFocus = grid.contains(document.activeElement);
    stop();
    active = item;
    failed = false;
    visual.dataset.feature = item.game.skeletonId;
    poster.src = posterUrl(item);
    grid.replaceChildren(...tiles.filter(tile => tile.item !== active).map(tile => tile.button));
    render();
    overlay.scrollTop = 0;
    if (restoreFocus) play.focus({ preventScroll: true });
    if (!reducedMotion.matches) visual.animate([{ opacity: .28 }, { opacity: 1 }], { duration: 360 });
    if (item.movie) autoplay();
  }

  grid.append(...tiles.slice(1).map(tile => tile.button));
  render();
  return {
    render, pause, useIdea,
    idea: () => active[getLocale()][2],
    onSurfaceChange(surface: WorkbenchSurface) {
      if (surface !== "home") stop();
      else if (firstVisit && active === FIRST_FEATURE) autoplay();
      firstVisit = false;
    },
    dispose() {
      listeners.abort();
      stop();
    },
  };
}
