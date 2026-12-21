import { expect, it } from "vitest";
import { confirmRenderer, unsafeFlags } from "../../src/check/sandbox.js";

const parent = "NoNewPrivs: 1\nSeccomp: 2\nSeccomp_filters: 1";
const filtered = parent.replace("filters: 1", "filters: 2");
const stat = (start: number) => "21 (Chromium (Renderer)) S " + "0 ".repeat(18) + start;

it("requires the same renderer to prove an additional filter after zygote startup", async () => {
  let samples = 0;
  const result = await confirmRenderer("21", parent, async (file) =>
    file === "stat" ? stat(17) : ++samples === 1 ? parent : filtered,
  );
  expect(result).toBe(true);
  expect(samples).toBe(2);
});

it("rejects missing or inherited filters, disabled sandbox flags and PID turnover", async () => {
  for (const status of [parent, "Seccomp: 0", filtered.replace("Privs: 1", "Privs: 0")]) {
    expect(await confirmRenderer("21", parent, async (file) => (file === "stat" ? stat(17) : status))).toBe(false);
  }
  let n = 0;
  expect(await confirmRenderer("21", parent, async (file) => (file === "stat" ? stat(++n) : filtered))).toBe(false);
  for (const flag of ["--no-sandbox", "--disable-seccomp-filter-sandbox", "--single-process"])
    expect(unsafeFlags(["--enable-automation", flag])).toBe(true);
});
