import dash from "../../../../../packages/engines/phaser-2d/templates/pixel-dash/src/config.json" with { type: "json" };
import boat from "../../../../../packages/engines/three-3d/templates/reedlight-post/src/config.json" with { type: "json" };
import { OFFICIAL_WEB_TEMPLATES } from "@pressmake/protocol/official-templates";
import type { StudioLocale } from "../i18n.js";
import { localizedTemplate } from "../template-labels.js";

type Text = readonly [string, string];
export const defaultDash = dash.values;
export const defaultBoat = boat.values;
type Choice = readonly [number, ...Text];

// Only these bundled first-party scenes can run locally. Shared links select
// a named option on a versioned template. No scripts, files or commands.
const scenes = [
  {
    id: "pixel-dash",
    key: "jumpVelocity",
    label: ["起跳力度", "Jump height"],
    controls: ["方向键移动，空格跳跃，Shift 冲刺", "Arrows to run, Space to jump, Shift to dash"],
    goal: ["跳到对面的屋顶", "Cross the first gap"],
    options: [[dash.values.jumpVelocity, "原版", "Original"], [560, "跳高一点", "Higher"], [600, "再高一点", "Highest"]],
    actions: [["left","←","向左","Left"],["right","→","向右","Right"],["dash","","冲刺","Dash"],["jump","","跳跃","Jump"]],
    load: () => import("./rooftop.js"),
  },
  {
    id: "reedlight-post",
    key: "paddlePower",
    label: ["划桨力度", "Paddle power"],
    controls: ["上下键划桨，左右键转向", "Up and down to paddle, left and right to steer"],
    goal: ["接上水豚，送到码头", "Take the capybaras to the pier"],
    options: [[5, "轻划", "Gentle"], [boat.values.paddlePower, "原版", "Original"], [10, "冲刺", "Powerful"]],
    actions: [["left","←","向左","Left"],["right","→","向右","Right"],["back","","后退","Back"],["go","","前进","Go"]],
    load: () => import("./river.js"),
  },
] as const;

export type Action = typeof scenes[number]["actions"][number][0];
export type SampleId = typeof scenes[number]["id"];
export function sampleFor(id: string, locale: StudioLocale) {
  const scene = scenes.find(s => s.id === id);
  const template = OFFICIAL_WEB_TEMPLATES.find(t => t.templateId === id);
  if (!scene || !template) return null;
  const text = (pair: Text) => pair[locale === "zh-CN" ? 0 : 1];
  const defaults = { jumpVelocity: dash.values.jumpVelocity, paddlePower: boat.values.paddlePower };
  return {
    ...scene, locale, title: localizedTemplate(template, locale).title,
    version: template.templateVersion,
    initial: defaults[scene.key],
    text, label: text(scene.label), controls: text(scene.controls), goal: text(scene.goal),
    options: scene.options.map(([value,zh,en]: Choice) => ({ value, title: text([zh,en]) })),
  };
}
export type Sample = NonNullable<ReturnType<typeof sampleFor>>;

export function sampleLink(sample: Sample, value?: number) {
  const params = new URLSearchParams({ play: sample.id, lang: sample.locale });
  if (value !== undefined) {
    params.set("v", sample.version);
    params.set("feel", String(value));
  }
  return "/create?" + params.toString();
}

export function readSample(url: URL, locale: StudioLocale) {
  if (url.pathname !== "/create" || ["remix","template","prompt"].some(k => url.searchParams.has(k))) return null;
  const q = url.searchParams;
  const sample = sampleFor(q.get("play") ?? "", locale);
  if (!sample || q.getAll("play").length !== 1) return null;
  const variant = q.getAll("feel").length === 1 && q.getAll("v").length === 1 && q.get("v") === sample.version
    ? sample.options.find(option => String(option.value) === q.get("feel"))
    : undefined;
  return { sample, value: variant?.value ?? sample.initial, shared: !!variant, invalid: !variant && (q.has("v") || q.has("feel")) };
}

export function suggestedEdit(url: URL, locale: StudioLocale) {
  if (url.pathname !== "/create" || url.searchParams.has("prompt") || url.searchParams.has("remix") ||
      url.searchParams.has("play") || url.searchParams.getAll("template").length !== 1) return null;
  const from = new URL(url);
  from.searchParams.set("play", from.searchParams.get("template")!);
  from.searchParams.delete("template");
  const result = readSample(from, locale);
  if (!result?.shared) return null;
  const { sample, value } = result;
  const title = sample.options.find(o => o.value === value)!.title;
  if (sample.key === "jumpVelocity") {
    return locale === "zh-CN"
      ? `沿用我试玩的「${title}」手感，把起跳初速度设为每秒 ${value} 像素，保留其他玩法。`
      : `Use the “${title}” jump from my preview. Set jump velocity to ${value} px/s and keep the rest of the gameplay intact.`;
  }
  return locale === "zh-CN"
    ? `沿用我试玩的「${title}」手感，把划桨推力设为 ${value}，保留其他玩法。`
    : `Use the “${title}” setting from my preview. Set paddle power to ${value} and keep the rest of the gameplay intact.`;
}

function storageKey(sample: Sample) {
  return "voxagame:local-pick:" + sample.id + ":" + sample.version;
}
export function savedPick(win: Window, sample: Sample) {
  try {
    const stored = win.localStorage.getItem(storageKey(sample));
    return sample.options.find(option => String(option.value) === stored);
  } catch { return undefined; }
}
export function savePick(win: Window, sample: Sample, value: number) {
  if (!sample.options.some(option => option.value === value)) return false;
  try {
    win.localStorage.setItem(storageKey(sample), String(value));
    return savedPick(win, sample)?.value === value;
  } catch { return false; }
}
