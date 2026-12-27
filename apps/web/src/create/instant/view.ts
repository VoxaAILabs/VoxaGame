import { node, button } from "../elements.js";
import { readSample, sampleLink, savePick, savedPick, type Sample } from "./catalog.js";
import { bindControls, type Stage } from "./controls.js";
import "./view.css";

// The remix editor still owns authentication, saved projects and author turns.
// This view has no studio transport and never reads project or account state.
export function openSample(
  root: HTMLElement,
  url: URL,
  pick: NonNullable<ReturnType<typeof readSample>>,
  outer: AbortSignal,
  navigate: (href: string) => void,
) {
  const doc = root.ownerDocument, win = doc.defaultView!;
  const { sample } = pick;
  const zh = sample.locale === "zh-CN";
  const t = (cn: string, en: string) => zh ? cn : en;
  let value = pick.value, stage: Stage | undefined, lastShare = 0;
  let saved = savedPick(win, sample)?.value;
  const session = new AbortController();
  const { signal } = session;
  const dispose = () => {
    if (signal.aborted) return;
    session.abort();
    stage?.dispose();
    view.remove();
  };
  const view = node(doc, "section", "vg-practice");
  const head = node(doc, "header", "vp-head");
  const back = button(doc, t("‹ 返回创作", "‹ Create"), () => navigate("/create"), "vp-link");
  back.setAttribute("aria-label", t("返回创作", "Back to Create"));
  const title = node(doc, "h1", "", sample.title);
  const stat = node(doc, "span", "vp-stat");
  const tools = node(doc, "div", "vp-tools");
  const save = button(doc, "", () => {
    if (savePick(win, sample, value)) {
      saved = value;
      reflect();
      say(t("已保留在此浏览器，回到创作页可继续玩。", "Saved in this browser. Resume from Create."));
    } else say(t("浏览器没有保存成功。可以复制玩法链接。", "Unable to save locally. Copy the play link instead."));
    focusGame();
  }, "vp-btn");
  const shareLabel = t("分享玩法", "Share");
  const share = button(doc, shareLabel, () => void shareLink(), "vp-btn vp-primary");
  tools.append(save, share);
  head.append(back, title, tools);

  const scene = node(doc, "div", "vp-scene");
  const mount = node(doc, "div", "vp-canvas");
  mount.tabIndex = 0;
  mount.setAttribute("aria-label", sample.title + " · " + sample.controls);
  const load = node(doc, "div", "vp-loading", t("正在载入游戏…", "Loading game…"));
  load.setAttribute("role", "status");
  const pad = node(doc, "div", "vp-pad");
  const hud = node(doc, "div", "vp-hud");
  const again = button(doc, t("重新开始", "Restart"), restart, "vp-ghost");
  const mute = button(doc, "", () => {
    sound = !sound;
    stage?.sound?.(sound);
    updateSound();
    focusGame();
  }, "vp-ghost");
  let sound = false;
  function updateSound() {
    mute.hidden = !stage?.sound;
    mute.textContent = sound ? t("静音", "Mute") : t("开声音", "Sound on");
  }
  hud.append(stat, mute, again);
  scene.append(mount, hud, pad, load);
  const settings = node(doc, "aside", "vp-settings");
  const mode = node(doc, "div", "vp-mode", t("免登录试玩", "Guest play"));
  const goal = node(doc, "h2", "", sample.goal);
  const hint = node(doc, "p", "vp-hint", sample.controls);
  const label = node(doc, "h3", "", sample.label);
  const row = node(doc, "div", "vp-options");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", sample.label);
  const choices = sample.options.map(option => {
    const btn = button(doc, option.title, () => retry(option.value), "vp-choice");
    row.appendChild(btn);
    return btn;
  });
  const replay = button(doc, "", () => retry(value), "vp-btn vp-replay");
  const note = node(doc, "p", "vp-feedback");
  const changes = node(doc, "div", "vp-change");
  const prompt = linkToStudio(doc, sample, value);
  const recall = button(doc, t("上次保留", "My saved setup"), () => {
    if (saved !== undefined) retry(saved);
  }, "vp-link");
  const changeHead = node(doc, "div", "vp-change-head");
  changeHead.append(label, recall);
  changes.append(changeHead, row, replay, note);
  settings.append(mode, goal, hint, changes, prompt);
  const content = node(doc, "div", "vp-body");
  content.append(scene, settings);
  const status = node(doc, "p", "vp-status");
  status.setAttribute("role", "status");
  const manual = node(doc, "input", "vp-copy");
  manual.readOnly = true;
  manual.hidden = true;
  manual.setAttribute("aria-label", t("玩法链接", "Play link"));
  view.append(head, content, status, manual);
  root.replaceChildren(view);
  const controls = bindControls(pad, sample, signal, restart, () => {
    if (!stage) return;
    if (sound) stage.sound?.(true);
  });
  function say(text: string) { status.textContent = text; }
  function defaultHint() {
    return sample.key === "jumpVelocity"
      ? t("按住跳得更高。选一种力度看示范。", "Hold jump to go higher. Pick a setting for a demo.")
      : t("按住前进划船。选一种力度看示范。", "Hold forward to paddle. Pick a setting for a demo.");
  }
  function updateReady(ready: boolean) {
    for (const b of [again, replay, save, share, recall, ...choices]) b.disabled = !ready;
    pad.hidden = !ready;
    hud.hidden = !ready;
    load.hidden = ready;
    updateSound();
  }
  function reflect() {
    choices.forEach((el, i) => {
      el.setAttribute("aria-pressed", String(sample.options[i]!.value === value));
    });
    save.textContent = saved === value ? t("已保留", "Saved") : t("保留本机版", "Save locally");
    recall.hidden = saved === undefined || saved === value;
    prompt.href = studioHref(sample, value);
  }
  function focusGame() {
    if (!signal.aborted) mount.focus({ preventScroll: true });
  }
  function restart() {
    if (!stage) return;
    controls.clear();
    delete replay.dataset.source;
    stage.restart();
    replay.textContent = t("看操作示范", "Watch demo");
    note.textContent = defaultHint();
    focusGame();
  }
  function retry(next: number) {
    if (!stage) return;
    lastShare++;
    share.textContent = shareLabel;
    manual.hidden = true;
    say("");
    value = next;
    reflect();
    note.textContent = "";
    stage.retry(value);
    focusGame();
  }
  async function shareLink() {
    const id = ++lastShare;
    const link = new URL(sampleLink(sample, value), url.origin).href;
    manual.hidden = true;
    try {
      await win.navigator.clipboard.writeText(link);
      if (signal.aborted || id !== lastShare) return;
      share.textContent = t("已复制", "Copied");
      say(t("已复制。朋友打开就能玩和改，只分享所选手感。", "Copied. Friends can play and edit this setup. Only the setting is shared."));
      if (doc.activeElement === share) focusGame();
    } catch {
      if (signal.aborted || id !== lastShare) return;
      manual.hidden = false;
      manual.value = link;
      manual.focus();
      manual.select();
      say(t("复制下方链接即可分享当前手感。", "Copy this link to share the current setup."));
    }
  }

  reflect();
  note.textContent = defaultHint();
  if (pick.invalid) say(t("这个链接的设置已失效，已打开原版。", "These settings are unavailable. Showing the original."));
  replay.textContent = t("看操作示范", "Watch demo");
  updateReady(false);
  outer.addEventListener("abort", dispose, { once: true });
  doc.addEventListener("visibilitychange", () => {
    controls.clear();
    stage?.pause(doc.hidden);
  }, { signal });
  win.addEventListener("vg-locale", () => {
    const lang = doc.documentElement.lang === "zh-CN" ? "zh-CN" : "en-US";
    if (lang !== sample.locale) navigate(sampleLink({ ...sample, locale: lang }, value));
  }, { signal });

  async function start() {
    const game = await sample.load();
    if (signal.aborted) return;
    const mounted = await game.mount({
      node: mount, sample, controls, signal, initial: value,
      feedback(description) { note.textContent = description; },
      stats(description) { if (stat.textContent !== description) stat.textContent = description; },
      // The first simulation step can interrupt a demo or replace an idle
      // take. A keydown alone doesn't tell us which move can be replayed.
      recorded() {
        replay.dataset.source = "player";
        replay.textContent = t("重试刚才的操作", "Replay my move");
        note.textContent = t("换个力度，就能重试你刚才的动作。", "Choose another setting to replay your move.");
      },
      playback(source) {
        if (source) replay.dataset.source = source;
        replay.textContent = source === "player" ? t("正在重试你的操作", "Replaying your move")
          : source === "example" ? t("正在演示", "Playing demo")
          : replay.dataset.source === "player" ? t("重试刚才的操作", "Replay my move") : t("看操作示范", "Watch demo");
        if (!source && !note.textContent) note.textContent = t("现在可以自己试，或换一种力度。", "Try it yourself, or choose another setting.");
      },
    });
    if (signal.aborted) { mounted.dispose(); return; }
    stage = mounted;
    if (doc.hidden) stage.pause(true);
    controls.clear();
    updateReady(true);
  }
  void start().catch(() => {
    if (signal.aborted) return;
    load.textContent = t("游戏未能载入。", "Could not load the game.");
    load.appendChild(button(doc, t("重新载入", "Reload"), () => win.location.reload(), "vp-btn"));
    session.abort();
  });
  return dispose;
}

function studioHref(sample: Sample, value: number) {
  // Pass just a public selection. The composer can present an editable
  // suggestion without putting private text in browser history.
  return "/create?" + new URLSearchParams({
    template: sample.id, lang: sample.locale, v: sample.version, feel: String(value),
  });
}

function linkToStudio(doc: Document, sample: Sample, value: number) {
  const link = node(doc, "a", "vp-link vp-studio", sample.text(["用 AI 继续改编  ↗", "Continue with AI  ↗"]));
  link.href = studioHref(sample, value);
  return link;
}
