import type { WorkbenchAppContext } from "../app-context.js";
import type { ProjectedStageObject, StudioProjectSnapshot } from "../types.js";
import { applyControl, boundSlot, canEdit, controlsFor, createPromptSender, type Control } from "./actions.js";
import { renderAudio } from "./audio.js";
import { button, element, icon } from "./elements.js";

type Panel = "feel" | "visual" | "audio";

export function createView(
  ctx: WorkbenchAppContext, snap: StudioProjectSnapshot, object: ProjectedStageObject,
  sceneId: string, current: () => boolean, close: () => void, properties: () => void,
) {
  const { t } = ctx.settings;
  const root = element("section", "object-inspector");
  root.role = "dialog";
  root.tabIndex = -1;
  root.dataset.objectId = object.objectId;
  const localized = object.props?.[ctx.settings.getLocale() === "zh-CN" ? "pm:labelZh" : "pm:labelEn"];
  const title = typeof localized === "string" && localized.trim() ? localized.trim() : object.label;
  root.setAttribute("aria-label", title);
  const header = element("div", "oi-head");
  const name = element("strong", "oi-clip", title);
  name.title = title;
  const dismiss = button(t("inspect.close"), "close", true);
  dismiss.onclick = close;
  header.append(icon("cube"), name, dismiss);

  const tabs = element("div", "oi-tabs");
  const body = element("div", "oi-body");
  const status = element("p", "oi-note");
  status.role = "status";
  const form = element("form", "oi-prompt");
  const prompt = element("input", "oi-input");
  prompt.placeholder = t("inspect.prompt");
  prompt.setAttribute("aria-label", prompt.placeholder);
  prompt.autocomplete = "off";
  const submit = button(t("inspect.send"), "send", true);
  submit.type = "submit";
  const send = createPromptSender(ctx, object, sceneId, current, close);
  const syncSubmit = () => { submit.disabled = prompt.disabled || prompt.readOnly || !prompt.value.trim(); };
  prompt.oninput = syncSubmit;
  syncSubmit();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !current() || !canEdit(ctx, snap)) return;
    prompt.readOnly = true;
    syncSubmit();
    try {
      await send(prompt.value);
    } catch {
      status.textContent = t("inspect.sendError");
    } finally {
      prompt.readOnly = false;
      syncSubmit();
    }
  };
  form.append(prompt, submit);
  root.append(header, tabs, body, status, form);

  const controls = controlsFor(ctx, snap, object);
  const rows = new Map<Control, () => void>();
  const pending = new Map<Control, { value: number }>();
  const displayed = (item: Control) => pending.get(item)?.value ?? item.current;
  let panel: Panel = "feel";
  let lifetime = new AbortController();
  const reset = button(t("inspect.reset"), "reset");

  function refresh() {
    const readonly = !canEdit(ctx, snap);
    prompt.disabled = readonly;
    syncSubmit();
    root.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(input => { input.disabled = readonly; });
    reset.disabled = readonly || controls.every(item => displayed(item) === item.initial);
    if (readonly && !prompt.readOnly) status.textContent = t("inspect.unavailable");
    else if (status.textContent === t("inspect.unavailable")) status.textContent = "";
  }

  async function edit(control: Control, value: number, gesture: string) {
    if (!current() || !canEdit(ctx, snap)) return;
    const request = { value };
    pending.set(control, request);
    rows.get(control)?.();
    refresh();
    const latest = () => current() && pending.get(control) === request;
    const result = await applyControl(ctx, snap, control, value, gesture, latest).catch(() => null);
    if (!latest()) return;
    pending.delete(control);
    if (result) control.current = result.value;
    rows.get(control)?.();
    status.textContent = !result ? t("inspect.failed") : result.confirmed ? "" : t("inspect.unconfirmed");
    refresh();
  }

  function suggest(text: string) {
    if (!prompt.value) prompt.value = text;
    syncSubmit();
    prompt.focus();
  }

  function renderFeel() {
    if (!controls.length) {
      body.append(element("p", "oi-note", t("inspect.emptyFeel")));
      return;
    }
    let shared = false;
    for (const item of controls) {
      if (item.shared && !shared) {
        body.append(element("p", "oi-note", t("inspect.shared")));
        shared = true;
      }
      const label = element("label", "oi-slider");
      const title = element("span", "oi-clip", item.label);
      title.title = item.label;
      const output = element("span", "oi-value");
      const input = element("input", "oi-range");
      input.type = "range";
      input.dataset.key = item.key;
      input.setAttribute("aria-label", item.label);
      input.min = String(item.min);
      input.max = String(item.max);
      input.step = String(item.step);
      const paint = () => {
        output.textContent = input.value;
        const percent = 100 * (input.valueAsNumber - item.min) / (item.max - item.min || 1);
        input.style.setProperty("--filled", `${percent}%`);
      };
      const sync = () => {
        input.value = String(displayed(item));
        paint();
      };
      sync();
      rows.set(item, sync);
      let gesture: string | undefined;
      input.oninput = () => {
        gesture ??= crypto.randomUUID();
        void edit(item, input.valueAsNumber, gesture);
      };
      input.onchange = () => { gesture = undefined; };
      label.append(title, output, input,
        element("span", "oi-note", t("inspect.saved", { value: item.initial })),
        element("span", "oi-note", item.min + " – " + item.max));
      body.append(label);
    }
    reset.onclick = () => {
      for (const item of controls) {
        if (displayed(item) !== item.initial) void edit(item, item.initial, crypto.randomUUID());
      }
    };
    body.append(reset);
  }

  function renderVisual() {
    const slot = boundSlot(object, snap.assetsManifest?.slots ?? []);
    const material = object.props?.["pm:material"];
    const generated = material === "procedural-pbr" || material === "procedural";
    if (generated) body.append(element("strong", "oi-asset", t(material === "procedural-pbr" ? "inspect.pbr" : "inspect.material")));
    if (slot) {
      body.append(element("p", "oi-note", t("inspect.slot")));
      const localized = ctx.settings.getLocale() === "zh-CN" && /\p{Script=Han}/u.test(slot.label);
      const asset = element("strong", "oi-asset", localized ? slot.label : slot.adoptedPath.split("/").pop());
      asset.title = `${slot.slotId} · ${slot.adoptedPath}`;
      body.append(asset);
      if (ctx.assets.isVisualSlotKind(slot.kind)) {
        const jump = button(t("inspect.workshop"), "jump");
        jump.onclick = () => {
          if (!current() || ctx.state.stage.selectedObject?.assetSlotId !== slot.slotId) return;
          close();
          ctx.state.stage.creatorTarget = { tab: "assets", slotId: slot.slotId };
          ctx.assets.selectVisualCategory();
          ctx.shell.setActiveTab("assets");
          ctx.assets.renderAssetsPanel();
          const card = ctx.dom.assetSlotGrid.querySelector<HTMLElement>(".creator-target-focus");
          if (card) {
            card.tabIndex = -1;
            card.focus({ preventScroll: true });
            card.scrollIntoView({ block: "nearest" });
          }
        };
        body.append(jump);
      }
    } else if (!generated || object.assetSlotId) {
      body.append(element("p", "oi-note", t(object.assetSlotId ? "inspect.missing" : "inspect.noSlot")));
    }
    const restyle = button(t("inspect.restyle"), "restyle");
    restyle.onclick = () => suggest(t("inspect.restylePrompt"));
    body.append(restyle);
    if (!generated && !ctx.settings.getEffectiveMediaCapabilities().model3dAvailable) {
      body.append(element("p", "oi-note", t("inspect.offline")));
    }
    if (object.editableProps?.length) {
      const more = button(t("inspect.properties"), "jump");
      more.onclick = properties;
      body.append(more);
    }
  }

  function show(next: Panel) {
    lifetime.abort();
    lifetime = new AbortController();
    panel = next;
    rows.clear();
    body.replaceChildren();
    for (const tab of tabs.querySelectorAll("button")) {
      tab.setAttribute("aria-pressed", String(tab.dataset.panel === next));
    }
    if (panel === "feel") renderFeel();
    if (panel === "visual") renderVisual();
    if (panel === "audio") void renderAudio(ctx, snap, object, body, lifetime.signal, () => suggest(t("inspect.swapPrompt")));
    body.scrollTop = 0;
    refresh();
  }

  for (const key of ["feel", "visual", "audio"] as const) {
    const tab = button(t(`inspect.${key}`));
    tab.dataset.panel = key;
    tab.onclick = () => { if (panel !== key) show(key); };
    tabs.append(tab);
  }
  show("feel");
  function update(next: ProjectedStageObject) {
    const changed = (panel === "audio" && next.props?.["pm:audio"] !== object.props?.["pm:audio"]) ||
      (panel === "visual" && next.props?.["pm:material"] !== object.props?.["pm:material"]);
    object = next;
    if (changed) show(panel);
  }
  return { root, refresh, update, dispose: () => lifetime.abort() };
}
