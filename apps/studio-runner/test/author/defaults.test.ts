import { afterEach, expect, it, vi } from "vitest";
import { STUDIO_TEXT_MODELS } from "@pressmake/protocol/studio";
import { authorCapabilities, digest } from "../../src/author/index.js";
import { providers } from "../../src/main.js";
import { scaffold, secret, stream, signal, write } from "./support.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("advertises the configured text defaults and honors explicit model overrides", () => {
  for (const key of ["DEEPSEEK", "GEMINI", "OPENAI", "ANTHROPIC"]) vi.stubEnv(key + "_API_KEY", secret);
  for (const key of ["DEEPSEEK", "GEMINI", "CODEX", "CLAUDE"]) vi.stubEnv(key + "_MODEL", undefined);
  const source = scaffold().manifest;
  const models = () => providers({ source }, "a".repeat(64)).router.capabilities().filter(c => c.billingUnit === "tokens");
  expect(models().map(c => [c.provider, c.model, c.capabilities.includes("vision")])).toEqual([
    ["deepseek", "deepseek-flash", true], ["gemini", "gemini-3.8-flash", true],
    ["codex", "gpt-6.2-sol", true], ["claude", "claude-sonnet-5.5", true],
  ]);
  expect(models().map(c => c.contextTokens)).toEqual([208000, 223232, 223232, 223232]);
  vi.stubEnv("DEEPSEEK_MODEL", "deepseek-reasoner");
  vi.stubEnv("GEMINI_MODEL", "gemini-2.5-pro");
  vi.stubEnv("CODEX_MODEL", "gpt-5.3-codex");
  vi.stubEnv("CLAUDE_MODEL", "claude-sonnet-4-6");
  expect(models().map(c => c.model)).toEqual(["deepseek-reasoner", "gemini-2.5-pro", "gpt-5.3-codex", "claude-sonnet-4-6"]);
  expect(models()[0]!.capabilities).not.toContain("vision");
});

it("binds every configured Studio effort to the provider wire level and reserves the full output cap", async () => {
  for (const key of ["DEEPSEEK", "GEMINI", "OPENAI"]) vi.stubEnv(key + "_API_KEY", secret);
  for (const key of ["DEEPSEEK", "GEMINI", "CODEX"]) vi.stubEnv(key + "_MODEL", undefined);
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  const { router, policy } = providers({ source: scaffold().manifest }, "a".repeat(64));
  expect(policy.text.budget).toBe(256_000);
  expect(router.capabilities().filter(c => c.billingUnit === "tokens").map(c => c.provider))
    .toEqual(["deepseek", "gemini", "codex"]);
  const input = { prompt: "Create a game." };
  const levels = {
    deepseek: ["low", "high", "max"],
    gemini: ["MEDIUM", "HIGH", "MAX"],
    codex: ["medium", "high", "xhigh"],
  };
  for (const { provider, model } of STUDIO_TEXT_MODELS) {
    if (provider === "claude") continue;
    for (const [i, effort] of ["medium", "high", "xhigh"].entries()) {
      const request = { jobId: "job", projectId: "project", operationId: digest([provider, effort]),
        requestDigest: digest(input), permittedProviders: policy.permittedProviders, required: [...authorCapabilities],
        budget: policy.text.budget, billingUnit: "tokens", contextTokens: 5000, allowExternalAssets: false,
        choice: { mode: "explicit" as const, provider, model, effort } };
      const route = await router.resolve(request, signal);
      const limit = provider === "deepseek" ? 48_000 : 32_768;
      expect(route).toMatchObject({ provider, model, effort, estimate: 5000 + limit });
      const send = vi.fn<typeof fetch>(async () => stream(provider, write));
      vi.stubGlobal("fetch", send);
      await router.text({ request, route }, input, signal);
      const body = JSON.parse(String(send.mock.calls[0]![1]!.body));
      type Declaration = { name: string; parameters: { required: string[]; properties: Record<string, { type: string }>;
        additionalProperties?: boolean } };
      const declarations: Declaration[] = body.tools[0].functionDeclarations ??
        body.tools.map((item: Declaration & { function?: Declaration }) => item.function ?? item);
      const params = (name: string) => declarations.find(item => item.name === name)!.parameters;
      expect(params("write_file").required.sort()).toEqual(["content", "parentRevision", "path"]);
      expect(params("edit_file").required.sort()).toEqual(["find", "parentRevision", "path", "replace"]);
      expect(params("write_file").properties.parentRevision!.type).toBe("integer");
      expect(params("read_file").required).toEqual(["payload"]);
      if (provider === "codex") expect(params("write_file").additionalProperties).toBe(false);
      expect(body.reasoning_effort ?? body.reasoning?.effort ?? body.generationConfig?.thinkingConfig?.thinkingLevel)
        .toBe(levels[provider][i]);
      expect(body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens).toBe(limit);
      if (provider === "gemini") expect(String(send.mock.calls[0]![0])).toContain("/models/" + model + ":");
      else expect(body.model).toBe(model);
      const auto = { mode: "auto" as const, allowedProviders: policy.permittedProviders, effort };
      expect(await router.resolve({ ...request, choice: auto }, signal)).toMatchObject({ provider: "deepseek", effort });
    }
  }
});

it("keeps post-processing opt-in and disambiguates three billing units on the same Voxa model", () => {
  const source = scaffold().manifest;
  const setup = () => providers({source}, "a".repeat(64));
  for (const key of ["VOXA3D_MODEL", "VOXA3D_RIG_MODEL", "VOXA3D_ANIMATION_MODEL"]) vi.stubEnv(key, "textured");
  vi.stubEnv("VOXA3D_API_KEY", " ");
  expect(setup().policy.media.rig).toBeUndefined();
  vi.stubEnv("VOXA3D_API_KEY", secret);
  expect(setup().router.capabilities().filter(c => c.provider === "voxa3d").map(c => c.billingUnit))
    .toEqual(["model3d", "rig", "animation"]);
  vi.stubEnv("VOXA3D_ANIMATION_MODEL", undefined);
  expect(setup().policy.media.animation).toBeUndefined();
});
