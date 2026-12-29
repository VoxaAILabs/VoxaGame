import { expect, it, vi } from "vitest";
import { CloudRouter, digest, mediaAdapter, runAuthorLease, type AuthorTool, type TextDeployment } from "../../src/author/index.js";
import { deployment, harness, pin, play, secret, signal, stream, write } from "./support.js";

const read = { name: "read_file", path: write.path } as const;
function sse(...frames: unknown[]) {
  return new Response(frames.map(f => "data: " + JSON.stringify(f) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n");
}
function batch(...tools: AuthorTool[]) {
  const calls = tools.map(({ name, ...fields }, index) => {
    const args = JSON.stringify(index % 2 ? fields : { payload: JSON.stringify(fields) });
    return { index, name, args };
  });
  return sse(
    { choices: [{ delta: { tool_calls: calls.map(({ index, name, args }) =>
      ({ index, function: { name, arguments: args.slice(0, 3) } })) } }] },
    { choices: [{ delta: { tool_calls: calls.reverse().map(({ index, args }) =>
      ({ index, function: { arguments: args.slice(3) } })) }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { total_tokens: 73 } },
  );
}
async function decode(provider: TextDeployment["provider"], response: Response) {
  const adapter = deployment(async (_, init) => {
    if (provider === "deepseek") expect(JSON.parse(String(init!.body))).toMatchObject({
      tool_choice: "required", reasoning_effort: "high", stream_options: { include_usage: true },
    });
    return response;
  }, provider);
  return adapter.text!({ ...pin, provider, model: adapter.capabilities.model,
    operationId: "op", requestDigest: "a".repeat(64), estimate: 80 }, { prompt: "Build" }, signal);
}

it.each([true, false])("retains final Gemini metering with missing parts (separate usage: %s)", async late => {
  const frame = { candidates: [{ finishReason: "MAX_TOKENS", content: { role: "model" } }] };
  const total = { usageMetadata: { totalTokenCount: 57 } };
  expect(await decode("gemini", late ? sse(frame, total) : sse({ ...frame, ...total })))
    .toEqual({ repair: "INVALID_STREAM", usage: 57 });
  await expect(decode("gemini", sse(total, frame))).rejects.toThrow("RECONCILIATION_REQUIRED");
});

it("joins four interleaved DeepSeek argument streams by index and consumes the empty usage page", async () => {
  const tools = [read, write, { name: "list_dir" }, play] satisfies AuthorTool[];
  expect(await decode("deepseek", batch(...tools))).toEqual({ tools, usage: 73 });
});

it("decodes Gemini parts within and across frames, preserving final metering", async () => {
  const part = { functionCall: { name: read.name, args: { path: read.path } } };
  expect(await decode("gemini", sse(
    { candidates: [{ content: { parts: [part, part] } }], usageMetadata: { totalTokenCount: 12 } },
    { candidates: [{ content: { parts: [{ functionCall: { name: "list_dir", args: { payload: "{}" } } }] },
      finishReason: "STOP" }], usageMetadata: { totalTokenCount: 59 } },
  ))).toEqual({ tools: [read, read, { name: "list_dir" }], usage: 59 });
  expect(await decode("gemini", sse({ candidates: [{ finishReason: "MAX_TOKENS" }],
    usageMetadata: { totalTokenCount: 9000 } }))).toEqual({ repair: "MAX_TOKENS", usage: 9000 });
});

it("parks clean EOF after interim Gemini metering instead of settling and paying for a retry", async () => {
  await expect(decode("gemini", sse({
    candidates: [{ content: { parts: [{ text: "still generating" }] } }],
    usageMetadata: { totalTokenCount: 12 },
  }))).rejects.toThrow("RECONCILIATION_REQUIRED");
});

it("requires Gemini metering at or after the final candidate", async () => {
  const interim = { candidates: [{ content: { parts: [{ text: "working" }] } }], usageMetadata: { totalTokenCount: 12 } };
  const last = { candidates: [{ finishReason: "MAX_TOKENS" }] };
  await expect(decode("gemini", sse(interim, last))).rejects.toThrow("RECONCILIATION_REQUIRED");
  expect(await decode("gemini", sse(interim, last, { usageMetadata: { totalTokenCount: 101 } })))
    .toEqual({ repair: "MAX_TOKENS", usage: 101 });
});

it("fits a multi-file observation burst without dropping the brief or replaying the reads", async () => {
  const h = harness();
  const brief = "Build a garden. " + "a".repeat(70_000) + " Keep all 37 lanterns.";
  h.lease.start.prompt = brief;
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 512_000;
  const large = { ...write, content: "export const value = '" + "风".repeat(70_000) + "';" };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(large))
    .mockResolvedValueOnce(batch(read, { ...read, offset: 32768 }, { ...read, offset: 65536 }))
    .mockResolvedValueOnce(batch(play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  expect(send).toHaveBeenCalledTimes(3);
  const prompt = JSON.parse(JSON.parse(String(send.mock.calls[2]![1]!.body)).messages[1].content);
  expect(prompt.context.includes(brief)).toBe(true);
  expect(prompt.recent.at(-1).offset).toBe(65536);
  expect(prompt.recent.at(-1).result.content).toContain("风");
  const last = h.commits.filter(c => c.reserve).at(-1)!;
  expect(last.checkpoint.history.filter(e => e.tool === "read_file")).toHaveLength(3);
  expect(last.reserve!.request.contextTokens).toBeLessThanOrEqual(200_000 - 16_384);
});

it("reads all Responses API calls once and bills incomplete outputs", async () => {
  const usage = { total_tokens: 71 };
  const output = [{ type: "reasoning" }, { type: "function_call", name: read.name,
    arguments: JSON.stringify({ path: read.path }) }, { type: "function_call", name: "list_dir", arguments: "{}" }];
  expect(await decode("codex", sse({ type: "response.completed", response: { status: "completed", output, usage } })))
    .toEqual({ tools: [read, { name: "list_dir" }], usage: 71 });
  expect(await decode("codex", sse({ type: "response.incomplete", response: { status: "incomplete", output, usage } })))
    .toEqual({ repair: "MAX_TOKENS", usage: 71 });
});

it("isolates Claude tool blocks by index and counts cached input exactly once", async () => {
  expect(await decode("claude", sse(
    { type: "message_start", message: { usage: { input_tokens: 11, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text" } },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: read.name, input: {} } },
    { type: "content_block_delta", index: 1, delta: { partial_json: '{"path":' } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "list_dir" } },
    { type: "content_block_delta", index: 2, delta: { partial_json: "{}" } },
    { type: "content_block_delta", index: 1, delta: { partial_json: '"src/main.ts"}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ))).toEqual({ tools: [read, { name: "list_dir" }], usage: 21 });
});

function providerBatch(provider: TextDeployment["provider"], tools: AuthorTool[]) {
  const calls = tools.map(({ name, ...args }) => ({ name, args: { payload: JSON.stringify(args) } }));
  switch (provider) {
    case "deepseek": return batch(...tools);
    case "gemini": return sse({ candidates: [{ content: { parts: calls.map(functionCall => ({ functionCall })) },
      finishReason: "STOP" }], usageMetadata: { totalTokenCount: 73 } });
    case "codex": return sse({ type: "response.completed", response: { status: "completed", usage: { total_tokens: 73 },
      output: calls.map(({ name, args }) => ({ type: "function_call", name, arguments: JSON.stringify(args) })) } });
    case "claude": return sse({ type: "message_start", message: { usage: { input_tokens: 70 } } },
      ...calls.flatMap(({ name, args }, index) => [
        { type: "content_block_start", index, content_block: { type: "tool_use", name } },
        { type: "content_block_delta", index, delta: { partial_json: JSON.stringify(args) } },
      ]),
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      { type: "message_stop" });
  }
}

const readBatches = (["deepseek", "gemini", "codex", "claude"] as const)
  .flatMap(provider => [3, 6, 10].map(count => ({ provider, count })));
it.each(readBatches)("persists $count $provider reads with one heartbeat and one conditional commit", async ({ provider, count }) => {
  const h = harness();
  const reads: AuthorTool[] = [read, { name: "list_dir" }, { name: "search_files", query: "jump" }, { name: "read_scene_context" }];
  const calls = Array.from({ length: count }, (_, i) => reads[i % reads.length]!);
  const decision = { name: "request_decision", question: "Which speed?" } as const;
  const current = vi.spyOn(h.control, "current");
  const commit = vi.spyOn(h.control, "commit");
  const send = vi.fn(async () => providerBatch(provider, [...calls, decision]));
  const adapter = deployment(send, provider);
  h.lease.policy.text.choice = { ...pin, provider, model: adapter.capabilities.model };
  h.lease.policy.permittedProviders = [provider];
  const runtime = { ...h.runtime(), router: new CloudRouter([adapter]) };
  expect((await runAuthorLease(h.launcher, runtime, h.snapshot())).stage).toBe("waiting_decision");
  expect(send).toHaveBeenCalledOnce();
  const from = commit.mock.invocationCallOrder[h.commits.findIndex(c => c.settle)]!;
  const to = commit.mock.invocationCallOrder.at(-2)!;
  const rpc = [...current.mock.invocationCallOrder, ...commit.mock.invocationCallOrder].filter(n => n > from && n <= to);
  expect(rpc).toHaveLength(2);
  expect(h.commits.at(-2)!.checkpoint.phase).toMatchObject({ stage: "reply", reply: { tools: [decision] } });
  expect(h.commits.at(-2)!.checkpoint.history.map(item => item.tool)).toEqual(calls.map(call => call.name));
});

it("resumes the paid suffix on the live manifest with the same parent revision", async () => {
  const h = harness();
  const send = vi.fn(async () => batch(write, { name: "edit_file", path: write.path,
    parentRevision: 1, find: "12", replace: "18" }, read, play, write));
  const commit = h.control.commit;
  h.control.commit = async (fence, update, signal) => {
    const saved = await commit(fence, update, signal);
    if (update.change) throw Error("SIMULATED_CRASH");
    return saved;
  };
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
  h.control.commit = commit;
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.reclaim())).stage).toBe("waiting_playtest");
  expect(send).toHaveBeenCalledTimes(1);
  expect(h.commits.filter(c => c.settle)).toHaveLength(1);
  expect(h.commits.filter(c => c.change)).toHaveLength(2);
  expect(h.lease.checkpoint!.history).toMatchObject([
    { tool: "write_file" }, { tool: "edit_file" }, { tool: "read_file", result: { content: "export const jump = 18;" } },
    { tool: "request_playtest" }, { tool: "write_file", result: { skipped: true } },
  ]);
});

it("reports a missing optional file alongside successful parallel reads without hiding CAS failures", async () => {
  const h = harness();
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(batch({ ...read, path: "src/voxa-play.json" }, read))
    .mockResolvedValueOnce(batch(write, play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  const next = String(send.mock.calls[1]![1]!.body);
  expect(next).toContain("FILE_NOT_FOUND");
  expect(next).toContain("export const jump = 1;");
  const bad = harness();
  bad.blobs.clear();
  await expect(runAuthorLease(bad.launcher, bad.runtime(async () => batch(read, write)), bad.snapshot()))
    .rejects.toThrow("INVALID_SOURCE");
  expect(bad.commits.some(c => c.change)).toBe(false);
});

it("keeps the original brief ahead of results and bounds paid loops of unchanged reads", async () => {
  const h = harness();
  const send = vi.fn<typeof fetch>(async () => batch(read, { name: "list_dir" }));
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("MODEL_NO_PROGRESS");
  expect(send).toHaveBeenCalledTimes(4);
  expect(h.commits.filter(c => c.settle)).toHaveLength(4);
  const body = String(send.mock.calls.at(-1)![1]!.body);
  expect(body.indexOf("brief")).toBeLessThan(body.indexOf("export const jump"));
  expect(body).toContain("Those reads repeated completed work");
});

it("stops on rejected edits and decisions, telling the next turn what was skipped", async () => {
  const h = harness();
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(batch({ name: "edit_file", path: read.path, parentRevision: 1, find: "gone", replace: "" }, write))
    .mockResolvedValueOnce(batch({ name: "request_decision", question: "Color?" }, play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_decision");
  expect(h.commits.some(c => c.change)).toBe(false);
  expect(h.lease.checkpoint!.history).toMatchObject([
    { result: { error: "EDIT_CONFLICT" } }, { result: { skipped: true } },
    { tool: "request_decision" }, { result: { skipped: true } },
  ]);
  expect(String(send.mock.calls[1]![1]!.body)).toContain("skipped");
});

it("hands off media exactly once and records the discarded suffix before parking", async () => {
  const h = harness();
  const enqueue = vi.fn(async () => ({ externalJobId: "image1" }));
  h.adapters.push(mediaAdapter({ provider: "gemini", model: "image-1", kinds: ["image"],
    contextTokens: 8192, estimate: () => 1, billingUnit: "images" }, { enqueue }));
  const send = vi.fn(async () => batch(read, { name: "request_media", parentRevision: 1, path: "art.png",
    media: { kind: "image", prompt: "An owl" } }, write));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_media");
  expect(h.lease.checkpoint!.history).toMatchObject([
    { tool: "read_file" }, { tool: "request_media", result: { requested: true } },
    { tool: "write_file", result: { skipped: true, after: "request_media" } },
  ]);
  expect(h.commits.some(c => c.change)).toBe(false);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it("distinguishes a mid-stream disconnect from a complete usage frame with a missing delimiter", async () => {
  const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{}}]}\n\n');
  let sent = false;
  const interrupted = new Response(new ReadableStream({
    pull(controller) {
      if (sent) controller.error(Error(secret));
      else controller.enqueue(bytes);
      sent = true;
    },
  }));
  const h = harness();
  const state = await runAuthorLease(h.launcher, h.runtime(async () => interrupted), h.snapshot());
  expect(state.stage).toBe("pending_reconciliation");
  expect(h.commits.some(c => c.settle)).toBe(false);
  expect(JSON.stringify(h.commits)).not.toContain(secret);
  const response = new Response('data: {"choices":[],"usage":{"total_tokens":41}}');
  expect(await decode("deepseek", response)).toEqual({ repair: "INVALID_STREAM", usage: 41 });
});

it.each([400, 401, 403, 404, 422])("releases a definite HTTP %i refusal without trusting the body", async status => {
  const h = harness();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const runtime = h.runtime(async () => new Response(secret, { status }));
    await expect(runAuthorLease(h.launcher, runtime, h.snapshot())).rejects.toThrow("PROVIDER_REQUEST_REJECTED");
    expect(h.commits.map(c => c.settle?.usage)).toEqual([undefined, 0]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([h.commits, log.mock.calls])).not.toContain(secret);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ status, provider: pin.provider, model: pin.model, jobId: "job1" });
  } finally {
    log.mockRestore();
  }
});

it("does not send a blocked request or trust fabricated arguments", async () => {
  const send = vi.fn<typeof fetch>();
  const adapter = deployment(send);
  expect(await adapter.text!({ ...pin, operationId: "op", requestDigest: "a".repeat(64), estimate: 80 },
    { prompt: secret }, signal)).toEqual({ rejected: "PROVIDER_REQUEST_BLOCKED", usage: 0 });
  expect(send).not.toHaveBeenCalled();
  for (const args of ["{", '{"name":"list_dir"}', '{"payload":"{}","extra":1}', '{"path":"../bad"}']) {
    const malformed = sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: read.name, arguments: args } }] },
      finish_reason: "tool_calls" }] }, { choices: [], usage: { total_tokens: 34 } });
    expect(await decode("deepseek", malformed)).toEqual({ repair: expect.stringMatching(/^INVALID_/), usage: 34 });
  }
});

it("settles a malformed turn, feeds back the correction and resets the limit on valid output", async () => {
  const h = harness();
  const invalid = () => sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: read.name, arguments: "{}" } }] },
    finish_reason: "tool_calls" }] }, { choices: [], usage: { total_tokens: 45 } });
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(invalid()).mockResolvedValueOnce(invalid())
    .mockResolvedValueOnce(stream("deepseek", write)).mockResolvedValueOnce(invalid()).mockResolvedValueOnce(batch(play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  expect(String(send.mock.calls[1]![1]!.body)).toContain("Tool call rejected (INVALID_TOOL)");
  expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([45, 45, 57, 45, 73]);
});

it("settles all three malformed turns before stopping, including a broken frame before a usage-only chunk", async () => {
  const h = harness();
  const send = vi.fn(async () => sse({ choices: "broken" }, { choices: [], usage: { total_tokens: 51 } }));
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("MODEL_TOOL_PROTOCOL_ERROR");
  expect(send).toHaveBeenCalledTimes(3);
  expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([51, 51, 51]);
  expect(h.commits.some(c => c.status === "waiting")).toBe(false);
});

it("parks 5xx and missing usage rather than retrying or fabricating a settlement", async () => {
  for (const response of [new Response(null, { status: 503 }), stream("deepseek", write, true)]) {
    const h = harness();
    expect((await runAuthorLease(h.launcher, h.runtime(async () => response), h.snapshot())).stage)
      .toBe("pending_reconciliation");
    expect(h.commits.some(c => c.settle)).toBe(false);
  }
});

it("bills a truncated response and explicitly repairs with modular or incremental edits", async () => {
  const h = harness();
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(sse({ choices: [{ finish_reason: "length", delta: {} }] },
      { choices: [], usage: { total_tokens: 570 } }))
    .mockResolvedValueOnce(batch(write, play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  const next = String(send.mock.calls[1]![1]!.body);
  for (const text of ["MAX_TOKENS", "oversized write_file", "src/track.ts", "src/kart.ts", "src/main.ts", "edit_file"]) {
    expect(next).toContain(text);
  }
  expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([570, 73]);
});

it("allows large SSE envelope overhead but bounds retained arguments and preserves final usage", async () => {
  const empty = { choices: [{ delta: { reasoning_content: "a" }, index: 0, finish_reason: null }],
    id: "a".repeat(36), model: "deepseek-flash", object: "chat.completion.chunk", created: 1785412345 };
  const line = "data: " + JSON.stringify(empty) + "\n\n";
  const valid = { choices: [{ finish_reason: "tool_calls", delta: {
    tool_calls: [{ index: 0, function: { name: "list_dir", arguments: "{}" } }],
  } }] };
  const usage = { choices: [], usage: { total_tokens: 44_000 } };
  const chunk = new TextEncoder().encode(line.repeat(100));
  const response = new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 430; i++) controller.enqueue(chunk);
      controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(valid) + "\n\ndata: " + JSON.stringify(usage) + "\n\n"));
      controller.close();
    },
  }));
  expect(chunk.length * 430).toBeGreaterThan(8 * 1024 * 1024);
  expect(await decode("deepseek", response)).toEqual({ tool: { name: "list_dir" }, usage: 44_000 });
  const oversized = { choices: [{ delta: {
    tool_calls: [{ index: 0, function: { name: "write_file", arguments: "x".repeat(1024 * 1024) } }],
  } }] };
  expect(await decode("deepseek", sse(...Array(9).fill(oversized), valid, usage)))
    .toEqual({ repair: "INVALID_STREAM", usage: 44_000 });
}, 15_000);

it("canonicalizes listing the project root alongside other calls without normalizing file paths", async () => {
  expect(await decode("deepseek", batch({ name: "list_dir", path: "." }, read,
    { name: "list_dir", path: "src/" }, { name: "list_dir", path: "./" }))).toEqual({
    tools: [{ name: "list_dir" }, read, { name: "list_dir", path: "src" }, { name: "list_dir" }], usage: 73,
  });
  for (const path of ["..", "../", "src/../", "src//", "src/./", "/", "/tmp/", "node_modules/"]) {
    expect(await decode("deepseek", batch(read, { name: "list_dir", path })))
      .toEqual({ repair: "INVALID_TOOL", usage: 73 });
  }
  for (const path of [".", "./", "src/main.ts/"]) {
    expect(await decode("deepseek", batch({ ...read, path }))).toEqual({ repair: "INVALID_TOOL", usage: 73 });
  }
  const invalid = { name: "list_dir", path: ".", extra: true } as const;
  expect(await decode("deepseek", batch(invalid))).toEqual({ repair: "INVALID_TOOL", usage: 73 });
});

it("declines reading a listed lock without accessing its bytes or losing the rest of the batch", async () => {
  const h = harness();
  const lock = h.lease.source.files.find(f => f.usage === "lock")!;
  const access = h.control.access;
  const reads: string[] = [];
  h.control.access = fence => ({ read(hash, signal) {
    reads.push(hash);
    return access(fence).read(hash, signal);
  } });
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(batch({ name: "search_files", query: "jump" }, { ...read, path: lock.path }, read))
    .mockResolvedValueOnce(batch(write, play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  expect(reads).not.toContain(lock.digest);
  const next = String(send.mock.calls[1]![1]!.body);
  expect(next).toContain("FILE_NOT_READABLE");
  expect(next).toContain("export const jump = 1;");
  expect(h.commits.filter(c => c.settle)).toHaveLength(2);
});

it("distinguishes the Three scene controls from the VoxaPlay audio manager in 3D jobs only", async () => {
  for (const engine of ["three-3d", "phaser-2d"] as const) {
    const h = harness();
    const { lease } = h;
    lease.source.engine = lease.project.engine = lease.policy.source.locks[0]!.engine = engine;
    if (lease.start.kind === "blank") lease.start.engine = engine;
    lease.sourceManifestDigest = digest(lease.source);
    h.commands.push({ name: "request_decision", question: "Which difficulty?" });
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_decision");
    for (const hint of ["ctx.isMuted()", "play.audio.muted", "mountOriginalThreeGame", "notifyGameOver(roundId?: string)"]) {
      expect(h.requests[0]!.body.includes(hint)).toBe(engine === "three-3d");
    }
  }
});

it("keeps observations across a project scan longer than sixteen calls and stops a paid scan loop", async () => {
  const h = harness();
  const scan = Array.from({ length: 18 }, (_, i) => ({ name: "search_files" as const, query: "needle" + i }));
  h.commands.push(write, ...scan, ...scan);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("MODEL_NO_PROGRESS");
  expect(h.requests).toHaveLength(1 + scan.length + 3);
  const afterScan = h.requests[1 + scan.length]!.body;
  for (const hint of ["changedFiles", "src/main.ts", "needle0", "needle17", "Connect completed modules"]) {
    expect(afterScan).toContain(hint);
  }
});

it("drops older observations by bytes while preserving an entire large current batch", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 100_000;
  const large = { ...write, content: "export const value = '" + "x".repeat(32_000) + "';" };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(large))
    .mockResolvedValueOnce(batch(read, read, read, read)).mockResolvedValueOnce(batch(play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  const beforePlay = h.commits.filter(c => c.reserve).at(-1)!.checkpoint.history;
  expect(beforePlay.map(item => item.tool)).toEqual(Array(4).fill("read_file"));
  expect(h.commits.at(-1)!.checkpoint.history.map(item => item.tool)).toEqual([
    "read_file", "read_file", "read_file", "request_playtest",
  ]);
});

it("commits a valid prefix, rejects a malformed config patch and skips the rest of the batch", async () => {
  const h = harness();
  const path = "src/config.json";
  const before = h.lease.source.files.find(f => f.path === path)!;
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(batch(write, { name: "patch_file", path, parentRevision: 1,
      find: '"schemaVersion":1', replace: '"schemaVersion":"/private/hiddenValue"' }, play))
    .mockResolvedValueOnce(batch({ name: "read_file", path }, play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  expect(h.commits.filter(c => c.change).map(c => c.change!.path)).toEqual([write.path]);
  expect(h.lease.checkpoint!.manifest.files.find(f => f.path === path)).toEqual(before);
  const next = JSON.parse(String(send.mock.calls[1]![1]!.body)).messages[1].content;
  expect(next).not.toContain("hiddenValue");
  expect(JSON.parse(next).recent).toMatchObject([
    { tool: "write_file" },
    { tool: "patch_file", result: { error: "SCHEMA_INVALID", path, hint: expect.stringContaining("read_file"),
      issues: [{ path: "schemaVersion", code: "invalid_literal", message: "Expected 1" }] } },
    { tool: "request_playtest", result: { skipped: true } },
  ]);
});

it.each(["before write", "after write"])("resumes only the saved suffix %s across read, write and read", async crash => {
  const h = harness();
  const send = vi.fn(async () => batch(read, read, write, read, read, play));
  const prior = h.lease.source.files.find(f => f.path === write.path)!.digest;
  const access = h.control.access;
  const reads: string[] = [];
  h.control.access = fence => ({ read: (hash, signal) => {
    reads.push(hash);
    return access(fence).read(hash, signal);
  } });
  const commit = h.control.commit;
  h.control.commit = async (fence, update, signal) => {
    const saved = await commit(fence, update, signal);
    if (update.checkpoint.phase.stage === "reply" && !update.settle &&
        (crash === "after write") === !!update.change) throw Error("SIMULATED_CRASH");
    return saved;
  };
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
  const suffix = crash === "after write" ? [read, read, play] : [write, read, read, play];
  expect(h.lease.checkpoint!.phase).toMatchObject({ stage: "reply", reply: { tools: suffix } });
  expect(reads).toEqual([prior, prior]);
  h.control.commit = commit;
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.reclaim())).stage).toBe("waiting_playtest");
  const changes = h.commits.filter(c => c.change);
  expect(changes).toHaveLength(1);
  const next = changes[0]!.change!.file!.digest;
  expect(reads).toEqual([prior, prior, next, next]);
  expect(h.commits.filter(c => c.reserve)).toHaveLength(1);
  expect(h.commits.filter(c => c.settle)).toHaveLength(1);
  expect(send).toHaveBeenCalledOnce();
  const histories = h.commits.filter(c => c.checkpoint.phase.stage === "reply" && !c.settle)
    .map(c => c.checkpoint.history);
  expect(histories).toHaveLength(3);
  expect(histories[0]!.map(e => e.range?.digest)).toEqual([prior, prior]);
  expect(histories[1]).toMatchObject([{ tool: "write_file", current: { digest: next } }]);
  expect(histories[2]!.slice(-2).map(e => e.range?.digest)).toEqual([next, next]);
  expect(JSON.stringify(histories.slice(1))).not.toContain("export const jump = 1;");
});

it.each(["expired", "conflict", "conditional failure", "read failure"])(
  "fences a paid batch on %s and resumes it without another submission", async reason => {
    const h = harness();
    const send = vi.fn(async () => batch(read, read, write, play));
    const { access, commit } = h.control;
    const job = h.lease.job;
    const expiry = job.leaseExpiresAt;
    let count = 0;
    h.control.access = fence => ({ read: async (hash, signal) => {
      if (++count === 2) {
        if (reason === "expired") job.leaseExpiresAt = job.claimableAt;
        if (reason === "conflict") job.checkpointDigest = digest("outside");
        if (reason === "read failure") throw Error("READ_FAILED");
      }
      return access(fence).read(hash, signal);
    } });
    h.control.commit = (fence, update, signal) =>
      reason === "conditional failure" && count === 2 ? Promise.resolve(false) : commit(fence, update, signal);
    await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot()))
      .rejects.toThrow(reason === "read failure" ? "READ_FAILED" : "STALE_LEASE");
    expect(h.commits).toHaveLength(2);
    expect(h.lease.checkpoint!.phase).toMatchObject({ stage: "reply", reply: { tools: [read, read, write, play] } });
    expect(h.lease.checkpoint!.history).toEqual([]);
    h.control.commit = commit;
    job.leaseExpiresAt = expiry;
    job.checkpointDigest = h.commits.at(-1)!.checkpointDigest;
    expect((await runAuthorLease(h.launcher, h.runtime(send), h.reclaim())).stage).toBe("waiting_playtest");
    expect(count).toBe(4);
    expect(send).toHaveBeenCalledOnce();
    expect(h.commits.filter(c => c.change)).toHaveLength(1);
    expect(h.commits.filter(c => c.settle)).toHaveLength(1);
  });

it("renews a slow batch before the next read and checks the same fence again at commit", async () => {
  const h = harness();
  const { access, current } = h.control;
  const job = h.lease.job;
  let clock = Date.parse(job.claimableAt);
  const renew = () => { job.leaseExpiresAt = new Date(clock + 60_000).toISOString(); };
  renew();
  const events: string[] = [];
  h.control.current = (fence, signal) => {
    if (h.commits.length === 2) {
      expect(fence.expectedCheckpoint).toBe(h.commits[1]!.checkpointDigest);
      events.push("heartbeat");
    }
    renew();
    return current(fence, signal);
  };
  h.control.access = fence => ({ read: (hash, signal) => {
    events.push("read");
    clock += 35_000;
    return access(fence).read(hash, signal);
  } });
  const runtime = { ...h.runtime(async () => batch(read, read, { name: "request_decision", question: "Color?" })),
    now: () => new Date(clock) };
  expect((await runAuthorLease(h.launcher, runtime, h.snapshot())).stage).toBe("waiting_decision");
  expect(events).toEqual(["read", "heartbeat", "read", "heartbeat"]);
});

it("bounds a repeated paid scan even when a complete batch evicts the preceding read bodies", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 100_000;
  const large = { ...write, content: "// " + "x".repeat(32_000) };
  const send = vi.fn<typeof fetch>(async () => batch(read, read, read, read)).mockResolvedValueOnce(batch(large));
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("MODEL_NO_PROGRESS");
  expect(send).toHaveBeenCalledTimes(5);
  expect(h.lease.checkpoint?.repeatedReads).toBe(3);
  expect(h.commits.filter(c => c.settle)).toHaveLength(5);
});
