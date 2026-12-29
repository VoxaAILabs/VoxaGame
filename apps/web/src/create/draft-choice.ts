import { scanTextForSecrets } from "@pressmake/cloud-contract";
import { describeModelChoice } from "@pressmake/studio-ui/runtime";
import type { CreationDraft } from "./creation-drafts.js";
import { button, node } from "./elements.js";
import { effortLabels, englishEffortLabels, type CreateTranslator } from "./i18n.js";

export function showDraftChoice(banner: HTMLElement, tr: CreateTranslator, incoming: CreationDraft,
  template: string | undefined, choose: (useIncoming: boolean) => void,
  receipt: "checking" | "confirmed" | (() => void) | undefined) {
  const doc = banner.ownerDocument;
  const zh = tr.locale === "zh-CN";
  const copy = zh ? {
    title: "登录前的草稿", keep: "保留原草稿", use: "使用这份草稿",
    guidance: "下方已保存的账号草稿未受影响，", next: "请先选择一份再开始创作。",
    confirmed: "上次请求已提交。", open: "打开原项目",
    pending: "上次请求可能已提交。使用这份草稿将停止核对。",
  } : {
    title: "Draft from before sign-in", keep: "Keep saved draft", use: "Use this draft",
    guidance: "Your saved account draft below is safe. ", next: "Choose one before creating.",
    confirmed: "Your last request was received.", open: "Open project",
    pending: "Your last request may have gone through. Using this draft stops the check.",
  };
  const box = node(doc, "div", "vs-draft-choice");
  box.style.cssText = "width:min(100%,704px);min-width:0;padding:16px 18px;border-radius:16px;" +
    "background:var(--vs-rail);box-shadow:inset 0 0 0 1px var(--vs-highlight);text-align:left;overflow-wrap:anywhere;color:var(--vs-text)";
  const head = node(doc, "div");
  head.style.cssText = "display:flex;flex-wrap:wrap;gap:2px 12px;align-items:baseline;justify-content:space-between";
  head.appendChild(node(doc, "strong", "", copy.title));
  const model = incoming.model;
  const name = model.mode === "auto" ? tr.t("model.auto") : describeModelChoice(model).title;
  const effort = (zh ? effortLabels : englishEffortLabels)[model.effort] ?? model.effort;
  const meta = [template, incoming.engine === "phaser-2d" ? "2D" : "3D", name, effort].filter(Boolean);
  head.appendChild(node(doc, "small", "", meta.join(" · ")));
  box.appendChild(head);
  if (incoming.text) {
    const preview = node(doc, "p", "", scanTextForSecrets(incoming.text).length ? tr.t("draft.sensitive") : incoming.text);
    preview.style.cssText = "margin-top:6px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:6em;overflow:auto";
    box.appendChild(preview);
  }
  const guidance = node(doc, "small");
  guidance.style.marginTop = "8px";
  guidance.appendChild(node(doc, "span", "", copy.guidance));
  const next = node(doc, "span", "", copy.next);
  next.style.cssText = "display:inline-block;max-width:100%";
  guidance.appendChild(next);
  box.appendChild(guidance);
  if (receipt) {
    const note = node(doc, "small");
    note.style.cssText = "margin-top:4px;display:flex;align-items:center;gap:8px;justify-content:space-between";
    note.appendChild(node(doc, "span", "", receipt === "checking" ? tr.t("draft.checking")
      : receipt === "confirmed" ? copy.confirmed : copy.pending));
    if (typeof receipt === "function") {
      const check = button(doc, tr.t("draft.lookup"), receipt, "vs-btn", "check-draft");
      check.style.cssText = "min-height:44px;white-space:nowrap;padding-inline:8px;color:var(--vs-text)";
      note.appendChild(check);
    }
    box.appendChild(note);
  }
  const actions = node(doc, "div");
  actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:14px";
  const keep = button(doc, receipt === "confirmed" ? copy.open : copy.keep, () => choose(false), "vs-btn", "keep-saved-draft");
  const use = button(doc, copy.use, () => choose(true), "vs-btn", "use-incoming-draft");
  for (const action of [keep, use]) {
    action.style.cssText = "min-height:44px;white-space:nowrap;flex:1 1 110px;max-width:164px;padding-inline:8px;box-shadow:inset 0 0 0 1px var(--vs-highlight)";
    action.disabled = receipt === "checking";
    if (action.disabled) {
      action.style.opacity = "1";
      action.style.color = "var(--vs-muted)";
    }
    actions.appendChild(action);
  }
  box.appendChild(actions);
  banner.appendChild(box);
}
