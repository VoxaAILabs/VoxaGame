import { afterEach, expect, it, vi } from "vitest";
import { outputWindows, runAuthorLease, type TextDeployment } from "../../src/author/index.js";
import { deployment, harness, pin, signal, stream, write } from "./support.js";

afterEach(() => { vi.useRealTimers(); });

it("parks a request even if its transport ignores abort and responds late", async () => {
  vi.useFakeTimers();
  let late!: (response: Response) => void;
  let requestSignal: AbortSignal | null | undefined;
  const adapter = deployment(async (_, init) => {
    requestSignal = init?.signal;
    return new Promise<Response>(resolve => { late = resolve; });
  });
  const route = {...pin, operationId: "test", requestDigest: "a".repeat(64), estimate: 80};
  const result = expect(adapter.text!(route, {prompt: "Build"}, signal)).rejects
    .toMatchObject({reason: "FIRST_OUTPUT_STALLED"});
  await vi.advanceTimersByTimeAsync(outputWindows(pin.model, "high").first);
  await result;
  expect(requestSignal?.aborted).toBe(true);
  expect(signal.aborted).toBe(false);
  const cancel = vi.fn();
  late(new Response(new ReadableStream({cancel})));
  await vi.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledOnce();
});

const reasoning = {
  deepseek: {choices: [{delta: {reasoning_content: "considering"}}]},
  claude: {type: "content_block_delta", index: 0, delta: {type: "thinking_delta", thinking: "considering"}},
  codex: {type: "response.reasoning_summary_text.delta", delta: "considering"},
  gemini: {candidates: [{content: {parts: [{thought: true, text: "considering"}]}}]},
};
const frame = (value: unknown) => Buffer.from("data: " + JSON.stringify(value) + "\n\n");
function open(provider: TextDeployment["provider"]) {
  vi.useFakeTimers();
  let push!: (bytes: Uint8Array) => void;
  const cancel = vi.fn();
  const send = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { push = bytes => controller.enqueue(bytes); }, cancel,
  })));
  const adapter = deployment(send, provider);
  const model = adapter.capabilities.model;
  const route = {...pin, provider, model, operationId: "test", requestDigest: "a".repeat(64), estimate: 80};
  const result = adapter.text!(route, {prompt: "Build"}, signal);
  return {send, cancel, result, emit: (bytes: Uint8Array) => push(bytes), ...outputWindows(model, route.effort)};
}

it.each(["deepseek", "claude", "codex", "gemini"] as const)(
  "allows %s reasoning beyond the first-output window, then accepts a complete reply without EOF", async provider => {
    const {send, cancel, result, first, gap, emit} = open(provider);
    await vi.advanceTimersByTimeAsync(first - 1);
    for (let i = 0; i < 6; i++) {
      emit(frame(reasoning[provider]));
      await vi.advanceTimersByTimeAsync(gap - 1);
    }
    expect(cancel).not.toHaveBeenCalled();
    emit(new Uint8Array(await stream(provider, write).arrayBuffer()));
    expect(await result).toEqual({tool: write, usage: 57});
    expect(send).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

it.each(["deepseek", "claude", "codex", "gemini"] as const)(
  "does not count empty frames, pings or partial usage as progress from %s", async provider => {
    const {result, first, gap, emit, cancel} = open(provider);
    const rejected = expect(result).rejects.toMatchObject({reason: "OUTPUT_STALLED"});
    await vi.advanceTimersByTimeAsync(first - 1);
    emit(frame(reasoning[provider]));
    for (let i = 0; i < 4; i++) {
      emit(Buffer.from(": ping\n\n"));
      emit(frame({type: "ping", choices: [{delta: {}}], usage: {total_tokens: 12}, usageMetadata: {totalTokenCount: 12}}));
      await vi.advanceTimersByTimeAsync(gap / 4);
    }
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
  });

it("retains a terminal receipt with a malformed tool even if the connection never closes", async () => {
  const {result, emit, cancel} = open("deepseek");
  await vi.advanceTimersByTimeAsync(0);
  emit(frame({choices: [{delta: {tool_calls: "broken"}, finish_reason: "tool_calls"}], usage: {total_tokens: 91}}));
  expect(await result).toEqual({repair: "INVALID_STREAM", usage: 91});
  expect(cancel).toHaveBeenCalledOnce();
});

it("preserves a metered submission with a stalled partial tool instead of sending again", async () => {
  vi.useFakeTimers();
  const h = harness();
  const send = vi.fn(async () => new Response(new ReadableStream({start(c) {
    c.enqueue(frame({choices: [{delta: {tool_calls: [{index: 0, function: {name: "write_file", arguments: "{"}}]}}],
      usage: {total_tokens: 2}}));
  }})));
  const run = () => runAuthorLease(h.launcher, h.runtime(send), h.snapshot());
  const running = run();
  await vi.advanceTimersByTimeAsync(outputWindows(pin.model, pin.effort).gap + 1);
  expect((await running).stage).toBe("pending_reconciliation");
  expect((await run()).stage).toBe("pending_reconciliation");
  expect(send).toHaveBeenCalledOnce();
  expect(h.commits.some(c => c.settle || c.change)).toBe(false);
  expect(outputWindows(pin.model, "xhigh").first).toBeGreaterThan(outputWindows(pin.model, "medium").first);
  expect(outputWindows("gpt-6.2-sol", "high").first).toBeGreaterThan(outputWindows(pin.model, "high").first);
});

it.each(["open", "same", "split", "bytes"] as const)(
  "reads a complete DeepSeek final event before any invalid suffix (%s)", async mode => {
    const {result, emit, send, cancel} = open("deepseek");
    await vi.advanceTimersByTimeAsync(0);
    const data = Buffer.concat([
      frame({choices: [{delta: {tool_calls: [{index: 0, function: {
        name: "request_decision", arguments: JSON.stringify({question: "蓝色?"}),
      }}]}}]}),
      frame({choices: [{index: 0, delta: {content: ""}, finish_reason: "tool_calls"}], usage: {total_tokens: 57}}),
    ]);
    const invalid = Buffer.of(255);
    if (mode === "bytes") for (const byte of data) emit(Buffer.of(byte));
    else if (mode === "same") emit(Buffer.concat([data, invalid]));
    else { emit(data); if (mode === "split") emit(invalid); }
    expect(await result).toEqual({tool: {name: "request_decision", question: "蓝色?"}, usage: 57});
    expect(send).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

it("separates explicit error receipts from unconfirmed usage-only pages", async () => {
  const failed = open("deepseek");
  await vi.advanceTimersByTimeAsync(0);
  failed.emit(frame({error: {type: "api_error", message: "Interrupted"}, choices: [], usage: {total_tokens: 53}}));
  expect(await failed.result).toEqual({repair: "INVALID_STREAM", usage: 53});
  expect(failed.cancel).toHaveBeenCalledOnce();
  const bare = open("deepseek");
  const stalled = expect(bare.result).rejects.toMatchObject({reason: "FIRST_OUTPUT_STALLED"});
  await vi.advanceTimersByTimeAsync(0);
  bare.emit(frame({choices: [], usage: {total_tokens: 51}}));
  bare.emit(frame({choices: [{delta: {}, finish_reason: "tool_calls"}]}));
  await vi.advanceTimersByTimeAsync(bare.first);
  await stalled;
  expect(bare.send).toHaveBeenCalledOnce();
});

it.each(["deepseek", "claude", "codex", "gemini"] as const)(
  "does not execute a %s terminal event without its SSE delimiter", async provider => {
    const body = (await stream(provider, write).text()).trimEnd().split("\r\n\r\n");
    if (provider === "claude") body.pop(); // message_stop normally follows the metered message_delta.
    if (provider === "deepseek") {
      body.pop();
      const last = JSON.parse(body.pop()!.slice(6));
      body.push("data: " + JSON.stringify({...last, usage: {total_tokens: 57}}));
    }
    const send = vi.fn(async () => new Response(body.join("\r\n\r\n")));
    const adapter = deployment(send, provider);
    const route = {...pin, provider, model: adapter.capabilities.model,
      operationId: "test", requestDigest: "a".repeat(64), estimate: 80};
    expect(await adapter.text!(route, {prompt: "Build"}, signal)).toEqual({repair: "INVALID_STREAM", usage: 57});
    expect(send).toHaveBeenCalledOnce();
  });
