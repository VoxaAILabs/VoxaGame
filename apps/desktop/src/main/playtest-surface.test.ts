import { expect, it, vi } from "vitest";
import { captureTouchSurface, needsHiddenTouchSurface } from "./playtest-surface.js";

it("keeps native touch off macOS OSR, including sessions that switch from desktop", () => {
  const desktop = { isMobile: false, hasTouch: false };
  expect(needsHiddenTouchSurface(desktop, false, "darwin")).toBe(false);
  expect(needsHiddenTouchSurface(desktop, true, "darwin")).toBe(true);
  expect(needsHiddenTouchSurface({ ...desktop, hasTouch: true }, false, "darwin")).toBe(true);
  expect(needsHiddenTouchSurface({ ...desktop, isMobile: true }, false, "darwin")).toBe(true);
  for (const platform of ["win32", "linux"] as const) {
    expect(needsHiddenTouchSurface({ isMobile: true, hasTouch: true }, true, platform)).toBe(false);
  }
});

it("requires a fresh frame before reading the hidden compositor and fails closed on missing pixels", async () => {
  const send = vi.fn().mockResolvedValueOnce({ exceptionDetails: {} });
  await expect(captureTouchSurface(send)).rejects.toThrow(/present/);
  expect(send).toHaveBeenCalledTimes(1);
  send.mockResolvedValueOnce({ result: { value: true } }).mockResolvedValueOnce({ data: "" });
  await expect(captureTouchSurface(send)).rejects.toThrow(/Empty/);
  expect(send).toHaveBeenLastCalledWith("Page.captureScreenshot", { format: "png", fromSurface: true });
});
