import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CREATE_STUDIO_CSS } from "../../src/create/styles.js";

const instantCss = readFileSync(new URL("../../src/create/instant/view.css", import.meta.url), "utf8");

it.each([
  ["studio", CREATE_STUDIO_CSS, ":root"],
  ["instant play", instantCss, ".vg-practice"],
])("keeps %s dark independent of the OS and accepts an explicit light root", (_, css, selector) => {
  expect(css).not.toMatch(/prefers-color-scheme/i);
  const schemes = [...css.matchAll(/([^{}]+)\{[^{}]*?color-scheme:\s*(dark|light)\b/g)]
    .map(([, rule, scheme]) => [rule!.trim(), scheme]);
  expect(schemes).toEqual([
    [selector, "dark"],
    [selector === ":root" ? ':root[data-theme="light"]' : ':root[data-theme="light"] .vg-practice', "light"],
  ]);
});

it("gates light surfaces on the same explicit theme as the text and form controls", () => {
  expect(CREATE_STUDIO_CSS).toContain(':root[data-theme="light"] .vs-workspace[data-home=true] .vs-composer{background:#fff');
  expect(CREATE_STUDIO_CSS).toContain(':root[data-theme="light"] .vs-engines .vs-btn[aria-pressed=true]{background:#fff');
  expect(instantCss).toContain(':root[data-theme="light"] body:has(.vg-practice)');
  expect(instantCss).toContain(':root[data-theme="light"] .vg-practice .vp-choice[aria-pressed=true]');
});
