import { getBuiltinProviderDefinition, resolveProviderStageCapabilities } from "@pressmake/agent/studio";
import { scanTextForSecrets } from "@pressmake/cloud-contract";
import { z } from "zod";
import { STUDIO_TEXT_MODELS } from "@pressmake/protocol/studio";
export { defaultComposeContext } from "./context.js";
import { AuthorToolSchema, instructions, digest } from "./tools.js";
import { AmbiguousSubmission, TextResultSchema, inputImages, textCapabilities, type CriticResult, type CloudAdapter, type TextInput, type TextResult } from "./router.js";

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

// Accept patch_file as an alias on input, but advertise a single replacement tool.
const authorTools = AuthorToolSchema.options.filter(schema => schema.shape.name.value !== "patch_file").map(schema => {
  const name = schema.shape.name.value;
  // Double encoding a whole source file makes nested quotes and newlines
  // fragile. Keep the field set in sync with the strict execution schema.
  if (name === "write_file" || name === "edit_file") {
    const required = Object.keys(schema.shape).filter(field => field !== "name");
    const properties = Object.fromEntries(required.map(field => [field,
      field === "parentRevision" ? { type: "integer", description: "The supplied project parent revision." } : { type: "string" },
    ]));
    return { name, description: name === "write_file" ? "Write a complete source file." :
      "Replace one exact, unique match in an existing source file.", parameters: { type: "object", properties, required } };
  }
  return { name, description: "Run " + name + " with one JSON-encoded argument object.",
    parameters: { type: "object", properties: { payload: { type: "string" } }, required: ["payload"] } };
});
const criticTools = [{
  name: "visual_review", description: "Return the required anonymous comparison as a JSON string in payload.",
  parameters: { type: "object", properties: { payload: { type: "string" } }, required: ["payload"] },
}];

// Account for the actual serialized instructions, declarations and every frame.
// The upper image allowance covers the bounded 2 MP diagnostic viewport.
export function prepareText(input: TextInput, critic = false) {
  const system = input.system ?? instructions;
  const tools = critic ? criticTools : authorTools;
  const imageTokens = inputImages(input).length * 4096;
  const bound = { ...input, system, toolsDigest: digest(tools), imageTokens };
  return { input: bound, requestDigest: digest(bound), contextTokens: imageTokens +
    Buffer.byteLength(system) + Buffer.byteLength(input.prompt) + Buffer.byteLength(JSON.stringify(tools)) + 1024 };
}
const dataUrl = (image: NonNullable<TextInput["image"]>) => "data:" + image.mime + ";base64," + image.base64;

// Diagnostic redaction treats ordinary game code such as "key === ..." as
// credentials. Scan source with the publish policy and block exact key echoes
// only after reassembling and parsing the complete streamed payload.
function ensureSafe(text: string, key: string) {
  const variants = [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key),
    Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url")];
  if (variants.some(v => text.includes(v)) || scanTextForSecrets(text).length) throw Error("UNSAFE_PAYLOAD");
}

function wire(config: TextDeployment, input: TextInput, effort: string, key: string, critic: boolean) {
  const { model, provider, maxOutputTokens } = config;
  const base = getBuiltinProviderDefinition(providers[provider])?.baseUrl;
  if (!base?.startsWith("https://")) throw Error("ROUTE_UNAVAILABLE");
  const preset = STUDIO_TEXT_MODELS.find(item => item.provider === provider && item.model === model);
  const levels: Readonly<Record<string, string>> | undefined = preset?.efforts;
  const wireEffort = levels && Object.hasOwn(levels, effort) ? levels[effort] : undefined;
  const { prompt, system = instructions } = input;
  const tools = critic ? criticTools : authorTools;
  const images = inputImages(input);
  const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream" });
  switch (provider) {
    case "deepseek":
      headers.set("authorization", "Bearer " + key);
      return { headers, url: base + "/chat/completions", body: { model, stream: true,
        stream_options: { include_usage: true }, max_tokens: maxOutputTokens, reasoning_effort: wireEffort ?? effort, tool_choice: "required",
        messages: [{ role: "system", content: system }, { role: "user", content: images.length ? [
          { type: "text", text: prompt }, ...images.map(image => ({ type: "image_url", image_url: { url: dataUrl(image) } })),
        ] : prompt }],
        tools: tools.map(fn => ({ type: "function", function: fn })) } };
    case "codex":
      headers.set("authorization", "Bearer " + key);
      return { headers, url: base + "/responses", body: { model, instructions: system, stream: true, store: false,
        max_output_tokens: maxOutputTokens, reasoning: { effort: wireEffort ?? effort }, parallel_tool_calls: true,
        tools: tools.map(fn => ({ type: "function", ...fn, strict: true,
          parameters: { ...fn.parameters, additionalProperties: false } })), tool_choice: "required",
        input: [{ role: "user", content: [{ type: "input_text", text: prompt },
          ...images.map(image => ({ type: "input_image", image_url: dataUrl(image) }))] }] } };
    case "claude":
      headers.set("x-api-key", key);
      headers.set("anthropic-version", "2023-06-01");
      return { headers, url: base + "/v1/messages", body: { model, system, stream: true,
        max_tokens: maxOutputTokens, output_config: { effort: wireEffort ?? effort },
        tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
        messages: [{ role: "user", content: [{ type: "text", text: prompt },
          ...images.map(image => ({ type: "image", source: { type: "base64", media_type: image.mime, data: image.base64 } }))] }] } };
    case "gemini":
      headers.set("x-goog-api-key", key);
      return { headers, url: base + "/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
        body: { systemInstruction: { parts: [{ text: system }] },
          generationConfig: { maxOutputTokens, thinkingConfig: { thinkingLevel: wireEffort ?? effort.toUpperCase() } },
          contents: [{ role: "user", parts: [{ text: prompt },
            ...images.map(image => ({ inlineData: { mimeType: image.mime, data: image.base64 } }))] }],
          tools: [{ functionDeclarations: tools }], toolConfig: { functionCallingConfig: { mode: "ANY" } } } };
  }
}

const payloadLimit = 8 * 1024 * 1024;

// Per upstream request, never a wall clock on a project, lease or author turn.
// Reasoning models can be silent before the first visible token. Leave more
// room there than between deltas, especially for maximum reasoning.
export function outputWindows(model: string, effort: string) {
  const preset = STUDIO_TEXT_MODELS.find(p => p.model === model);
  const silent = !preset || preset.provider === "codex" || preset.provider === "gemini";
  const factor = effort === "medium" ? 1 : effort === "high" ? 2 : 3;
  return {first: (silent ? 180_000 : 120_000) * factor, gap: (silent ? 90_000 : 60_000) * factor};
}

// Only response data counts. Comments, role announcements, empty deltas,
// usage-only packets and provider pings cannot keep the execution slot.
function outputWatch(parent: AbortSignal, windows: ReturnType<typeof outputWindows>) {
  const idle = new AbortController();
  const signal = AbortSignal.any([parent, idle.signal]);
  let first = true;
  const stall = () => idle.abort(new AmbiguousSubmission(first ? "FIRST_OUTPUT_STALLED" : "OUTPUT_STALLED"));
  let timer = setTimeout(stall, windows.first);
  return {
    signal,
    progress() {
      if (first) {
        first = false;
        clearTimeout(timer);
        timer = setTimeout(stall, windows.gap);
      } else timer.refresh();
    },
    stop() { clearTimeout(timer); },
  };
}

// An abort normally rejects fetch. Do not depend on an adapter settling its
// promise (or a late response body closing) before returning the lease.
async function receiveHeaders(request: Promise<Response>, signal: AbortSignal) {
  let reject!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_, fail) => { reject = fail; });
  const cancel = () => reject(signal.reason);
  signal.addEventListener("abort", cancel, {once: true});
  try {
    if (signal.aborted) cancel();
    return await Promise.race([interrupted, request.then(response => {
      if (signal.aborted) void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      return response;
    })]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function* events(response: Response, signal: AbortSignal, maxOutputTokens: number) {
  // Token-by-token streams repeat the SSE envelope and provider metadata.
  // Bound transport overhead separately from the actual retained tool data.
  const wireLimit = payloadLimit + Math.min(maxOutputTokens, 48_000) * 1024;
  if (!response.ok || !response.body || response.redirected) throw Error("PROVIDER_ERROR");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let line = "", block = "", received = 0, blockBytes = 0;
  let afterCR = false;
  const dataOf = (text: string) => text.split("\n").filter(part => part.startsWith("data:"))
    .map(part => part.slice(5).trimStart()).join("\n");
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      // Decode up to each line ending. An invalid byte after a complete event
      // must not invalidate it just because fetch coalesced the two chunks.
      let start = 0;
      for (let i = 0; i <= value.length; i++) {
        const byte = value[i];
        if (afterCR && byte !== undefined) {
          afterCR = false;
          if (byte === 10) { start++; received++; continue; }
        }
        const end = i === value.length;
        if (!end && byte !== 10 && byte !== 13) continue;
        const size = i - start + (end ? 0 : 1);
        received += size;
        blockBytes += size;
        if (received > wireLimit || blockBytes > payloadLimit + 4) throw Error("RESPONSE_LIMIT");
        if (i > start) line += decoder.decode(value.subarray(start, i), { stream: true });
        if (end) break;
        line += decoder.decode();
        afterCR = byte === 13;
        start = i + 1;
        if (line) {
          block += line + "\n";
          line = "";
          continue;
        }
        const data = dataOf(block);
        block = "";
        blockBytes = 0;
        if (data === "[DONE]") return;
        if (data) yield { data, complete: true };
      }
    }
    const trailing = dataOf(block + line + decoder.decode());
    // Preserve the existing EOF accounting fallback, never dispatch a tool
    // from a frame that lacked its terminating blank line.
    if (trailing && trailing !== "[DONE]") yield { data: trailing, complete: false };
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

const count = z.number().int().safe().nonnegative();
const deepseekEnvelope = z.object({
  choices: z.array(z.object({ finish_reason: z.string().nullish() })).max(1),
});
const deepseek = z.object({
  choices: z.array(z.object({ finish_reason: z.string().nullish(), delta: z.object({
    content: z.string().nullish(), reasoning_content: z.string().nullish(),
    tool_calls: z.array(z.object({ index: count, function: z.object({
      name: z.string().nullish(), arguments: z.string().nullish(),
    }) })).nullish(),
  }).optional() })).max(1),
});
const geminiEnvelope = z.object({
  candidates: z.array(z.object({ finishReason: z.string().optional() })).max(1).optional(),
});
const gemini = z.object({
  candidates: z.array(z.object({ finishReason: z.string().optional(), content: z.object({
    parts: z.array(z.object({ text: z.string().optional(), functionCall: z.object({ name: z.string(), args: z.unknown() }).optional() })),
  }).optional() })).max(1).optional(),
});
const totals = z.object({ usage: z.object({ total_tokens: count }) });
const metadata = z.object({ usageMetadata: z.object({ totalTokenCount: count }) });
const blockIndex = z.object({ index: count });
type Call = { name: string; args: string };
type Repair = Extract<TextResult, { repair: string }>["repair"];

function parseCall({ name, args }: Call, key: string) {
  const outer: unknown = JSON.parse(args);
  const fields: unknown = outer && typeof outer === "object" && Object.hasOwn(outer, "payload")
    ? JSON.parse(z.object({ payload: z.string() }).strict().parse(outer).payload) : outer;
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.hasOwn(fields, "name") ||
    Object.hasOwn(fields, "__proto__")) throw Error("INVALID_TOOL");
  ensureSafe(JSON.stringify(fields), key);
  // Providers commonly spell the project root as ".". Only list_dir
  // accepts an omitted path. Keep all other fields for strict validation.
  const normalized = { ...fields };
  if (name === "list_dir" && "path" in normalized && typeof normalized.path === "string") {
    const path = normalized.path;
    if (path === "." || path === "./") Reflect.deleteProperty(normalized, "path");
    else if (path.endsWith("/") && !path.endsWith("//")) normalized.path = path.slice(0, -1);
  }
  const tool = AuthorToolSchema.parse({ name, ...normalized });
  ensureSafe(JSON.stringify(tool), key);
  return tool;
}

// Metering and tool validation are independent. Drain malformed frames so a
// later usage-only event can still settle the original paid submission.
async function decode({ provider, maxOutputTokens }: TextDeployment, response: Response, key: string,
  { signal, progress }: ReturnType<typeof outputWatch>, critic: boolean): Promise<TextResult | CriticResult> {
  const calls = new Map<number, Call>();
  let usage: number | undefined;
  let compatibilityUsage: number | undefined;
  let inputTokens: number | undefined;
  let finished = false;
  let terminal = false;
  let repair: Repair | undefined;
  let retained = 0;
  function append(index: number, name: string, args: string) {
    retained += Buffer.byteLength(name) + Buffer.byteLength(args);
    if (retained > payloadLimit) {
      // Continue draining for final usage. Do not execute partial calls.
      repair = "INVALID_STREAM";
      return;
    }
    const call = calls.get(index) ?? { name: "", args: "" };
    if ((name && !call.name) || args) progress();
    if (name && call.name && name !== call.name) repair = "INVALID_TOOL";
    if (name) call.name = name;
    call.args += args;
    calls.set(index, call);
  }
  function consume(raw: unknown) {
    const { type, error } = z.object({ type: z.unknown(), error: z.unknown() }).parse(raw);
    if (error || type === "error") repair = "INVALID_STREAM";
    switch (provider) {
      case "deepseek": {
        // Running token estimates on a non-terminal delta cannot settle a call.
        // A malformed tool on the terminal page must not discard its receipt.
        const page = deepseekEnvelope.safeParse(raw).data;
        const empty = page?.choices.length === 0;
        const ended = !!page?.choices[0]?.finish_reason?.trim();
        const failed = empty && z.object({message: z.string().min(1)}).safeParse(error).success;
        if (ended || failed) terminal = true;
        if (empty || ended) {
          const total = totals.safeParse(raw).data?.usage.total_tokens;
          // A bare compatibility page is conclusive only after a finish
          // marker or at clean EOF. Never carry it into a later choice.
          if (terminal) usage = total;
          else compatibilityUsage = total;
        }
        const choice = deepseek.parse(raw).choices[0];
        if (choice?.delta?.content || choice?.delta?.reasoning_content) progress();
        for (const { index, function: fn } of choice?.delta?.tool_calls ?? []) {
          append(index, fn.name ?? "", fn.arguments ?? "");
        }
        if (choice?.finish_reason === "length") repair = "MAX_TOKENS";
        if (choice?.finish_reason === "tool_calls") finished = true;
        break;
      }
      case "codex": {
        if (typeof type === "string" && ["response.output_text.delta", "response.function_call_arguments.delta",
          "response.reasoning_text.delta", "response.reasoning_summary_text.delta"].includes(type) &&
          z.object({delta: z.string().min(1)}).safeParse(raw).success) progress();
        if (type !== "response.completed" && type !== "response.incomplete" && type !== "response.failed") break;
        const { response } = z.object({ response: totals.passthrough() }).parse(raw);
        terminal = true;
        usage = response.usage.total_tokens;
        if (type === "response.incomplete") repair = "MAX_TOKENS";
        const output = z.array(z.object({ type: z.string() }).passthrough()).parse(response.output);
        for (const item of output) {
          if (item.type === "function_call") {
            append(calls.size, z.string().parse(item.name), z.string().parse(item.arguments));
          }
        }
        finished = type === "response.completed" && response.status === "completed";
        break;
      }
      case "claude": {
        if (type === "message_start") {
          const input = z.object({ message: z.object({ usage: z.object({ input_tokens: count,
            cache_creation_input_tokens: count.nullish(), cache_read_input_tokens: count.nullish() }) }) }).parse(raw).message.usage;
          inputTokens = input.input_tokens + (input.cache_creation_input_tokens ?? 0) + (input.cache_read_input_tokens ?? 0);
        } else if (type === "content_block_start") {
          const { index, content_block: block } = blockIndex.extend({
            content_block: z.object({ type: z.string(), name: z.string().optional(), input: z.record(z.unknown()).optional() }),
          }).parse(raw);
          if (block.type === "tool_use") {
            if (calls.has(index)) repair = "INVALID_TOOL";
            append(index, z.string().parse(block.name),
              block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : "");
          }
        } else if (type === "content_block_delta") {
          const { index, delta } = blockIndex.extend({ delta: z.object({ partial_json: z.string().optional(),
            text: z.string().optional(), thinking: z.string().optional() }) }).parse(raw);
          if (delta.thinking || delta.text) progress();
          if (delta.partial_json !== undefined) {
            const call = calls.get(index);
            if (!call) repair = "INVALID_STREAM";
            else append(index, "", delta.partial_json);
          }
        } else if (type === "content_block_stop") {
          const { index } = blockIndex.parse(raw);
          const call = calls.get(index);
          if (call && !call.args) append(index, "", "{}");
        } else if (type === "message_delta" && inputTokens !== undefined) {
          const reason = z.object({ delta: z.object({ stop_reason: z.string().nullish() }) }).parse(raw).delta.stop_reason;
          if (!reason) break;
          terminal = true;
          usage = count.parse(inputTokens + z.object({ usage: z.object({ output_tokens: count }) }).parse(raw).usage.output_tokens);
          if (reason === "max_tokens") repair = "MAX_TOKENS";
          finished = reason === "tool_use";
        }
        break;
      }
      case "gemini": {
        // A malformed tool payload does not invalidate an independent terminal receipt.
        const reason = geminiEnvelope.safeParse(raw).data?.candidates?.[0]?.finishReason;
        if (reason && reason !== "FINISH_REASON_UNSPECIFIED") terminal = true;
        // Only the terminal frame or a later usage page can settle this call.
        if (terminal) usage = metadata.safeParse(raw).data?.usageMetadata.totalTokenCount ?? usage;
        const candidate = gemini.parse(raw).candidates?.[0];
        for (const { functionCall, text } of candidate?.content?.parts ?? []) {
          if (text) progress();
          if (functionCall) append(calls.size, functionCall.name, JSON.stringify(functionCall.args));
        }
        if (candidate?.finishReason === "MAX_TOKENS") repair = "MAX_TOKENS";
        if (candidate?.finishReason === "STOP") finished = true;
        break;
      }
    }
  }
  try {
    for await (const {data, complete} of events(response, signal, maxOutputTokens)) {
      compatibilityUsage = undefined;
      if (!complete) repair = "INVALID_STREAM";
      try {
        consume(JSON.parse(data));
      } catch {
        repair = "INVALID_STREAM";
      }
      // Some transports keep the SSE connection open past a complete reply.
      // Retain the terminal receipt independently of tool validation.
      if (terminal && usage !== undefined) break;
    }
    usage ??= compatibilityUsage;
  } catch (error) {
    if (signal.reason instanceof AmbiguousSubmission) throw signal.reason;
    if (usage === undefined) {
      throw new AmbiguousSubmission(error instanceof Error && error.message === "RESPONSE_LIMIT" ? "RESPONSE_LIMIT" : "TRANSPORT");
    }
    repair = "INVALID_STREAM";
  }
  // Even a clean HTTP EOF can arrive between candidates. Interim usage
  // cannot authorize a settlement and a new paid request.
  if (usage === undefined) throw new AmbiguousSubmission("MISSING_USAGE");
  if (repair || !finished || !calls.size) return { repair: repair ?? "NO_TOOL", usage };
  try {
    const ordered = [...calls].sort(([a], [b]) => a - b);
    if (provider === "deepseek" && ordered.some(([index], position) => index !== position)) {
      return { repair: "INVALID_STREAM", usage };
    }
    if (critic) {
      const call = ordered[0]![1];
      if (ordered.length !== 1 || call.name !== "visual_review") return { usage };
      const { payload } = z.object({ payload: z.string().max(16384) }).strict().parse(JSON.parse(call.args));
      const verdict: unknown = JSON.parse(payload);
      ensureSafe(JSON.stringify(verdict), key);
      return { usage, verdict };
    }
    const tools = ordered.map(([, call]) => parseCall(call, key));
    return tools.length === 1 ? { tool: tools[0]!, usage } : { tools, usage };
  } catch (error) {
    return { usage, repair: error instanceof SyntaxError ? "INVALID_ARGUMENTS" :
      error instanceof Error && error.message === "UNSAFE_PAYLOAD" ? "UNSAFE_PAYLOAD" : "INVALID_TOOL" };
  }
}

export function textAdapter(config: TextDeployment): CloudAdapter {
  const { provider, model, efforts, contextTokens } = config;
  const builtin = getBuiltinProviderDefinition(providers[provider]);
  if (!builtin?.stageCapabilities.toolCalling || !(config.maxOutputTokens > 0 && config.maxOutputTokens < contextTokens)) {
    throw Error("INVALID_ADAPTER");
  }
  const pinned = Object.freeze({ ...config });
  const vision = resolveProviderStageCapabilities(providers[provider], model).multimodalVision;
  async function send(route: Parameters<NonNullable<CloudAdapter["text"]>>[0], input: TextInput,
      signal: AbortSignal, critic: boolean): Promise<TextResult | CriticResult> {
    if (inputImages(input).length && !vision) throw Error("ROUTE_UNAVAILABLE");
    if (input.toolsDigest && (input.toolsDigest !== digest(critic ? criticTools : authorTools) ||
        input.imageTokens !== inputImages(input).length * 4096))
      return { rejected: "INVALID_ADAPTER", usage: 0 };
    let key: string, url: string, headers: Headers, data: string;
    try {
      key = (await pinned.credential()).trim();
      if (key.length < 4 || route.provider !== provider || route.model !== model ||
        !efforts.includes(route.effort)) return { rejected: "INVALID_ADAPTER", usage: 0 };
      const request = wire(pinned, input, route.effort, key, critic);
      ({ url, headers } = request);
      headers.set("x-client-request-id", route.operationId);
      data = JSON.stringify(request.body);
      ensureSafe(data, key);
    } catch (error) {
      return { rejected: error instanceof Error && error.message === "UNSAFE_PAYLOAD"
        ? "PROVIDER_REQUEST_BLOCKED" : "INVALID_ADAPTER", usage: 0 };
    }
    signal.throwIfAborted();
    const watch = outputWatch(signal, outputWindows(model, route.effort));
    try {
      const response = await receiveHeaders((pinned.fetchImpl ?? fetch)(url, {
        method: "POST", headers, body: data, signal: watch.signal, redirect: "error", credentials: "omit",
      }), watch.signal);
      if (!response.ok) {
        const { status } = response;
        void response.body?.cancel().catch(() => {});
        if (status >= 400 && status < 500 && status !== 408 && status !== 499) {
          return { rejected: "PROVIDER_REQUEST_REJECTED", status, usage: 0 };
        }
        throw new AmbiguousSubmission("HTTP", status);
      }
      return await decode(pinned, response, key, watch, critic);
    } finally {
      watch.stop();
    }
  }
  return {
    capabilities: { provider, model, efforts: [...efforts], contextTokens: contextTokens - pinned.maxOutputTokens, channel: "cloud_api",
      requiresReferenceImage: false, billingUnit: "tokens", capabilities: textCapabilities(vision) },
    estimate: config.estimate,
    async text(route, input, signal) {
      return TextResultSchema.parse(await send(route, input, signal, false));
    },
    async critic(route, input, signal) {
      return send(route, input, signal, true);
    },
  };
}
