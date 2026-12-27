import {
  PreviewMomentSchema, samePreviewIdentity, type PreviewMoment, type PreviewObservation,
} from "@pressmake/protocol/studio";
import { changedNumber, dragMotion, type StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import type { CreateTranslator } from "./i18n.js";
import { button, node, visible } from "./workspace-view.js";

export function currentMoment(s: StudioRuntimeSnapshot, m: PreviewMoment) {
  const p = s.activePreview;
  return !!p && p.build.projectId === s.projectId && m.revision === p.revision &&
    p.revision === s.draftRevision && Date.parse(p.expiresAt) > Date.now() &&
    "buildId" in p.mount.identity && samePreviewIdentity(m.identity, p.mount.identity);
}

export function describeMoment(tr: CreateTranslator, rev: number, data: PreviewObservation) {
  const {t} = tr;
  const point = ({x, y}: typeof data.to) => {
    const col = x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : "middle";
    const row = y < 1 / 3 ? "top" : y > 2 / 3 ? "bottom" : "center";
    return t(`moment.${row}.${col}`);
  };
  const to = point(data.to);
  const from = data.action === "drag" ? point(data.from) : "";
  const action = data.action === "drag" && from === to ? "nearby" : data.action;
  const motion = data.action === "drag" && dragMotion(data.from, data.to, data.viewport.width, data.viewport.height);
  const parts = ["v" + rev, motion ? t(`moment.${motion.extent}`, {from, direction: t(`moment.${motion.direction}`)})
    : t(`moment.${action}`, {from, to})];
  if (data.action !== "point") {
    const {before, after} = data;
    const pair = changedNumber(before?.declared, after?.declared);
    const index = before?.declared?.findIndex((v, i) => v != null &&
      after?.declared?.[i] != null && after.declared[i] !== v) ?? -1;
    if (before?.score !== undefined && after?.score !== undefined && before.score !== after.score)
      parts.push(t("moment.score") + " " + tr.formatNumber(before.score) + " → " + tr.formatNumber(after.score));
    else if (pair) parts.push(pair.map(tr.formatNumber).join(" → "));
    else if (before?.phase && after?.phase && before.phase !== after.phase)
      parts.push(t(`moment.${before.phase}`) + " → " + t(`moment.${after.phase}`));
    else if (index >= 0) parts.push(t("moment.outcome"));
    else if ((["playerX", "playerY"] as const).some(key =>
      before?.[key] !== undefined && after?.[key] !== undefined && before[key] !== after[key]))
      parts.push(t("moment.moved"));
  }
  return parts.join(" · ");
}

// Match a successful diff to the *same* author job, even after a refresh.
// A restored copy, another branch or an unrelated edit cannot inherit the mark.
export function comparedMoment(s: StudioRuntimeSnapshot, before: number, after: number) {
  const job = s.revisions[after];
  if (!job || job.parentRevision !== before) return;
  const original = s.revisions[before]?.buildId;
  if (!original) return;
  return s.messages.find(m => m.role === "user" && m.jobId === job.jobId &&
    m.revision === before && m.meta?.observation?.buildId === original)?.meta?.observation?.data;
}

export function momentLayer(wrap: HTMLElement, tr: () => CreateTranslator,
  current: () => StudioRuntimeSnapshot, attach: (m: PreviewMoment) => void) {
  const doc = wrap.ownerDocument;
  const layer = node(doc, "div", "vs-moment-layer");
  const mark = node(doc, "span", "vs-mark");
  mark.setAttribute("aria-hidden", "true");
  layer.appendChild(mark);
  const tip = node(doc, "div", "vs-moment-tip");
  const label = node(doc, "span");
  const dismiss = button(doc, "×", clear);
  tip.appendChild(label);
  tip.appendChild(dismiss);
  wrap.appendChild(layer);
  wrap.appendChild(tip);
  let choosing = false;
  let shown: PreviewObservation | undefined;
  let draft: PreviewObservation | undefined;
  function clear() {
    choosing = false;
    shown = undefined;
    render();
  }
  function render() {
    const data = shown ?? draft;
    visible(layer, choosing || !!data);
    visible(tip, choosing || !!shown);
    visible(mark, !!data && !choosing);
    layer.style.pointerEvents = choosing ? "auto" : "none";
    dismiss.setAttribute("aria-label", tr().t("compare.close"));
    label.textContent = tr().t(choosing ? "moment.choose" : "moment.revisit");
    if (data) {
      mark.style.left = data.to.x * 100 + "%";
      mark.style.top = data.to.y * 100 + "%";
    }
  }
  function select(observation: PreviewObservation) {
    const p = current().activePreview;
    if (!p) return;
    const result = PreviewMomentSchema.safeParse({identity: p.mount.identity, revision: p.revision, observation});
    if (!result.success || !currentMoment(current(), result.data)) return;
    clear();
    attach(result.data);
  }
  layer.addEventListener("click", e => {
    if (!choosing || !e.isTrusted) return;
    const {width, height, top, left} = layer.getBoundingClientRect();
    const x = Math.round((e.clientX - left) / width * 1000) / 1000;
    const y = Math.round((e.clientY - top) / height * 1000) / 1000;
    select({action: "point", viewport: {width: Math.round(width), height: Math.round(height)}, to: {x, y}});
  });
  clear();
  return {
    clear, render, select,
    draft(data?: PreviewObservation) {
      if (draft !== data) { draft = data; render(); }
    },
    cancelChoice() { if (choosing) clear(); },
    choose() { choosing = true; shown = undefined; render(); },
    show(data: PreviewObservation) { choosing = false; shown = data; render(); },
  };
}
