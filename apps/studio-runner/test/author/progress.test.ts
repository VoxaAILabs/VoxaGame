import { afterEach, expect, it, vi } from "vitest";
import { canonicalJson } from "@pressmake/protocol";
import { CloudRouter, digest, outputWindows, prepareText, runAuthorLease, type TextDeployment } from "../../src/author/index.js";
import { deployment, harness, pin, play, signal, stream, write } from "./support.js";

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

it("replays an unexecuted legacy reservation byte for byte before migrating its stale reads", async () => {
  const h = harness();
  const read = { name: "read_file", path: write.path } as const;
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(stream("deepseek", read))
    .mockResolvedValueOnce(stream("deepseek", write)).mockResolvedValueOnce(stream("deepseek", play, true));
  const phase = await runAuthorLease(h.launcher, h.runtime(send), h.snapshot());
  expect(phase.stage).toBe("pending_reconciliation");
  const cp = h.lease.checkpoint!;
  if (cp.phase.stage !== "pending_reconciliation") throw Error("Missing submission");
  // Restore the old append-only shape and its request digest. The
  // unversioned request included the pre-edit read next to the write receipt.
  delete cp.projectionVersion;
  delete cp.projectionLimit;
  const { current: _, ...receipt } = cp.history[0]!;
  cp.history = [{ tool: "read_file", path: read.path, turn: 2, result: { content: "export const jump = 1;", next: null } },
    receipt];
  const wire = JSON.parse(String(send.mock.calls[2]![1]!.body));
  wire.messages[1].content = canonicalJson({ ...JSON.parse(wire.messages[1].content), recent: cp.history });
  const input = prepareText({ system: wire.messages[0].content, prompt: wire.messages[1].content });
  const { request, route } = cp.phase.submission.operation;
  request.requestDigest = route.requestDigest = input.requestDigest;
  request.contextTokens = input.contextTokens;
  h.lease.job.checkpointDigest = digest(cp);
  const { operationId, requestDigest } = route;
  const resume = { kind: "reconciled", operationId, requestDigest, result: "not_executed" } as const;
  h.commands.push({ name: "edit_file", path: write.path, parentRevision: 1, find: "12", replace: "26" }, play);
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim(resume))).stage).toBe("waiting_playtest");
  expect(h.requests[0]).toEqual({ body: JSON.stringify(wire), operationId });
  expect(h.requests[1]!.body).not.toContain("export const jump = 1;");
  expect(h.requests[1]!.body).toContain("export const jump = 26;");
  expect(h.lease.checkpoint!.projectionVersion).toBe(1);
});

it("pins the projection budget for a submitted turn across a larger deployment window", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 100_000;
  const large = { ...write, content: "export const speed = 17;\n//" + "x".repeat(31_000) };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(stream("deepseek", large))
    .mockResolvedValueOnce(stream("deepseek", play, true));
  const adapter = deployment(send);
  adapter.capabilities.contextTokens = 28_000;
  const runtime = { ...h.runtime(), router: new CloudRouter([adapter]) };
  const phase = await runAuthorLease(h.launcher, runtime, h.snapshot());
  if (phase.stage !== "pending_reconciliation") throw Error("Missing submission");
  const { operationId, requestDigest } = phase.submission.operation.route;
  const body = String(send.mock.calls[1]![1]!.body);
  expect(JSON.parse(JSON.parse(body).messages[1].content).recent[0].current.partial).toBe(true);
  h.commands.push(play);
  const resume = { kind: "reconciled", operationId, requestDigest, result: "not_executed" } as const;
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim(resume))).stage).toBe("waiting_playtest");
  expect(h.requests).toEqual([{ body, operationId }]);
});

it("executes a reconciled read prefix and write suffix only once after losing the settlement acknowledgement", async () => {
  const h = harness();
  const send = vi.fn(async () => stream("deepseek", write, true));
  const phase = await runAuthorLease(h.launcher, h.runtime(send), h.snapshot());
  if (phase.stage !== "pending_reconciliation") throw Error("Missing submission");
  const { operationId, requestDigest } = phase.submission.operation.route;
  const read = { name: "read_file", path: write.path } as const;
  const resume = { kind: "reconciled" as const, operationId, requestDigest,
    result: { tools: [read, read, write, play], usage: 57 } };
  h.state.crashAfter = "reply";
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.reclaim(resume))).rejects.toThrow("SIMULATED_CRASH");
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.reclaim())).stage).toBe("waiting_playtest");
  expect(send).toHaveBeenCalledOnce();
  expect(h.commits.filter(c => c.reserve)).toHaveLength(1);
  expect(h.commits.filter(c => c.settle).map(c => c.settle!.operation.route.operationId)).toEqual([operationId]);
  expect(h.commits.filter(c => c.change)).toHaveLength(1);
});
