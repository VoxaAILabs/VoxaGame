import type { StudioChatMessage, StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import type { CreateTranslator, CreateMessageKey } from "./i18n.js";
import { node, button, visible } from "./workspace-view.js";

const milestones: Record<string, CreateMessageKey> = {
  "project.created": "stage.created",
  "request.hidden": "stage.private",
  "revision.changed": "stage.changed",
  "boot.passed": "stage.passed",
  "task.completed": "stage.complete",
  "task.failed": "stage.failed",
  "repair.available": "stage.issue",
  "repair.requested": "stage.repairing",
  "publish.completed": "stage.published",
  "release.published": "stage.published",
  "project.published": "stage.published",
};
export function messageList(
  root: HTMLElement,
  stream: HTMLElement,
  tr: () => CreateTranslator,
  actions: {
    preview: (revision: number) => void;
    restore: (revision: number) => void;
    repair: (id: string, revision: number) => void;
    compare: (before: number, after: number) => void;
    more: () => void;
  },
) {
  const doc = root.ownerDocument;
  const captures = new Map<number, { url: string; buildId: string }>();
  const rows = new Map<string, { el: HTMLElement; message: StudioChatMessage; locale: string }>();
  const latest = button(
    doc,
    "",
    () => {
      stream.scrollTop = stream.scrollHeight;
      visible(latest, false);
    },
    "vs-latest",
  );
  const more = button(doc, "", actions.more, "vs-more");
  root.appendChild(more);
  stream.parentNode?.appendChild(latest);
  const nearBottom = () => stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;
  const onScroll = () => visible(latest, !nearBottom());
  stream.addEventListener("scroll", onScroll);
  visible(latest, false);
  function fill(el: HTMLElement, m: StudioChatMessage) {
    const { t, locale } = tr();
    const expanded = el.querySelector("details")?.open;
    const meta = m.meta;
    const before = meta?.beforeRevision,
      after = meta?.afterRevision;
    const key = meta?.releaseId ? "stage.published" : meta?.key ? milestones[meta.key] : undefined;
    const text = key
      ? t(key, { rev: m.revision ?? after ?? "–", count: Number(meta?.args?.count ?? meta?.files?.length ?? 0) })
      : m.text;
    el.textContent = "";
    el.appendChild(node(doc, "div", "vs-body", text));
    if (meta?.files?.length || meta?.error) {
      const details = node(doc, "details");
      if (expanded) details.open = true;
      details.appendChild(
        node(
          doc,
          "summary",
          "",
          meta.files?.length
            ? t("stage.files", { count: meta.files.length + (meta.omitted ?? 0) })
            : t("stage.details"),
        ),
      );
      for (const file of meta.files ?? [])
        details.appendChild(
          node(doc, "div", "vs-file", { add: "+", edit: "~", delete: "−" }[file.op] + " " + file.path),
        );
      if (meta.omitted) details.appendChild(node(doc, "small", "", t("stage.more", { count: meta.omitted })));
      if (meta.error) details.appendChild(node(doc, "code", "", meta.error.code));
      el.appendChild(details);
      if (meta.error?.repairable && meta.error.diagnosticId && m.revision) {
        const id = meta.error.diagnosticId;
        el.appendChild(node(doc, "small", "", t("stage.cost")));
        el.appendChild(
          button(doc, t("stage.fix"), () => actions.repair(id, m.revision!), "vs-primary", "repair-btn"),
        );
      }
    }
    if (before && after && before !== after) {
      const pair = node(doc, "div", "vs-pair");
      pair.setAttribute("data-testid", "revision-pair");
      for (const rev of [before, after]) {
        const item = button(doc, "", () => actions.preview(rev), "vs-side");
        // The workspace DTO has no per-revision screenshots. Never label a shared cover as two captures.
        const art = node(doc, "span", "vs-version", "v" + rev);
        art.setAttribute("data-version-art", String(rev));
        item.appendChild(art);
        item.appendChild(node(doc, "small", "", t(rev === before ? "stage.before" : "stage.after") + " · v" + rev));
        pair.appendChild(item);
      }
      el.appendChild(pair);
      el.appendChild(button(doc, t("compare.title"), () => actions.compare(before, after), "vs-btn"));
      el.appendChild(button(doc, t("stage.restore", { rev: before }), () => actions.restore(before), "vs-muted"));
    }
    rows.set(m.id, { el, message: m, locale });
  }
  function paint(rev: number) {
    const shot = captures.get(rev);
    for (const el of Array.from(root.querySelectorAll('[data-version-art="' + rev + '"]'))) {
      if (!shot) {
        el.textContent = "v" + rev;
        continue;
      }
      if (el.querySelector("img")?.src === shot.url) continue;
      const img = node(doc, "img");
      img.src = shot.url;
      img.alt = "v" + rev;
      el.textContent = "";
      el.appendChild(img);
    }
  }
  function drop(rev: number) {
    const prior = captures.get(rev);
    if (prior) {
      URL.revokeObjectURL(prior.url);
      captures.delete(rev);
      paint(rev);
    }
  }
  function capture(rev: number, buildId: string, blob: Blob) {
    drop(rev);
    if (captures.size >= 6) drop(captures.keys().next().value!);
    captures.set(rev, { url: URL.createObjectURL(blob), buildId });
    paint(rev);
  }
  function update(s: StudioRuntimeSnapshot) {
    const { locale, t } = tr();
    more.textContent = t("home.earlier");
    latest.textContent = "↓  " + t("home.latest");
    const oldHeight = stream.scrollHeight,
      oldTop = stream.scrollTop,
      follow = nearBottom();
    const first = root.querySelector("article")?.getAttribute("data-message-id");
    visible(more, !!s.workspace?.messages.nextCursor);
    const keep = new Set(s.messages.map((m) => m.id));
    for (const [id, row] of rows)
      if (!keep.has(id)) {
        root.removeChild(row.el);
        rows.delete(id);
      }
    for (const [i, m] of s.messages.entries()) {
      const prior = rows.get(m.id);
      if (prior?.message === m && prior.locale === locale) continue;
      const el = prior?.el ?? node(doc, "article", "vs-message vs-" + m.role);
      el.setAttribute("data-testid", "msg-" + m.role);
      el.setAttribute("data-message-id", String(m.messageId ?? m.id));
      fill(el, m);
      if (!prior) {
        const next = root.childNodes[i + 1];
        if (next && root.insertBefore) root.insertBefore(el, next);
        else root.appendChild(el);
      }
    }
    for (const [rev, shot] of captures) {
      if (s.revisions[rev]?.buildId !== shot.buildId) drop(rev);
      else paint(rev);
    }
    if (first && first !== s.messages[0]?.id && keep.has(first))
      stream.scrollTop = oldTop + stream.scrollHeight - oldHeight;
    else if (follow && !s.userInputActive) stream.scrollTop = stream.scrollHeight;
    onScroll();
  }
  return {
    update,
    capture,
    hasCapture: (rev: number) => captures.has(rev),
    dispose() {
      stream.removeEventListener("scroll", onScroll);
      rows.clear();
      for (const rev of captures.keys()) drop(rev);
    },
  };
}
