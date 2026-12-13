import { describe, expect, it } from "vitest";
import {
  MOBILE_ANTI_ZOOM_SCRIPT_ID,
  MOBILE_ANTI_ZOOM_STYLE_ID,
  MOBILE_ANTI_ZOOM_VIEWPORT_CONTENT,
  hardenGameHtmlForMobilePlay,
  hardenMobileViewportMeta,
} from "./mobile-play-guard.js";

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
});
