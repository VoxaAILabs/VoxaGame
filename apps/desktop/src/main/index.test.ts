import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { installPreviewPermissions } from "./index.js";

vi.mock("electron", () => ({
  app: { commandLine: { hasSwitch: () => false }, on: vi.fn(), setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}) },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
}));
vi.mock("@pressmake/core", async importActual => ({
  ...await importActual<typeof import("@pressmake/core")>(), resolveHealthyTempDir: () => process.env.TMPDIR || process.cwd(),
}));

it("delegates only game features to the preview iframe", () => {
  const markup = readFileSync(new URL("../../../workbench/src/partials/stage-pane.html", import.meta.url), "utf8");
  const frame = markup.match(/<iframe\s+id="stage-frame"[^>]*>/)?.[0];
  expect(frame).toContain('sandbox="allow-scripts allow-same-origin allow-pointer-lock"');
  expect(frame).toContain(`allow="fullscreen 'src'; gamepad 'src'"`);
});

it("ties each permission to focused, current preview input and denies all unrelated requests", () => {
  const origin = "http://127.0.0.1:4455";
  let active = origin;
  const mainFrame = {};
  const frame = { parent: mainFrame, origin, url: origin + "/index.html" };
  const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true,
    getURL: () => "pressmake://workbench/", mainFrame, focusedFrame: frame });
  const session = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() };
  installPreviewPermissions(session as unknown as Session, () => active)(wc as unknown as WebContents);
  const request = (permission: string, requestingUrl = frame.url, isMainFrame = false) => {
    const cb = vi.fn();
    session.setPermissionRequestHandler.mock.calls[0]![0](wc, permission, cb, { requestingUrl, isMainFrame });
    return cb.mock.calls[0]![0];
  };
  const check = session.setPermissionCheckHandler.mock.calls[0]![0];
  const click = () => wc.emit("before-mouse-event", {}, { type: "mouseDown", button: "left" });
  expect(request("pointerLock")).toBe(false);
  wc.focusedFrame = { ...frame, parent: {} };
  click();
  expect(request("pointerLock")).toBe(false);
  wc.focusedFrame = frame;
  wc.emit("before-mouse-event", {}, { type: "mouseUp", button: "left" });
  for (const permission of ["media", "geolocation", "keyboardLock", "automatic-fullscreen", "unknown"]) {
    expect(request(permission)).toBe(false);
  }
  expect(request("fullscreen", "https://example.com")).toBe(false);
  expect(check(wc, "pointerLock", "http://127.0.0.1:5566", { requestingUrl: frame.url, isMainFrame: false })).toBe(false);
  expect(check(wc, "fullscreen", origin, { requestingUrl: frame.url, isMainFrame: false, embeddingOrigin: "https://example.com" })).toBe(false);
  expect(request("fullscreen", frame.url, true)).toBe(false);
  expect(check(wc, "pointerLock", origin, { requestingUrl: frame.url, isMainFrame: false })).toBe(true);
  expect(request("pointerLock")).toBe(true);
  expect(request("pointerLock")).toBe(false);
  expect(request("fullscreen")).toBe(true);
  click();
  active = "http://127.0.0.1:5566";
  expect(request("fullscreen")).toBe(false);
  active = origin;
  wc.emit("did-start-navigation");
  expect(request("fullscreen")).toBe(false);
  wc.emit("before-input-event", {}, { type: "keyDown", key: "Enter" });
  expect(request("fullscreen")).toBe(true);
  wc.emit("blur");
  expect(request("pointerLock")).toBe(false);
  click();
  vi.spyOn(performance, "now").mockReturnValueOnce(Number.MAX_SAFE_INTEGER);
  try { expect(request("pointerLock")).toBe(false); } finally { vi.restoreAllMocks(); }
});
