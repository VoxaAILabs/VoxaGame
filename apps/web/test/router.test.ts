import { expect, it } from "vitest";
import { routeWebShell } from "../src/router.js";

it.each([
  ["/play", false, false, 404], ["/create", false, false, 404],
  ["/play", true, false, 503], ["/create?remix=pixel0000001", false, true, 503],
  ["/play/mount/pixel0000001", true, false, 503], ["/play/mount/bad", true, true, 404],
  ["/create", true, false, 404], ["/play", false, true, 404],
  ["/play/mount/pixel0000001/extra", true, true, 404],
] as const)("routes %s with play=%s and studio=%s", async (path, play, studio, status) => {
  const root = { textContent: "" } as HTMLElement;
  expect(await routeWebShell(root, new URL(path, "https://play.bigsmart.cc"), { play, studio })).toBe(status);
  expect(root.textContent).toMatch(/unavailable/i);
});
