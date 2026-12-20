import { getBuiltinProviderDefinition, resolveProviderStageCapabilities } from "@pressmake/agent/studio";
import { scanTextForSecrets } from "@pressmake/cloud-contract";
import { z } from "zod";
import { AuthorToolSchema, instructions } from "./tools.js";
import { textCapabilities, type CloudAdapter, type TextInput, type TextResult } from "./router.js";

const providers = { deepseek: "deepseek", gemini: "google", codex: "openai", claude: "anthropic" } as const;
type TextProvider = keyof typeof providers;
export interface TextDeployment {
  provider: TextProvider;
  model: string;
  efforts: string[];
  contextTokens: number;
  maxOutputTokens: number;
  estimate: CloudAdapter["estimate"];
  // Only this trusted adapter can read the service key.
  credential(): Promise<string>;
  fetchImpl?: typeof fetch;
}

const tools = AuthorToolSchema.options.map(schema => ({
  name: schema.shape.name.value,
  description: "Run " + schema.shape.name.value + " with one JSON-encoded argument object.",
  parameters: { type: "object", properties: { payload: { type: "string" } }, required: ["payload"] },
}));
const dataUrl = (image: NonNullable<TextInput["image"]>) => "data:" + image.mime + ";base64," + image.base64;

// Diagnostic redaction treats ordinary game code such as "key === ..." as
// credentials. Scan source with the publish policy and block exact key echoes
// only after reassembling and parsing the complete streamed payload.
function ensureSafe(text: string, key: string) {
  const variants = [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key),
    Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url")];
  if (variants.some(v => text.includes(v)) || scanTextForSecrets(text).length) throw Error("UNSAFE_PAYLOAD");
}

function wire(config: TextDeployment, input: TextInput, effort: string, key: string) {
  const { model, provider, maxOutputTokens } = config;
  const base = getBuiltinProviderDefinition(providers[provider])?.baseUrl;
  if (!base?.startsWith("https://")) throw Error("ROUTE_UNAVAILABLE");
  const { prompt, image } = input;
  const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream" });
  switch (provider) {
    case "deepseek":
      headers.set("authorization", "Bearer " + key);
      return { headers, url: base + "/chat/completions", body: { model, stream: true,
        stream_options: { include_usage: true }, max_tokens: maxOutputTokens, reasoning_effort: effort,
        messages: [{ role: "system", content: instructions }, { role: "user", content: image ? [
          { type: "text", text: prompt }, { type: "image_url", image_url: { url: dataUrl(image) } },
        ] : prompt }],
        tools: tools.map(fn => ({ type: "function", function: fn })) } };
    case "codex":
      headers.set("authorization", "Bearer " + key);
      return { headers, url: base + "/responses", body: { model, instructions, stream: true, store: false,
        max_output_tokens: maxOutputTokens, reasoning: { effort }, parallel_tool_calls: false,
        tools: tools.map(fn => ({ type: "function", ...fn, strict: false })), tool_choice: "required",
        input: [{ role: "user", content: [{ type: "input_text", text: prompt },
          ...(image ? [{ type: "input_image", image_url: dataUrl(image) }] : [])] }] } };
    case "claude":
      headers.set("x-api-key", key);
      headers.set("anthropic-version", "2023-06-01");
      return { headers, url: base + "/v1/messages", body: { model, system: instructions, stream: true,
        max_tokens: maxOutputTokens, output_config: { effort },
        tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
        messages: [{ role: "user", content: [{ type: "text", text: prompt },
          ...(image ? [{ type: "image", source: { type: "base64", media_type: image.mime, data: image.base64 } }] : [])] }] } };
    case "gemini":
      headers.set("x-goog-api-key", key);
      return { headers, url: base + "/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
        body: { systemInstruction: { parts: [{ text: instructions }] },
          generationConfig: { maxOutputTokens, thinkingConfig: { thinkingLevel: effort.toUpperCase() } },
          contents: [{ role: "user", parts: [{ text: prompt },
            ...(image ? [{ inlineData: { mimeType: image.mime, data: image.base64 } }] : [])] }],
          tools: [{ functionDeclarations: tools }], toolConfig: { functionCallingConfig: { mode: "ANY" } } } };
  }
}

async function* events(response: Response, signal: AbortSignal) {
  if (!response.ok || !response.body || response.redirected) throw Error("PROVIDER_ERROR");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let pending = "";
  let received = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if ((received += value.length) > 8 * 1024 * 1024) throw Error("RESPONSE_LIMIT");
      pending += decoder.decode(value, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop()!;
      for (const block of blocks) {
        const data = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (data === "[DONE]") return;
        if (data) yield JSON.parse(data) as unknown;
      }
    }
    if ((pending + decoder.decode()).trim()) throw Error("INCOMPLETE_STREAM");
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
  }
}

const count = z.number().int().safe().nonnegative();
const deepseek = z.object({
  choices: z.array(z.object({ finish_reason: z.string().nullish(), delta: z.object({
    tool_calls: z.array(z.object({ index: z.literal(0), function: z.object({
      name: z.string().nullish(), arguments: z.string().nullish(),
    }) })).nullish(),
  }) })).max(1), usage: z.object({ total_tokens: count }).nullish(),
});
const gemini = z.object({
  candidates: z.array(z.object({ finishReason: z.string().optional(), content: z.object({
    parts: z.array(z.object({ functionCall: z.object({ name: z.string(), args: z.unknown() }).optional() })),
  }).optional() })).max(1).optional(), usageMetadata: z.object({ totalTokenCount: count }).optional(),
});
const responseDone = z.object({ response: z.object({ status: z.literal("completed"),
  usage: z.object({ total_tokens: count }), output: z.array(z.object({
    type: z.string(), name: z.string().optional(), arguments: z.string().optional(),
  })) }) });

async function decode(provider: TextProvider, response: Response, key: string, signal: AbortSignal): Promise<TextResult> {
  let name: string | undefined;
  let args = "";
  let usage: number | undefined;
  let inputTokens: number | undefined;
  let finished = false;
  const setName = (value: string) => {
    if (name) throw Error("MULTIPLE_CALLS");
    name = value;
  };
  for await (const raw of events(response, signal)) {
    const event = z.object({ type: z.string().optional(), error: z.unknown().optional() }).parse(raw);
    if (event.error || event.type === "error") throw Error("PROVIDER_ERROR");
    switch (provider) {
      case "deepseek": {
        const { choices, usage: totals } = deepseek.parse(raw);
        for (const call of choices[0]?.delta.tool_calls ?? []) {
          if (call.function.name) setName(call.function.name);
          args += call.function.arguments ?? "";
        }
        if (choices[0]?.finish_reason === "tool_calls") finished = true;
        if (totals) usage = totals.total_tokens;
        break;
      }
      case "codex": {
        if (event.type !== "response.completed") break;
        const { response } = responseDone.parse(raw);
        for (const item of response.output.filter(v => v.type === "function_call")) {
          setName(z.string().parse(item.name));
          args = z.string().parse(item.arguments);
        }
        usage = response.usage.total_tokens;
        finished = true;
        break;
      }
      case "claude": {
        if (event.type === "message_start") {
          const totals = z.object({ message: z.object({ usage: z.object({ input_tokens: count,
            cache_creation_input_tokens: count.nullish(), cache_read_input_tokens: count.nullish() }) }) }).parse(raw).message.usage;
          inputTokens = totals.input_tokens + (totals.cache_creation_input_tokens ?? 0) + (totals.cache_read_input_tokens ?? 0);
        } else if (event.type === "content_block_start") {
          const block = z.object({ content_block: z.object({ type: z.string(), name: z.string().optional() }) }).parse(raw);
          if (block.content_block.type === "tool_use") setName(z.string().parse(block.content_block.name));
        } else if (event.type === "content_block_delta") {
          const { delta } = z.object({ delta: z.object({ partial_json: z.string().optional() }) }).parse(raw);
          args += delta.partial_json ?? "";
        } else if (event.type === "message_delta" && inputTokens !== undefined) {
          const totals = z.object({ usage: z.object({ output_tokens: count }),
            delta: z.object({ stop_reason: z.literal("tool_use") }) }).parse(raw);
          usage = inputTokens + totals.usage.output_tokens;
        } else if (event.type === "message_stop") finished = true;
        break;
      }
      case "gemini": {
        const { candidates, usageMetadata } = gemini.parse(raw);
        for (const part of candidates?.[0]?.content?.parts ?? []) {
          if (!part.functionCall) continue;
          setName(part.functionCall.name);
          args = JSON.stringify(part.functionCall.args);
        }
        if (candidates?.[0]?.finishReason === "STOP") finished = true;
        if (usageMetadata) usage = usageMetadata.totalTokenCount;
        break;
      }
    }
  }
  if (!finished || usage === undefined || !name) throw Error("INCOMPLETE_STREAM");
  const { payload } = z.object({ payload: z.string() }).strict().parse(JSON.parse(args));
  const fields = z.record(z.unknown()).parse(JSON.parse(payload));
  if (Object.hasOwn(fields, "name")) throw Error("INVALID_TOOL");
  const tool = AuthorToolSchema.parse({ name, ...fields });
  ensureSafe(JSON.stringify(tool), key);
  return { tool, usage };
}

export function textAdapter(config: TextDeployment): CloudAdapter {
  const { provider, model, efforts, contextTokens } = config;
  const builtin = getBuiltinProviderDefinition(providers[provider]);
  if (!builtin?.stageCapabilities.toolCalling || !(config.maxOutputTokens > 0 && config.maxOutputTokens < contextTokens)) {
    throw Error("INVALID_ADAPTER");
  }
  const pinned = Object.freeze({ ...config });
  const vision = resolveProviderStageCapabilities(providers[provider], model).multimodalVision;
  return {
    capabilities: { provider, model, efforts: [...efforts], contextTokens: contextTokens - pinned.maxOutputTokens, channel: "cloud_api",
      requiresReferenceImage: false, billingUnit: "tokens",
      capabilities: textCapabilities(vision) },
    estimate: config.estimate,
    async text(route, input, signal) {
      if (input.image && !vision) throw Error("ROUTE_UNAVAILABLE");
      try {
        const key = (await pinned.credential()).trim();
        signal.throwIfAborted();
        if (key.length < 4 || route.provider !== provider || route.model !== model ||
          !efforts.includes(route.effort)) throw Error("INVALID_ADAPTER");
        const { url, headers, body } = wire(pinned, input, route.effort, key);
        headers.set("x-client-request-id", route.operationId);
        const data = JSON.stringify(body);
        ensureSafe(data, key);
        const response = await (pinned.fetchImpl ?? fetch)(url, {
          method: "POST", headers, body: data, signal, redirect: "error", credentials: "omit",
        });
        return await decode(provider, response, key, signal);
      } catch {
        throw Error("RECONCILIATION_REQUIRED");
      }
    },
  };
}
