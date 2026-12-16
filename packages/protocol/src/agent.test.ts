import { expect, it } from "vitest";
import { resolveEffectiveTurnEffort, scrubCredentialPatterns } from "./agent.js";

it("keeps explicit text effort even for fast mode", () => {
  expect(resolveEffectiveTurnEffort("xhigh", { mode: "text", effortMode: "fast" })).toBe("xhigh");
});

it("continues scrubbing credential assignments in diagnostics independently of script acceptance", () => {
  const log = scrubCredentialPatterns("key=private-value token=private-value api_key=private-value");
  expect(log).not.toContain("private-value");
  expect(log.match(/\[REDACTED_SECRET\]/g)).toHaveLength(3);
});
