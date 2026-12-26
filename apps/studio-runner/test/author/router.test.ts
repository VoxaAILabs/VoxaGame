import { expect, it, vi } from "vitest";
import type { ModelRouteRequest } from "@pressmake/cloud-contract";
import { failureFixtures } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  prepareText, animationPlan, authorCapabilities, CloudRouter, digest, mediaAdapter, performMedia,
  textAdapter, type MediaInput, type TextInput,
} from "../../src/author/index.js";
import { deployment, pin, secret, signal, stream, write } from "./support.js";

const input = { prompt: "Build a running fox game." };
const request: ModelRouteRequest = {
  operationId: failureFixtures.doubleCharge.operationId, jobId: "job1", projectId: "project",
  choice: pin, permittedProviders: ["gemini", "codex", "deepseek", "claude"],
  requestDigest: digest(input), allowExternalAssets: false, required: [...authorCapabilities],
  contextTokens: 8096, budget: 100, billingUnit: "tokens",
};

for (const provider of ["deepseek", "gemini", "codex", "claude"] as const) {
  it("streams a metered tool call over a pinned " + provider + " adapter", async () => {
    let url = "", transmitted = "", apiSecret = "";
    let passedSignal: AbortSignal | null | undefined;
    const adapter = deployment(async (endpoint, init) => {
      url = String(endpoint);
      transmitted = String(init!.body);
      passedSignal = init?.signal;
      const headers = new Headers(init!.headers);
      apiSecret = headers.get("authorization") ?? headers.get("x-api-key") ?? headers.get("x-goog-api-key") ?? "";
      return stream(provider, write);
    }, provider);
    const { model } = adapter.capabilities;
    const router = new CloudRouter([adapter]);
    const body: TextInput = { ...input, image: { mime: "image/png", base64: "YWJj" } };
    const req: ModelRouteRequest = { ...request, choice: { ...pin, provider, model }, requestDigest: digest(body),
      required: body.image ? [...authorCapabilities, "vision"] : [...authorCapabilities] };
    const route = await router.resolve(req, signal);
    const reply = await router.text({ request: req, route }, body, signal);
    expect(reply).toEqual({ tool: write, usage: 57 });
    // A per-request idle timeout must never cancel the parent writer lease.
    expect(passedSignal).toBeInstanceOf(AbortSignal);
    expect(passedSignal).not.toBe(signal);
    expect(passedSignal!.aborted).toBe(false);
    expect(apiSecret).toContain(secret);
    expect(url + transmitted).toContain(model);
    expect(transmitted.toLowerCase()).toContain("high");
    if (body.image) expect(transmitted).toContain(body.image.base64);
    if (provider === "deepseek") {
      expect(model).toBe("deepseek-flash");
      expect(JSON.parse(transmitted).messages[1]).toEqual({ role: "user", content: [
        { type: "text", text: input.prompt },
        { type: "image_url", image_url: { url: "data:image/png;base64,YWJj" } },
      ] });
    }
    expect(JSON.stringify([router, adapter, router.capabilities(), route, body, reply, url, transmitted])).not.toContain(secret);
  });
}

it("keeps legacy DeepSeek text requests compatible and rejects images before submission", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => stream("deepseek", write));
  const adapter = textAdapter({
    provider: "deepseek", model: "deepseek-reasoner", efforts: ["high"],
    contextTokens: 128000, maxOutputTokens: 8192, estimate: () => 80, credential: async () => secret, fetchImpl,
  });
  const router = new CloudRouter([adapter, deployment(fetchImpl, "gemini")]);
  const req = { ...request, choice: { ...pin, model: adapter.capabilities.model } };
  const route = await router.resolve(req, signal);
  const image = { ...input, image: { mime: "image/jpeg" as const, base64: "YWJj" } };
  const vision: ModelRouteRequest = { ...req, requestDigest: digest(image), required: [...authorCapabilities, "vision"] };
  await expect(router.resolve(vision, signal)).rejects.toThrow("ROUTE_UNAVAILABLE");
  await expect(adapter.text!(route, image, signal)).rejects.toThrow("ROUTE_UNAVAILABLE");
  expect((await router.resolve({ ...vision, choice: {
    mode: "auto", allowedProviders: ["deepseek", "gemini"], effort: "high",
  } }, signal)).provider).toBe("gemini");
  expect(fetchImpl).not.toHaveBeenCalled();
  await router.text({ request: req, route }, input, signal);
  expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)).messages[1].content).toBe(input.prompt);
});

it("rejects incomplete capabilities, forbidden providers, excessive budgets, mismatched retries and pins", async () => {
  const mock = vi.fn<typeof fetch>();
  const router = new CloudRouter([deployment(mock), deployment(mock, "gemini")]);
  const prior = await router.resolve(request, signal);
  for (const patch of [
    { required: ["resume"] }, { contextTokens: 500_000 },
    { budget: 20 }, { choice: { ...pin, effort: "xhigh" } }, { billingUnit: "seconds" },
    { permittedProviders: ["gemini"] }, { choice: { ...pin, model: "other" } },
  ] satisfies Partial<ModelRouteRequest>[]) {
    await expect(router.resolve({ ...request, ...patch }, signal)).rejects.toThrow();
  }
  const auto: ModelRouteRequest = { ...request, choice: { mode: "auto", allowedProviders: ["deepseek", "gemini"], effort: "high" },
    required: [...request.required, "vision"] };
  expect((await router.resolve(auto, signal)).provider).toBe("deepseek");
  await expect(router.resolve({ ...auto, permittedProviders: ["gemini"] }, signal, prior)).rejects.toThrow("ROUTE_UNAVAILABLE");
  await expect(router.resolve({ ...request, operationId: "changed" }, signal, prior)).rejects.toThrow("ROUTE_UNAVAILABLE");
  await expect(router.text({ request, route: prior }, { prompt: "changed" }, signal)).rejects.toThrow("OPERATION_CONFLICT");
  expect(mock).not.toHaveBeenCalled();
});

it("does not advertise desktop CLI or unmetered, non-streaming and JSON-less deployments", async () => {
  const local = deployment(vi.fn());
  local.capabilities.channel = "desktop_cli";
  expect(() => new CloudRouter([local])).toThrow("INVALID_ADAPTER");
  for (const missing of authorCapabilities) {
    const adapter = deployment(vi.fn());
    adapter.capabilities.capabilities = authorCapabilities.filter(c => c !== missing);
    await expect(new CloudRouter([adapter]).resolve(request, signal)).rejects.toThrow("ROUTE_UNAVAILABLE");
  }
});

it("aborts before sending and propagates cancellation to an ongoing provider request", async () => {
  const stop = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    stop.abort();
    init!.signal!.throwIfAborted();
    return stream("deepseek", write);
  });
  const router = new CloudRouter([deployment(fetchImpl)]);
  const route = await router.resolve(request, stop.signal);
  await expect(router.text({ request, route }, input, stop.signal)).rejects.toThrow("RECONCILIATION_REQUIRED");
  await expect(router.resolve(request, stop.signal)).rejects.toThrow();
  await expect(router.text({ request, route }, input, stop.signal)).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("blocks secrets split across chunks and does not relay sensitive vendor errors", async () => {
  for (const body of [secret, Buffer.from(secret).toString("base64"), "throw"]) {
    const router = new CloudRouter([deployment(async () => {
      if (body === "throw") throw Error("Authorization: Bearer " + secret);
      return stream("deepseek", { ...write, content: body });
    })]);
    const route = await router.resolve(request, signal);
    const reply = router.text({ request, route }, input, signal);
    if (body === "throw") await expect(reply).rejects.toThrow(/^RECONCILIATION_REQUIRED$/);
    else await expect(reply).resolves.toEqual({ repair: "UNSAFE_PAYLOAD", usage: 57 });
  }
});

it("keeps keyboard input code intact through provider and tool boundaries", async () => {
  const code = { ...write, content: 'const key = event.key; if (key === "ArrowUp") jump();' };
  const router = new CloudRouter([deployment(async () => stream("deepseek", code))]);
  const body = { prompt: code.content };
  const req = { ...request, requestDigest: digest(body) };
  const route = await router.resolve(req, signal);
  expect(await router.text({ request: req, route }, body, signal)).toEqual({ tool: code, usage: 57 });
});

it("routes authorized media and prevents hidden reference images or asset requests when disabled", async () => {
  const enqueue = vi.fn(async () => ({ externalJobId: "media1" }));
  const router = new CloudRouter([
    mediaAdapter({ provider: "voxa3d", model: "textured", kinds: ["model3d", "rig", "animation"],
      requiresReferenceImage: true, estimate: () => 1, billingUnit: "assets", contextTokens: 9000 }, { enqueue }),
    mediaAdapter({ provider: "elevenlabs", model: "music_v1", kinds: ["music"], estimate: () => 1,
      billingUnit: "assets", contextTokens: 9000 }, { enqueue }),
  ]);
  for (const [provider, model, kind] of [["voxa3d", "textured", "model3d"], ["elevenlabs", "music_v1", "music"]] as const) {
    const req: ModelRouteRequest = { ...request, permittedProviders: [provider], billingUnit: "assets", required: [kind, "metering"],
      choice: { mode: "explicit", provider, model, effort: "default" } };
    await expect(router.resolve(req, signal)).rejects.toThrow("ROUTE_UNAVAILABLE");
    expect(await router.resolve({ ...req, allowExternalAssets: true }, signal)).toMatchObject({ provider, model });
  }
  expect(enqueue).not.toHaveBeenCalled();
  expect(animationPlan({ kind: "animation", source: "hero.glb", actions: [{ slot: "walk", motion: "walk" }] }))
    .toEqual({ animationActions: { walk: "walk" } });
  expect(() => animationPlan({ kind: "animation", source: "hero.glb", actions: [{ slot: "walk", motion: "preset:unknown" }] }))
    .toThrow("INVALID_ANIMATION");
});

it("pins Gemini TTS even when the desktop helper tries a fallback model", async () => {
  const model = "gemini-3.1-flash-tts-preview";
  const config = { provider: "gemini" as const, model, kinds: ["speech" as const], contextTokens: 9000,
    billingUnit: "clips", estimate: () => 1 };
  const adapter = mediaAdapter(config, { enqueue: vi.fn() });
  const router = new CloudRouter([adapter]);
  const payload: MediaInput = { tool: { name: "request_media", path: "dialog.wav", parentRevision: 1,
    media: { kind: "speech", prompt: "Run!", voice: "Kore" } } };
  const req: ModelRouteRequest = { ...request, requestDigest: digest(payload), billingUnit: "clips", required: ["speech", "metering"],
    allowExternalAssets: true, choice: { mode: "explicit", provider: "gemini", model, effort: "default" } };
  const route = await router.resolve(req, signal);
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    Response.json({ error: { message: "Model " + model + " not found" } }, { status: 404 }));
  const op = { request: req, route };
  const scope = { checkpoint: vi.fn(), download: vi.fn(), claimEffect: vi.fn(async () => true) };
  await expect(performMedia(op, payload, scope, { deployment: config, credential: async () => secret, fetchImpl }, signal))
    .rejects.toThrow("RECONCILIATION_REQUIRED");
  expect(scope.claimEffect).toHaveBeenCalledTimes(1);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0]![0]).toContain(model);
  expect(String(fetchImpl.mock.calls[0]![1]!.body)).not.toContain(secret);
});

it.each(["deepseek", "gemini", "codex", "claude"] as const)("meters eight images with isolated %s tools", async provider => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    stream(provider, { name: "visual_review", winner: "tie" } as never));
  const adapter = deployment(fetchImpl, provider);
  const router = new CloudRouter([adapter]);
  const images = Array.from({length: 8}, (_, i) => ({mime: "image/png" as const, base64: Buffer.from("frame" + i).toString("base64")}));
  const body = {system: "Test isolated system", prompt: "Compare", images};
  const prepared = prepareText(body, true);
  const {requestDigest, contextTokens} = prepared;
  const req = {...request, requestDigest, contextTokens, choice: {...pin, provider, model: adapter.capabilities.model},
    required: [...authorCapabilities, "vision" as const]};
  const route = await router.resolve(req, signal);
  const reply = await router.critic({request: req, route}, prepared.input, signal);
  expect(reply).toEqual({usage: 57, verdict: {winner: "tie"}});
  const data = String(fetchImpl.mock.calls[0]![1]!.body);
  for (const image of images) expect(data).toContain(image.base64);
  expect(data).toContain(body.system);
  expect(data).not.toMatch(/write_file|request_media|read_file/);
  expect(prepareText({...body, system: "other"}, true).requestDigest).not.toBe(requestDigest);
  await expect(router.critic({request: req, route}, {...prepared.input, system: "other"}, signal))
    .rejects.toThrow("OPERATION_CONFLICT");
  expect(fetchImpl).toHaveBeenCalledOnce();
});
