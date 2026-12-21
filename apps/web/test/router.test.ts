import { expect, it } from "vitest";
import { routeWebShell } from "../src/router.js";

it.each([
  ["/play", false, false, 404],
  ["/create", false, false, 404],
  ["/play", true, false, 503],
  ["/create?remix=pixel0000001", false, true, 503],
  ["/play/mount/pixel0000001", true, false, 503],
  ["/play/mount/bad", true, true, 404],
  ["/create", true, false, 404],
  ["/play", false, true, 404],
  ["/play/mount/pixel0000001/extra", true, true, 404],
] as const)("routes %s with play=%s and studio=%s", async (path, play, studio, status) => {
  const root = { textContent: "" } as HTMLElement;
  expect(await routeWebShell(root, new URL(path, "https://play.bigsmart.cc"), { play, studio })).toBe(status);
  expect(root.textContent).toMatch(/unavailable/i);
});

it.each([
  "/create/preview",
  "/create/preview/mount_X/1",
  "/create/x/y",
  "/create/x%2fy",
  "/create/preview-relay.js",
])("keeps %s out of Studio", async (path) => {
  const root = { textContent: "" } as HTMLElement;
  expect(await routeWebShell(root, new URL(path, "https://play.bigsmart.cc"), { studio: true, play: false })).toBe(
    404,
  );
});
it("recognizes a project route and ignores query commands", async () => {
  const { parseCreateRoute } = await import("../src/create/index.js");
  const url = new URL(
    "https://play.bigsmart.cc/create/project_1?remix=pixel0000001&template=pixel-dash&prompt=submit",
  );
  expect(parseCreateRoute(url)).toMatchObject({ remixReleaseId: null, templateId: null, prompt: null });
  expect(await routeWebShell({ textContent: "" } as HTMLElement, url, { studio: true, play: false })).toBe(503);
});
