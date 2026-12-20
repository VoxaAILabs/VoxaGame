import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  MOBILE_ANTI_ZOOM_GUARD_CSS,
  MOBILE_ANTI_ZOOM_GUARD_JS,
  MOBILE_ANTI_ZOOM_SCRIPT_ID,
  MOBILE_ANTI_ZOOM_STYLE_ID,
  MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT,
  MOBILE_ORIENTATION_GUARD_CSS,
  MOBILE_ORIENTATION_META_NAME,
  MOBILE_ORIENTATION_OVERLAY_ID,
  MOBILE_ORIENTATION_STYLE_ID,
  MOBILE_VIEWPORT_MODE_ATTR,
  MOBILE_VIEWPORT_MODE_META_NAME,
  hardenGameHtmlForMobilePlay,
  hardenMobileViewportMeta,
} from "./mobile-play-guard.js";

interface MockEl extends EventTarget {
  id: string;
  tagName: string;
  hidden: boolean;
  textContent: string;
  innerHTML: string;
  attrs: Map<string, string>;
  children: MockEl[];
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: MockEl): MockEl;
  insertBefore(child: MockEl, ref: MockEl | null): MockEl;
  querySelector(selector: string): MockEl | null;
  readonly firstChild: MockEl | null;
}

function makeMockElement(tagName: string): MockEl {
  const attrs = new Map<string, string>();
  const children: MockEl[] = [];
  const el = Object.assign(new EventTarget(), {
    id: "",
    tagName: tagName.toUpperCase(),
    hidden: false,
    textContent: "",
    innerHTML: "",
    attrs,
    children,
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    appendChild(child: MockEl) {
      children.push(child);
      return child;
    },
    insertBefore(child: MockEl, _ref: MockEl | null) {
      children.unshift(child);
      return child;
    },
    querySelector(selector: string): MockEl | null {
      for (const child of children) {
        if (selector === ".pm-og-title" && child.attrs.get("class") === "pm-og-title") return child;
        if (selector === ".pm-og-sub" && child.attrs.get("class") === "pm-og-sub") return child;
        if (selector === "[data-pm-orientation-dismiss]" && child.attrs.has("data-pm-orientation-dismiss")) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
    get firstChild() {
      return children[0] ?? null;
    },
  });
  return el;
}

function runGuardInMockDom(opts: {
  readonly metaOrientation?: string;
  readonly metaViewportMode?: string;
  readonly htmlOrientation?: string;
  readonly htmlViewportMode?: string;
  readonly width: number;
  readonly height: number;
  readonly coarse?: boolean;
  readonly maxTouchPoints?: number;
  readonly docLang?: string;
  readonly navLang?: string;
  readonly search?: string;
  readonly playtestProbe?: boolean;
}) {
  const elementsById = new Map<string, MockEl>();
  const head = makeMockElement("head");
  const body = makeMockElement("body");
  const docEl = Object.assign(makeMockElement("html"), { lang: opts.docLang ?? "zh-CN" });
  if (opts.htmlOrientation) {
    docEl.setAttribute("data-pressmake-orientation", opts.htmlOrientation);
  }
  if (opts.htmlViewportMode) {
    docEl.setAttribute(MOBILE_VIEWPORT_MODE_ATTR, opts.htmlViewportMode);
  }
  const metas: MockEl[] = [];
  if (opts.metaOrientation !== undefined) {
    const meta = makeMockElement("meta");
    meta.setAttribute("name", MOBILE_ORIENTATION_META_NAME);
    meta.setAttribute("content", opts.metaOrientation);
    metas.push(meta);
  }
  if (opts.metaViewportMode !== undefined) {
    const meta = makeMockElement("meta");
    meta.setAttribute("name", MOBILE_VIEWPORT_MODE_META_NAME);
    meta.setAttribute("content", opts.metaViewportMode);
    metas.push(meta);
  }
  const registerTree = (node: MockEl) => {
    if (node.id) elementsById.set(node.id, node);
    if (node.id === MOBILE_ORIENTATION_OVERLAY_ID && node.children.length === 0) {
      const title = makeMockElement("h2");
      title.setAttribute("class", "pm-og-title");
      const sub = makeMockElement("p");
      sub.setAttribute("class", "pm-og-sub");
      const dismiss = makeMockElement("button");
      dismiss.setAttribute("data-pm-orientation-dismiss", "1");
      node.appendChild(title);
      node.appendChild(sub);
      node.appendChild(dismiss);
    }
  };
  const origHeadAppend = head.appendChild.bind(head);
  head.appendChild = (child: MockEl) => {
    registerTree(child);
    return origHeadAppend(child);
  };
  const origHeadInsert = head.insertBefore.bind(head);
  head.insertBefore = (child: MockEl, ref: MockEl | null) => {
    registerTree(child);
    return origHeadInsert(child, ref);
  };
  const origBodyAppend = body.appendChild.bind(body);
  body.appendChild = (child: MockEl) => {
    registerTree(child);
    return origBodyAppend(child);
  };

  const parentMessages: unknown[] = [];
  const landscapeMq = Object.assign(new EventTarget(), {
    matches: opts.width >= opts.height,
  });
  const win = Object.assign(new EventTarget(), {
    innerWidth: opts.width,
    innerHeight: opts.height,
    location: { search: opts.search ?? "" },
    parent: { postMessage: (msg: unknown) => parentMessages.push(msg) },
    matchMedia: (query: string) => {
      if (query.includes("pointer: coarse")) return { matches: opts.coarse ?? false };
      if (query.includes("orientation: landscape")) return landscapeMq;
      return { matches: false };
    },
    ...(opts.playtestProbe ? { __pmReadDeliveryHealth: vi.fn() } : {}),
  });
  const doc = Object.assign(new EventTarget(), {
    readyState: "complete",
    head,
    body,
    documentElement: docEl,
    getElementById: (id: string) => elementsById.get(id) ?? null,
    getElementsByTagName: (tag: string) => (tag.toLowerCase() === "meta" ? metas : []),
    createElement: (tag: string) => {
      const created = makeMockElement(tag);
      Object.defineProperty(created, "innerHTML", {
        set(val: string) {
          if (val.includes("pm-og-dismiss")) {
            const title = makeMockElement("h2");
            title.setAttribute("class", "pm-og-title");
            const sub = makeMockElement("p");
            sub.setAttribute("class", "pm-og-sub");
            const dismiss = makeMockElement("button");
            dismiss.setAttribute("data-pm-orientation-dismiss", "1");
            created.appendChild(title);
            created.appendChild(sub);
            created.appendChild(dismiss);
          }
        },
        get() {
          return "";
        },
      });
      return created;
    },
  });
  runInNewContext(MOBILE_ANTI_ZOOM_GUARD_JS, {
    window: win,
    document: doc,
    Event,
    navigator: {
      maxTouchPoints: opts.maxTouchPoints ?? (opts.coarse ? 5 : 0),
      language: opts.navLang ?? "zh-CN",
    },
    setTimeout: (fn: () => void) => { fn(); return 1; },
  });
  return { win, doc, elementsById, parentMessages };
}

describe("mobile-play-guard", () => {
  it("replaces permissive viewport meta with anti-zoom viewport", () => {
    const src = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body></body></html>`;
    const out = hardenMobileViewportMeta(src);
    expect(out).toContain(`content="${MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT}"`);
    expect(out).not.toContain('content="width=device-width,initial-scale=1"');
  });

  it("inserts anti-zoom viewport meta when missing", () => {
    const src = `<!doctype html><html><head><title>Demo</title></head><body></body></html>`;
    const out = hardenMobileViewportMeta(src);
    expect(out).toContain(`<meta name="viewport" content="${MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT}">`);
  });

  it("hardens game HTML idempotently with style + gesture guard script", () => {
    const src = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./assets/style.css"></head><body><canvas></canvas></body></html>`;
    const once = hardenGameHtmlForMobilePlay(src);
    expect(once).toContain(MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT);
    expect(once).toContain(`id="${MOBILE_ANTI_ZOOM_STYLE_ID}"`);
    expect(once).toContain(`id="${MOBILE_ANTI_ZOOM_SCRIPT_ID}"`);
    expect(once).toContain("gesturestart");
    expect(once).toContain("__PRESSMAKE_MOBILE_ANTI_ZOOM_GUARD__");
    // Style should be prepended before game stylesheet so template CSS can override
    expect(once.indexOf(MOBILE_ANTI_ZOOM_STYLE_ID)).toBeLessThan(once.indexOf("./assets/style.css"));

    const twice = hardenGameHtmlForMobilePlay(once);
    expect(twice).toBe(once);

    const cspSafe = hardenGameHtmlForMobilePlay(src, { includeInlineScript: false });
    expect(cspSafe).toContain(MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT);
    expect(cspSafe).toContain(`id="${MOBILE_ANTI_ZOOM_STYLE_ID}"`);
    expect(cspSafe).not.toContain(`id="${MOBILE_ANTI_ZOOM_SCRIPT_ID}"`);
  });

  it("shows Chinese rotate-to-landscape guard on portrait touch mobile, auto-hides on landscape, and supports dismiss", () => {
    const { win, elementsById, parentMessages } = runGuardInMockDom({
      metaOrientation: "landscape",
      width: 390,
      height: 844,
      coarse: true,
      docLang: "zh-CN",
    });

    expect(parentMessages).toEqual([{ type: "pressmake:orientation", orientation: "landscape" }]);
    const overlay = elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID);
    expect(overlay).toBeDefined();
    expect(elementsById.get(MOBILE_ORIENTATION_STYLE_ID)).toBeDefined();
    expect(overlay!.getAttribute("data-visible")).toBe("true");
    expect(overlay!.getAttribute("data-lang")).toBe("zh");
    expect(overlay!.querySelector(".pm-og-title")!.textContent).toBe("\u8bf7\u5c06\u624b\u673a\u6a2a\u5c4f\u6e38\u73a9");
    expect(overlay!.querySelector(".pm-og-sub")!.textContent).toBe("\u6a2a\u5c4f\u53ef\u83b7\u5f97\u5b8c\u6574\u89c6\u91ce\u4e0e\u6700\u4f73\u64cd\u63a7\u4f53\u9a8c");
    expect(overlay!.querySelector("[data-pm-orientation-dismiss]")!.textContent).toBe("\u4ecd\u8981\u7ad6\u5c4f\u7ee7\u7eed");

    // Rotating to landscape auto-dismisses the overlay smoothly
    win.innerWidth = 844;
    win.innerHeight = 340;
    win.dispatchEvent(new Event("resize"));
    expect(overlay!.getAttribute("data-visible")).toBe("false");
    expect(overlay!.getAttribute("aria-hidden")).toBe("true");

    // Rotating back to portrait restores it until user explicitly dismisses
    win.innerWidth = 390;
    win.innerHeight = 844;
    win.dispatchEvent(new Event("orientationchange"));
    expect(overlay!.getAttribute("data-visible")).toBe("true");

    // Clicking "Continue in portrait" dismisses for the rest of the session
    overlay!.querySelector("[data-pm-orientation-dismiss]")!.dispatchEvent(new Event("click"));
    expect(overlay!.getAttribute("data-visible")).toBe("false");
    expect(overlay!.hidden).toBe(true);

    win.dispatchEvent(new Event("resize"));
    expect(overlay!.getAttribute("data-visible")).toBe("false");
  });

  it("supports English copy via ?lang=en or html lang and data-pressmake-orientation attribute", () => {
    const { elementsById } = runGuardInMockDom({
      htmlOrientation: "LANDSCAPE",
      width: 390,
      height: 844,
      coarse: true,
      docLang: "zh-CN",
      search: "?lang=en",
    });

    const overlay = elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID)!;
    expect(overlay.getAttribute("data-visible")).toBe("true");
    expect(overlay.getAttribute("data-lang")).toBe("en");
    expect(overlay.querySelector(".pm-og-title")!.textContent).toBe("Rotate to Landscape");
    expect(overlay.querySelector(".pm-og-sub")!.textContent).toBe("Turn your phone sideways for full view and best controls");
    expect(overlay.querySelector("[data-pm-orientation-dismiss]")!.textContent).toBe("Continue in portrait");
  });

  it("never triggers on undeclared games, desktops, tablets (>600px), ?pm_allow_portrait=1, or automated playtest probes", () => {
    // Undeclared game (100% backward compatible)
    expect(
      runGuardInMockDom({ width: 390, height: 844, coarse: true }).elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID),
    ).toBeUndefined();

    // Desktop 1280x720 or narrow non-touch desktop
    expect(
      runGuardInMockDom({ metaOrientation: "landscape", width: 1280, height: 720, coarse: false }).elementsById.get(
        MOBILE_ORIENTATION_OVERLAY_ID,
      ),
    ).toBeUndefined();
    expect(
      runGuardInMockDom({ metaOrientation: "landscape", width: 420, height: 800, coarse: false, maxTouchPoints: 0 }).elementsById.get(
        MOBILE_ORIENTATION_OVERLAY_ID,
      ),
    ).toBeUndefined();

    // Large portrait tablet (min dimension > 600px)
    expect(
      runGuardInMockDom({ metaOrientation: "landscape", width: 768, height: 1024, coarse: true }).elementsById.get(
        MOBILE_ORIENTATION_OVERLAY_ID,
      ),
    ).toBeUndefined();

    // Explicit URL bypass
    expect(
      runGuardInMockDom({
        metaOrientation: "landscape",
        width: 390,
        height: 844,
        coarse: true,
        search: "?seed=42&pm_allow_portrait=1",
      }).elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID),
    ).toBeUndefined();

    // Internal automated Playtest harness probe
    expect(
      runGuardInMockDom({
        metaOrientation: "landscape",
        width: 390,
        height: 844,
        coarse: true,
        playtestProbe: true,
      }).elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID),
    ).toBeUndefined();
  });

  it("shows zero rotate blocker in 390x844 portrait when viewportMode is responsive or portrait (even with legacy landscape meta)", () => {
    // Declarative responsive viewport mode overrides legacy <meta name="pressmake-orientation" content="landscape">.
    const responsiveFromMeta = runGuardInMockDom({
      metaOrientation: "landscape",
      metaViewportMode: "responsive",
      width: 390,
      height: 844,
      coarse: true,
    });
    expect(responsiveFromMeta.elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID)).toBeUndefined();
    expect(responsiveFromMeta.parentMessages).toEqual([{ type: "pressmake:orientation", orientation: "responsive" }]);

    // Portrait mode also adapts with zero rotate blocker.
    const portraitFromAttr = runGuardInMockDom({
      metaOrientation: "landscape",
      htmlViewportMode: "portrait",
      width: 390,
      height: 844,
      coarse: true,
    });
    expect(portraitFromAttr.elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID)).toBeUndefined();
    expect(portraitFromAttr.parentMessages).toEqual([{ type: "pressmake:orientation", orientation: "portrait" }]);

    // Dynamic runtime upgrade (VoxaPlay setting data-pressmake-viewport-mode="responsive" right after banner runs)
    // immediately hides any pre-created overlay before first paint!
    const lateResponsive = runGuardInMockDom({
      metaOrientation: "landscape",
      width: 390,
      height: 844,
      coarse: true,
    });
    const overlay = lateResponsive.elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID)!;
    expect(overlay.getAttribute("data-visible")).toBe("true");
    lateResponsive.doc.documentElement.setAttribute(MOBILE_VIEWPORT_MODE_ATTR, "responsive");
    (lateResponsive.win as unknown as { __PRESSMAKE_SYNC_ORIENTATION_GUARD__: () => void }).__PRESSMAKE_SYNC_ORIENTATION_GUARD__();
    expect(overlay.getAttribute("data-visible")).toBe("false");
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    expect(overlay.hidden).toBe(true);
    expect(lateResponsive.parentMessages).toEqual([
      { type: "pressmake:orientation", orientation: "landscape" },
      { type: "pressmake:orientation", orientation: "responsive" },
    ]);
  });

  it("exposes safe-area CSS tokens and deterministic clickable dismiss button geometry for strictly landscape-only games", () => {
    expect(MOBILE_ANTI_ZOOM_GUARD_CSS).toContain("--pm-safe-top:env(safe-area-inset-top,0px)");
    expect(MOBILE_ANTI_ZOOM_GUARD_CSS).toContain("--pm-safe-bottom:env(safe-area-inset-bottom,0px)");
    // No visibility transition delay on the overlay and explicit minimum tap target geometry on dismiss button.
    expect(MOBILE_ORIENTATION_GUARD_CSS).not.toContain("visibility 200ms");
    expect(MOBILE_ORIENTATION_GUARD_CSS).toContain("min-width:184px;min-height:48px");
    expect(MOBILE_ORIENTATION_GUARD_CSS).toContain("pointer-events:auto");

    const dismissedEvents: number[] = [];
    const { win, elementsById } = runGuardInMockDom({
      metaOrientation: "landscape",
      width: 390,
      height: 844,
      coarse: true,
      docLang: "en",
    });
    win.addEventListener("pressmake:orientation-dismissed", () => dismissedEvents.push(1));
    const overlay = elementsById.get(MOBILE_ORIENTATION_OVERLAY_ID)!;
    expect(overlay.getAttribute("data-visible")).toBe("true");
    expect(overlay.hidden).toBe(false);

    const dismissBtn = overlay.querySelector("[data-pm-orientation-dismiss]")!;
    dismissBtn.dispatchEvent(new Event("click"));
    expect(overlay.getAttribute("data-visible")).toBe("false");
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    expect(overlay.hidden).toBe(true);
    expect(dismissedEvents).toEqual([1]);
  });
});
