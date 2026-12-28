import { COLOR_LEXICON, TUNING_STEP_EPSILON, type TuningParamSpec } from "@pressmake/protocol";

type NumericSpec = Extract<TuningParamSpec, { type: "number" }>;
type Choice = { value: number; label: string; color?: string };
export type NamedControl = { title: string; options: Choice[] };

// Some saved projects use "Finish · 0 Gold / 1 Blue" in place of separate labels.
// Only recover explicit lists. Never infer options from a small slider range alone.
function readList(label: string): NamedControl | undefined {
  const list = /^(.+?)\s*[·(（:：]\s*(\d[\s\S]*?)\s*[)）]?$/.exec(label.trim());
  if (!list) return;
  const options: Choice[] = [];
  for (const part of list[2]!.split(/[/／]/)) {
    const item = /^(\d+)\s*([^\d\s].*)$/.exec(part.trim());
    if (!item) return;
    options.push({ value: Number(item[1]), label: item[2]!.trim() });
  }
  return { title: list[1]!.trim(), options };
}

export function namedControl(spec: NumericSpec, label: string, english: boolean): NamedControl | undefined {
  let control: NamedControl | undefined;
  if (spec.choices) {
    control = { title: label, options: spec.choices.map(c => ({
      value: c.value, label: (english && c.labelEn?.trim()) || c.label.trim(),
      ...(c.color && /^#[\da-f]{6}$/i.test(c.color) ? { color: c.color } : {}),
    })) };
  } else {
    const original = readList(spec.label);
    const localized = label === spec.label ? original : readList(label);
    control = localized ?? (original && { title: label, options: original.options });
    if (control) {
      // Named color cues are approximate. Only show a palette for an unambiguous set.
      const alternate = spec.labelEn && readList(spec.labelEn);
      const hints = control.options.map((c, i) => {
        const name = original?.options[i]?.value === c.value ? original.options[i]!.label : c.label;
        const translation = alternate && alternate.options[i]?.value === c.value ? alternate.options[i]!.label : c.label;
        const known = COLOR_LEXICON.find(([re]) => re.test(name) || re.test(translation));
        return (known ?? COLOR_LEXICON.find(([re]) => re.test(name + "色")))?.[1];
      });
      if (hints.every(Boolean) && new Set(hints).size === hints.length) {
        control.options.forEach((option, i) => { option.color = hints[i]!; });
      }
    }
  }
  if (!control || control.options.length < 2) return;
  const { options } = control;
  // Metadata is optional. Fall back to the original slider for ambiguous or
  // incomplete grids, including a distinct off-grid maximum.
  if (options.some(({ label, value }, i) =>
    !label || Math.abs(value - (spec.min + spec.step * i)) > TUNING_STEP_EPSILON ||
    (i > 0 && value <= options[i - 1]!.value)
  ) || options.at(-1)!.value !== spec.max) return;
  return control;
}

export function choiceButtons(key: string, control: NamedControl, choose: (value: number, pointer: boolean) => void) {
  const group = document.createElement("div");
  group.className = "tune-choices";
  group.dataset.choiceKey = key;
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", control.title);
  for (const { label, value, color } of control.options) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = label;
    button.value = String(value);
    button.textContent = label;
    if (color) {
      button.className = "has-swatch";
      button.style.setProperty("--choice-color", color);
    }
    button.addEventListener("click", event => {
      if (button.getAttribute("aria-pressed") !== "true") choose(value, event.detail > 0);
    });
    group.append(button);
  }
  return group;
}

export function syncChoiceButtons(group: HTMLElement, value: number, disabled: boolean) {
  for (const button of group.querySelectorAll("button")) {
    button.disabled = disabled;
    button.setAttribute("aria-pressed", String(Math.abs(Number(button.value) - value) < TUNING_STEP_EPSILON));
  }
}
