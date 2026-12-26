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
  let published: { revision: number; url: string } | undefined;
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
    const count = Number(meta?.args?.count ?? meta?.files?.length ?? 0);
    const text = key
      ? t(key, { rev: m.revision ?? after ?? "–", count })
      : m.text;
    el.textContent = "";
    const suggestion = meta?.key === "review.suggestion" || (m.role === "assistant" && m.jobId?.startsWith("review_"));
    const body = node(doc, "div", "vs-body");
    if (suggestion) {
      body.setAttribute("data-suggestion", "");
      body.appendChild(node(doc, "span", "vs-suggestion-label", t("stage.suggestion")));
    }
    body.appendChild(node(doc, "span", "", text));
    el.appendChild(body);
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
        // Keep a version label when no image belongs to this exact build.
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
    const shot = captures.get(rev) ?? (published?.revision === rev ? published : undefined);
    for (const el of Array.from(root.querySelectorAll('[data-version-art="' + rev + '"]'))) {
      if (!shot) {
        el.textContent = "v" + rev;
        continue;
      }
      if (el.querySelector("img")?.getAttribute("src") === shot.url) continue;
      const img = node(doc, "img");
      img.alt = "v" + rev;
      img.addEventListener("error", () => {
        if (img.parentNode === el) el.textContent = "v" + rev;
      }, { once: true });
      img.src = shot.url;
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
  function followTail(follow: boolean) {
    if (follow) stream.scrollTop = stream.scrollHeight;
    onScroll();
  }
  function update(s: StudioRuntimeSnapshot, follow: boolean) {
    const { locale, t } = tr();
    more.textContent = t("home.earlier");
    latest.textContent = "↓  " + t("home.latest");
    const oldHeight = stream.scrollHeight,
      oldTop = stream.scrollTop;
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
    const release = s.workspace?.published;
    const coverUrl = s.workspace?.project.coverUrl;
    const previous = published;
    published = release?.cover && coverUrl && s.revisions[release.revision]?.buildId === release.cover.buildId
      ? { revision: release.revision, url: coverUrl + "?digest=" + release.cover.digest } : undefined;
    if (previous && previous.revision !== published?.revision) paint(previous.revision);
    if (published) paint(published.revision);
    for (const [rev, shot] of captures) {
      if (s.revisions[rev]?.buildId !== shot.buildId) drop(rev);
      else paint(rev);
    }
    if (first && first !== s.messages[0]?.id && keep.has(first)) {
      stream.scrollTop = oldTop + stream.scrollHeight - oldHeight;
      onScroll();
    } else followTail(follow);
  }
  return {
    update,
    nearBottom,
    followTail,
    capture,
    hasCapture: (rev: number) => captures.has(rev),
    dispose() {
      stream.removeEventListener("scroll", onScroll);
      rows.clear();
      published = undefined;
      for (const rev of captures.keys()) drop(rev);
    },
  };
}
