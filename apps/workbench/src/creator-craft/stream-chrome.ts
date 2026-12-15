/**
 * Wave 1B Apple Craft — Pure-DOM Creation Stream Chrome Helpers
 * Zero innerHTML: builds icons and structured metadata exclusively via DOM APIs.
 */

import { tr } from "../i18n/runtime-locale.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export type CraftVerifyStatus =
  | "passed"
  | "pending_visual"
  | "needs_refinement"
  | "legacy"
  | "unchecked"
  | "failed";

/** Preserve the original transcript in the disclosure if it includes tool output. */
export function splitStreamText(text: string): { prose: string; trace: string } {
  // Match incomplete payloads immediately, before their last streaming chunk.
  const payload = /(?:\{|\[\s*(?:[\[{"\d]|$)|^\s*"[^"]+"\s*:|^\s*[}\]])/;
  const command = /^(?:[$%>]\s|(?:stdout|stderr|command|output|tool[_ ]?(?:result|call)|exit code)\s*[:=]|\[?(?:INFO|DEBUG|WARN|ERROR)\]?\s)/i;
  const shell = /^(?:(?:env|sudo)\s+)?(?:bash|zsh|sh|node|npm|pnpm|npx|git|python3?|curl|cat|ls|rg|cd|sed|grep|echo|mkdir)\s+\S/;
  const prose: string[] = [];
  const trace: string[] = [];
  let inFence = false;
  let output = false;
  for (const line of text.split("\n")) {
    const raw = line.trimStart();
    if (/^(?:`{3}|~~~)/.test(raw)) {
      inFence = !inFence;
      trace.push(line);
    } else if (inFence) {
      trace.push(line);
    } else if (command.test(raw) || shell.test(raw) || payload.test(raw)) {
      output = !/[}\]]\s*$/.test(raw);
      trace.push(line);
    } else if (output && raw) {
      trace.push(line);
    } else {
      output = false;
      prose.push(line);
    }
  }
  return { prose: trace.length ? prose.join("\n").trim() : text, trace: trace.join("\n") };
}

export function formatStreamDuration(seconds: number, live: boolean): string {
  const total = Math.max(0, Math.floor(seconds));
  const min = Math.floor(total / 60);
  const sec = total % 60;
  if (live) return [min, sec].map(value => String(value).padStart(2, "0")).join(":");
  return min ? tr(`用时 ${min} 分 ${sec} 秒`, `${min}m ${sec}s`) : tr(`用时 ${sec} 秒`, `${sec}s`);
}

/** The control sits outside the scrolling list so it never changes scrollHeight. */
export function createStreamNavigation(chat: HTMLElement) {
  const slot = document.createElement("div");
  slot.className = "stream-navigation";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "stream-latest";
  button.hidden = true;
  slot.appendChild(button);
  chat.parentElement?.insertBefore(slot, chat.nextSibling);

  let unread: number | "message" | null = null;
  let latest: number | null | undefined;
  let lastMessage = "";
  const atBottom = () => chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 2;
  function update(newMessage = false) {
    const hidden = atBottom();
    if (hidden) unread = null;
    else if (!unread && newMessage) unread = "message";
    button.hidden = hidden;
    const label = tr("↓ 回到最新", "↓ Back to Latest");
    const hint = unread === "message" ? tr("新消息", "New message") : tr(`新版本 v${unread}`, `New v${unread}`);
    const text = unread ? label + " · " + hint : label;
    if (button.textContent !== text) button.textContent = text;
  }
  button.addEventListener("click", () => {
    if (typeof chat.scrollTo !== "function") chat.scrollTop = chat.scrollHeight;
    else chat.scrollTo({
      top: chat.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    update();
  });
  chat.addEventListener("scroll", () => update(), { passive: true });

  function capture() {
    const top = chat.scrollTop;
    const follow = latest === undefined || atBottom();
    const edge = follow ? undefined : chat.getBoundingClientRect?.().top;
    const find = (predicate: (el: HTMLElement) => boolean) =>
      Array.from(chat.children).find((el): el is HTMLElement => el instanceof HTMLElement && predicate(el));
    const anchor = typeof edge === "number" &&
      find(el => Boolean(el.dataset.streamKey) && el.getBoundingClientRect().bottom > edge);
    const offset = anchor && anchor.getBoundingClientRect().top;
    return (revision: number | null, message: string) => {
      if (follow) chat.scrollTop = chat.scrollHeight;
      else {
        const next = anchor && find(el => el.dataset.streamKey === anchor.dataset.streamKey);
        chat.scrollTop = next && typeof offset === "number"
          ? chat.scrollTop + next.getBoundingClientRect().top - offset : top;
        if (revision && latest !== revision) unread = revision;
        else if (!unread && message && lastMessage !== message) unread = "message";
      }
      latest = revision;
      lastMessage = message;
      update();
    };
  }
  return {
    capture,
    atBottom,
    update,
    reset() {
      latest = undefined;
      unread = null;
      lastMessage = "";
      button.hidden = true;
    },
  };
}

export interface CraftDomDocument {
  createElement(tagName: string): HTMLElement;
  createElementNS?(namespaceURI: string, qualifiedName: string): Element;
}

function appendSvgChild(
  doc: CraftDomDocument,
  parent: Element,
  tag: string,
  attrs: Record<string, string>,
): void {
  const el =
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  parent.appendChild(el);
}

/**
 * Pure-DOM verification icon for creation stream proof capsules (zero innerHTML).
 */
export function createCraftVerifyIcon(
  status: CraftVerifyStatus,
  doc: CraftDomDocument = document,
): HTMLSpanElement {
  const icon = doc.createElement("span") as HTMLSpanElement;
  icon.className = `turn-verify-icon pm-craft-verify-icon is-${status}`;
  icon.setAttribute("aria-hidden", "true");

  const svg =
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(SVG_NS, "svg")
      : doc.createElement("svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", status === "unchecked" ? "1.6" : "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");

  appendSvgChild(doc, svg, "circle", { cx: "8", cy: "8", r: "6.2" });
  if (status === "passed" || status === "legacy") {
    appendSvgChild(doc, svg, "path", { d: "M5.3 8.2l1.8 1.8 3.6-3.8" });
  } else if (status === "failed") {
    appendSvgChild(doc, svg, "path", { d: "M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" });
  } else if (status === "pending_visual") {
    appendSvgChild(doc, svg, "path", { d: "M8 4.8v3.4l2.2 1.4" });
  } else if (status === "needs_refinement") {
    appendSvgChild(doc, svg, "path", { d: "M8 4.8v3.6M8 10.9h.01" });
  } else {
    appendSvgChild(doc, svg, "path", { d: "M5.6 8h4.8" });
  }

  icon.appendChild(svg);
  return icon;
}

/**
 * Pure-DOM quiet intro note for the empty creation stream (zero innerHTML).
 */
export function createCraftEmptyStreamIntro(
  message: string,
  doc: CraftDomDocument = document,
): HTMLDivElement {
  const wrap = doc.createElement("div") as HTMLDivElement;
  wrap.className = "msg-agent pm-craft-stream-intro";
  const prose = doc.createElement("div") as HTMLDivElement;
  prose.className = "agent-prose";
  prose.textContent = message;
  wrap.appendChild(prose);
  return wrap;
}

export function resolveTimelineToneClass(
  overallStatus: "running" | "done" | "error" | "cancelled" | "limit_reached",
): string {
  switch (overallStatus) {
    case "running":
      return "is-running";
    case "error":
      return "is-error";
    case "cancelled":
      return "is-cancelled";
    case "limit_reached":
      return "is-limit-reached";
    default:
      return "is-done";
  }
}
