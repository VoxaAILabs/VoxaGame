import { afterEach, expect, it, vi } from "vitest";
import { providers } from "../../src/main.js";
import { scaffold, secret } from "./support.js";

afterEach(() => vi.unstubAllEnvs());

it("advertises the configured text defaults and honors explicit model overrides", () => {
  for (const key of ["DEEPSEEK", "GEMINI", "OPENAI", "ANTHROPIC"]) vi.stubEnv(key + "_API_KEY", secret);
  for (const key of ["DEEPSEEK", "GEMINI", "CODEX", "CLAUDE"]) vi.stubEnv(key + "_MODEL", undefined);
  const source = scaffold().manifest;
  const models = () => providers({ source }, "a".repeat(64)).router.capabilities().filter(c => c.billingUnit === "tokens");
  expect(models().map(c => [c.provider, c.model, c.capabilities.includes("vision")])).toEqual([
    ["deepseek", "deepseek-flash", true], ["gemini", "gemini-3.8-flash", true],
    ["codex", "gpt-6.2-sol", true], ["claude", "claude-sonnet-5.5", true],
  ]);
  expect(models().find(c => c.provider === "gemini")!.contextTokens).toBe(128000 - 16_384);
  vi.stubEnv("DEEPSEEK_MODEL", "deepseek-reasoner");
  vi.stubEnv("GEMINI_MODEL", "gemini-2.5-pro");
  vi.stubEnv("CODEX_MODEL", "gpt-5.3-codex");
  vi.stubEnv("CLAUDE_MODEL", "claude-sonnet-4-6");
  expect(models().map(c => c.model)).toEqual(["deepseek-reasoner", "gemini-2.5-pro", "gpt-5.3-codex", "claude-sonnet-4-6"]);
  expect(models()[0]!.capabilities).not.toContain("vision");
});
