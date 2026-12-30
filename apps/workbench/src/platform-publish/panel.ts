import type { PublishTarget } from "@pressmake/protocol";
import type { CloudPublishPanelOptions } from "../cloud-publish/cloud-publish-panel.js";
import type { I18nKey } from "../i18n.js";
import type { PublishFailure, PublishSettings } from "../types.js";
import { PublishState } from "./state.js";

type Key = Extract<I18nKey, `platform.${string}`>;
const errors: Partial<Record<PublishFailure, Key>> = {
  STALE_TARGET: "platform.stale", SEAL_REQUIRED: "platform.seal", DESTINATION_EXISTS: "platform.exists",
  INVALID_REQUEST: "platform.invalid", PORT_CLOSED: "platform.service", SIGN_IN: "platform.signin",
  TIMEOUT: "platform.timeout", NETWORK: "platform.network", NO_H5: "platform.noH5", NO_TOOL: "platform.tool",
  DUPLICATE: "platform.unknown", UNCONFIRMED: "platform.unknown", UNSUPPORTED_TARGET: "platform.web",
};
const targets: PublishTarget[] = ["taptap-h5", "wechat-minigame", "douyin-minigame"];
const mounted = new WeakMap<CloudPublishPanelOptions, { root: HTMLDetailsElement; state: PublishState }>();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function button(id: string, text: string, click: () => void, primary = false) {
  const node = el("button", text, primary ? "pp-primary" : "");
  node.dataset.ppAction = id;
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}

// Reuse the disclosure across unrelated cloud auth, cover and readiness renders.
export function mountPlatformPublish(list: HTMLElement, opts: CloudPublishPanelOptions) {
  if (!opts.platformPublish) return;
  const previous = mounted.get(opts);
  if (previous) {
    previous.state.sync();
    list.append(previous.root);
    return;
  }
  const { t } = opts;
  const root = el("details", "", "platform-publish");
  const summary = el("summary", t("platform.title"));
  const body = el("div", "", "pp-body");
  const group = el("div", "", "pp-targets");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", t("platform.target"));
  const status = el("div", "", "pp-status");
  status.setAttribute("role", "status");
  const more = el("div", "", "pp-more");
  const info = el("div", "", "pp-info");
  const actions = el("div", "", "pp-actions");
  const state = new PublishState(() => opts.isModalOpen?.() === false || !root.isConnected || !root.open ? null : opts.getTarget(),
    opts.platformPublish, render);
  mounted.set(opts, { root, state });
  for (const target of targets) {
    const choice = button(target, t(`platform.${target}`), () => {
      details.open = settings.open = false;
      void state.select(target);
    });
    group.append(choice);
  }
  group.addEventListener("keydown", e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = (targets.indexOf(state.target) + (e.key === "ArrowLeft" ? 2 : 1)) % targets.length;
    const choice = group.children[next] as HTMLButtonElement;
    choice.focus();
    choice.click();
  });
  const details = el("details");
  const settings = el("details");
  const data = el("div", "", "pp-data");
  const fields = el("div", "", "pp-fields");
  details.append(el("summary", t("platform.details")), data);
  settings.append(el("summary", t("platform.settings")), fields);
  more.append(details, settings);
  body.append(group, status, info, more, actions);
  root.append(summary, body);
  list.append(root);

  // Keep the live controls and caret in place while typing. The developer portal uses no receipt.
  function syncConfigActions() {
    if (state.busy || !state.plan) return;
    for (const button of actions.querySelectorAll("button")) {
      if (button.dataset.ppAction === "developer") continue;
      button.disabled = state.needsSave || state.plan.readiness !== "exportable";
    }
  }

  function renderSettings() {
    const orientation = el("select");
    for (const value of ["auto", "landscape", "portrait"] as const) {
      const option = el("option", t(`platform.${value}`));
      option.value = value;
      orientation.append(option);
    }
    orientation.value = state.draft.orientation ?? "auto";
    function field(label: Key, control: HTMLInputElement | HTMLSelectElement) {
      const row = el("label", t(label));
      control.disabled = !!state.busy;
      row.append(control);
      fields.append(row);
    }
    function id(key: "appId" | "devId", label: Key) {
      const input = el("input");
      input.value = state.draft[key] ?? "";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.maxLength = 34;
      field(label, input);
      return input;
    }
    fields.replaceChildren(el("span", t("platform.optional")));
    field("platform.orient", orientation);
    const app = id("appId", "platform.id");
    const dev = state.target === "taptap-h5" ? id("devId", "platform.dev") : null;
    function readSettings(trim = false): PublishSettings {
      const value = orientation.value;
      const appId = trim ? app.value.trim() : app.value;
      const devId = trim ? dev?.value.trim() : dev?.value;
      return {
        ...(value === "portrait" || value === "landscape" ? { orientation: value } : {}),
        ...(appId ? { appId } : {}),
        ...(devId ? { devId } : {}),
      };
    }
    function syncDraft() {
      state.draft = readSettings();
      syncConfigActions();
    }
    fields.oninput = fields.onchange = syncDraft;
    const save = button("save", t("platform.save"), () => void state.run("saveConfig", readSettings(true)));
    save.disabled = !!state.busy;
    fields.append(save);
    return syncDraft;
  }

  function renderDetails() {
    const bytes = opts.formatBytes ?? ((n: number) => n + " B");
    data.replaceChildren();
    const plan = state.plan;
    if (!plan) return;
    const names: Record<string, Key> = { main: "platform.main", play: "platform.play", total: "platform.total",
      zip: "platform.zip", raw: "platform.raw" };
    function row(label: string, value: string) {
      const line = el("div", "", "pp-line");
      line.append(el("span", label), el("span", value));
      data.append(line);
    }
    for (const item of plan.budgets) {
      row(names[item.name] ? t(names[item.name]!) : item.name, bytes(item.bytes) + (item.limit ? " / " + bytes(item.limit) : ""));
    }
    if (state.receipt) row(state.receipt.fileCount + " " + t("platform.files"), bytes(state.receipt.bytes));
    const fixes = new Set<Key>();
    for (const issue of plan.issues) {
      if (issue.relativePath && !issue.code.startsWith("OVER_")) {
        row(issue.relativePath, issue.actual ? bytes(issue.actual) : "");
      }
      if (issue.fixKey === "platform.reduceBytes") fixes.add("platform.reduce");
      else if (issue.code === "INVALID_APP_ID") fixes.add("platform.invalid");
      else if (issue.code === "APP_ID_MISSING") fixes.add("platform.missingId");
      else if (issue.code.startsWith("DISTRIBUTION_")) fixes.add("platform.check");
      else if (issue.blocks.includes("export")) fixes.add("platform.web");
      else if (issue.code.startsWith("CHECK_")) fixes.add("platform.deviceFix");
      if (issue.code === "CHECK_RIGHTS") fixes.add(state.target === "taptap-h5" ? "platform.store" : "platform.rights");
    }
    for (const fix of fixes) data.append(el("p", t(fix)));
  }

  function render() {
    const { plan, busy, receipt, error, target, capabilities } = state;
    const active = document.activeElement;
    const focus = active instanceof HTMLElement && root.contains(active) ? active.dataset.ppAction : undefined;
    for (const item of group.querySelectorAll("button")) {
      item.setAttribute("aria-pressed", String(item.dataset.ppAction === target));
    }
    const current = opts.getTarget();
    const stale = error === "STALE_TARGET";
    const ready = plan?.readiness === "exportable";
    const label = busy === "inspect" || busy === "saveConfig" ? "checking" : receipt ? "device" : ready ? "ready" : "needs";
    status.dataset.state = label;
    status.replaceChildren(el("strong", t(`platform.${label}`)), el("span", current ?
      t("platform.revision") + " " + (current.abSide ? current.abSide + " · " : "") + "v" + current.revision : ""));
    actions.replaceChildren();
    info.replaceChildren();
    if (error) info.append(el("p", t(errors[error] ?? "platform.failed"), "pp-error"));
    else if (state.message === "upload") info.append(el("p", t("platform.sent")));
    else if (label !== "checking") info.append(el("p", t(receipt ? "platform.exported" : "platform.experimental")));
    more.hidden = !plan;
    if (stale || !plan) details.open = settings.open = false;
    renderDetails();
    const syncDraft = renderSettings();
    function run(action: "export" | "reveal" | "openTool" | "preview" | "upload", option?: "pick") {
      // Recheck the visible values even if the browser filled a control without an input event.
      syncDraft();
      void state.run(action, undefined, option);
    }
    if (busy) {
      if (busy === "preview" || busy === "upload" || busy === "openTool") {
        actions.append(button("cancel", t("platform.cancel"), () => state.cancel()));
      } else if (busy !== "inspect") actions.append(el("span", t("platform.working")));
    } else if (!plan) {
      actions.append(button("retry", t("platform.retry"), () => void state.select(target)));
    } else if (!receipt) {
      actions.append(button("export", t("platform.export"), () => run("export"), true));
    } else {
      const finder = document.getElementById("appWindow")?.dataset.platform === "darwin";
      actions.append(button("reveal", t(finder ? "platform.show" : "platform.folder"), () => run("reveal"), true));
      if (capabilities?.openTool) actions.append(button("open", t("platform.open"), () => run("openTool")));
      else if (finder && target !== "taptap-h5") {
        actions.append(button("pick", t("platform.pick"), () => run("openTool", "pick")));
      }
      actions.append(button("developer", t("platform.developer"), () => void state.run("portal")));
      for (const action of ["preview", "upload"] as const) {
        if (capabilities?.[action] && !(action === "upload" && state.message === "upload")) {
          actions.append(button(action, t(`platform.${action}`) + " " + t(`platform.${target}`), () => run(action)));
        }
      }
    }
    syncConfigActions();
    if (plan && target !== "taptap-h5" && !busy && (!capabilities?.openTool || (receipt && target === "douyin-minigame"))) {
      const guide = el("p", t(capabilities?.tool === "tmaOnly" ? "platform.tma" :
        capabilities?.openTool || capabilities?.tool === "manual" ? "platform.import" : "platform.manual"));
      if (!capabilities?.openTool) guide.append(" ", button("download", t("platform.download"), () => void state.run("portal", undefined, "download")));
      info.append(guide);
    }
    if (focus) (root.querySelector<HTMLButtonElement>('[data-pp-action="' + focus + '"]') ??
      group.querySelector<HTMLButtonElement>('[aria-pressed="true"]'))?.focus({ preventScroll: true });
  }

  const observer = new MutationObserver(() => {
    if (!root.isConnected || opts.isModalOpen?.() === false) {
      observer.disconnect();
      state.close();
      root.open = false;
      mounted.delete(opts);
    } else state.sync();
  });
  root.addEventListener("toggle", () => {
    observer.disconnect();
    if (!root.open) return state.close();
    const modal = root.closest("#cloud-publish-modal");
    if (modal) observer.observe(modal, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-hidden"] });
    void state.select(state.target);
  });
}
