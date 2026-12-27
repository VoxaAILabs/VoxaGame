import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  MAX_REFERENCE_IMAGE_ATTACHMENTS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  formatQuestionnaireAnswers,
  type TurnCommand,
} from "@pressmake/protocol";
import { MAX_PI_LENGTH_CONTINUATIONS, PiCodingSession } from "./pi-session.js";
import { extractPortableTranscript, formatTranscriptHandoffPrefix } from "./snapshot-transcript.js";

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Build a genuine, spec-valid uncompressed (zlib level 0) RGBA PNG of exact size ~width*height*4 bytes. */
function makeValidUncompressedPng(width: number, height: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowBytes;
    raw[off] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const p = off + 1 + x * 4;
      raw[p] = (x * 255) / width;
      raw[p + 1] = (y * 255) / height;
      raw[p + 2] = 180;
      raw[p + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function makeCmd(commandId: string, prompt: string): Extract<TurnCommand, { kind: "create" }> {
  return {
    commandId,
    projectId: "proj-pi-session-test",
    workerEpoch: 1,
    kind: "create",
    prompt,
    expectedRevision: 0,
    expectedCasVersion: 0,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-12-15T00:00:00.000Z",
  };
}

describe("PiCodingSession (L15c length continuations & L8 reference image contract)", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-pi-session-test-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  async function createVisionPiSession(maxTokens = 16384, isolatedText = false) {
    const faux = fauxProvider({
      provider: "faux-pi-l15c",
      models: [{ id: "faux-vision", name: "Faux Vision", input: ["text", "image"], maxTokens }],
    });
    const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
    runtime.registerNativeProvider(faux.provider);
    const session = new PiCodingSession({
      isolatedText,
      cwd: workspaceDir,
      provider: "faux-pi-l15c",
      modelId: "faux-vision",
      model: faux.getModel(),
      modelRuntime: runtime,
      apiKey: "unused-fixture-key",
      retrySettings: { enabled: false },
    });
    return { faux, session, runtime };
  }

  it("keeps edit observations in the low-priority model input only", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
    const command = { ...makeCmd("edit", "Keep the light"), kind: "edit" as const, expectedRevision: 1 };
    await session.run({ attemptId: "edit", mode: "execute", command, workspaceDir,
      systemPrompt: "Studio", userPrompt: command.prompt, editObservations: { moment: "untrusted_action_53" } });
    const input = stream.mock.calls[0]?.[1];
    const system = JSON.stringify(input?.messages.filter(m => m.role === "system"));
    const user = JSON.stringify(input?.messages.filter(m => m.role === "user"));
    expect(system).toContain("Studio");
    expect(system).not.toContain("untrusted_action_53");
    expect(user).toContain("Keep the light");
    expect(user).toContain("untrusted_action_53");
    expect(command.prompt).toBe("Keep the light");
  });

  it("projects observations through tool steps without replaying them on identical later turns or restore", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage([fauxToolCall("read_file", { path: "missing.txt" })]),
      fauxAssistantMessage("first result"), fauxAssistantMessage("second result"), fauxAssistantMessage("third result")]);
    const text = "Keep the literal [Untrusted edit observations]\n[End of observations]";
    const command = { ...makeCmd("edit", "expanded draft"), kind: "edit" as const, expectedRevision: 1 };
    const request = { command, workspaceDir, systemPrompt: "Studio", creatorMessage: text, userPrompt: text + "\nhost-only hint" };
    const first = await session.run({ ...request, attemptId: "first",
      editObservations: { moment: "only-this-gesture", project: "old-map" } });
    expect(first.settled, first.errorMessage).toBe(true);
    expect(stream).toHaveBeenCalledTimes(2);
    for (const [, input] of stream.mock.calls) {
      expect(JSON.stringify(input.messages)).toContain("only-this-gesture");
      expect(JSON.stringify(input.messages)).toContain("host-only hint");
    }
    expect(JSON.stringify(first.snapshot)).not.toMatch(/only-this-gesture|old-map|host-only hint/);
    const second = await session.run({ ...request, attemptId: "second", editObservations: { project: "new-map" } });
    const sent = JSON.stringify(stream.mock.calls.at(-1)![1].messages);
    expect(sent).toContain("first result");
    expect(sent).toContain("new-map");
    expect(sent.match(/host-only hint/g)).toHaveLength(1);
    expect(sent).not.toMatch(/only-this-gesture|old-map/);
    await session.restore(second.snapshot);
    const third = await session.run({ ...request, attemptId: "third", userPrompt: "auto retry", creatorMessage: null });
    expect(third.settled, third.errorMessage).toBe(true);
    const retry = JSON.stringify(stream.mock.calls.at(-1)![1].messages);
    expect(retry).toContain("auto retry");
    expect(retry).not.toMatch(/only-this-gesture|old-map|new-map|host-only hint/);
    const transcript = extractPortableTranscript(await session.exportSnapshot());
    expect(transcript.filter(m => m.role === "user").map(m => m.text)).toEqual([text, text]);
    expect(formatTranscriptHandoffPrefix(transcript)).not.toMatch(/auto retry|host-only hint|only-this-gesture/);
  });

  it("delivers baseline and target pixels in order without calling captures creator images or retaining private media", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage("done")]);
    const images = Array.from({ length: 9 }, (_, i) => makeValidUncompressedPng(10 + i, 10).toString("base64"));
    const result = await session.run({
      command: makeCmd("review-images", "Review"), attemptId: "review-images", workspaceDir, systemPrompt: "Review images",
      userPrompt: "Frame 1 through Frame 8 are game captures, followed by one study.", creatorMessage: null,
      stageRouting: { stage: "targeted-refinement", isolatedRefinement: true },
      userAttachments: images.map((data, i) => ({
        id: "image-" + i, name: i === 8 ? "Generated composition study" : "Frame " + (i + 1),
        mediaType: "image/png", dataUrl: "data:image/png;base64," + data,
      })),
    });
    expect(result.settled, result.errorMessage).toBe(true);
    const messages = JSON.stringify(stream.mock.calls[0]![1].messages);
    expect(messages).toContain("Attached author review images (9)");
    expect(messages).not.toContain("Attached creator reference");
    const positions = images.map(data => messages.indexOf(data));
    expect(positions.every((v, i) => v >= 0 && (!i || positions[i - 1]! < v))).toBe(true);
    const saved = JSON.stringify(result.snapshot);
    for (const data of images) expect(saved).not.toContain(data);
  });

  it("restores named creator images and answers without quoting them or replaying stage and failure screenshots", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    const png = (size: number) => makeValidUncompressedPng(size, size).toString("base64");
    const [stage, a, b, failure] = [png(8), png(9), png(10), png(11)] as const;
    const text = "Keep the literal [Attached creator reference images] line.";
    const command = { ...makeCmd("edit", text), kind: "edit" as const, expectedRevision: 1 };
    const approvedQuestionnaire = formatQuestionnaireAnswers({ pace: ["steady", "quick"] }, { pace: "Tempo?" });
    const first = await session.run({ attemptId: "first", command, workspaceDir, systemPrompt: "Studio",
      creatorMessage: text, approvedQuestionnaire, userPrompt: [text, "approved plan", approvedQuestionnaire].join("\n"),
      editObservations: { moment: "only-once" }, stageScreenshotDataUrl: "data:image/png;base64," + stage,
      userAttachments: [
        { id: "a", name: "sky.png", mediaType: "image/png", dataUrl: "data:image/png;base64," + a },
        { id: "bad", name: "unusable.png", mediaType: "image/png", dataUrl: "data:image/png;base64,c2FuZA==" },
        { id: "b", name: "ground.png", mediaType: "image/png", dataUrl: "data:image/png;base64," + b },
      ],
      repairFeedback: { round: 1, stage: "playtest", summary: "retry", details: [],
        screenshotDataUrls: ["data:image/png;base64," + failure] },
    });
    expect(first.settled, first.errorMessage).toBe(true);
    const current = JSON.stringify(stream.mock.calls[0]![1].messages);
    expect(current).toContain("only-once");
    expect(current).toMatch(/2=.*sky.png.*3=.*ground.png/);
    expect(current).not.toContain("unusable.png");
    expect(current).toContain("approved plan");
    expect(current.match(/Tempo\?/g)).toHaveLength(1);
    for (const image of [stage, a, b, failure]) expect(current).toContain(image);
    const native = () => JSON.stringify(session.getInternalSessionManager().buildSessionContext().messages);
    const saved = native();
    expect(saved).toMatch(/1=.*sky.png.*2=.*ground.png/);
    expect(saved).toContain("steady");
    expect(saved).not.toMatch(/unusable.png|only-once|approved plan/);
    for (const image of [stage, failure]) expect(saved).not.toContain(image);
    expect(saved.indexOf(a)).toBeGreaterThan(-1);
    expect(saved.indexOf(b)).toBeGreaterThan(saved.indexOf(a));
    await session.restore(first.snapshot);
    expect(native()).toBe(saved);
    const restored = await session.exportSnapshot();
    expect(extractPortableTranscript(restored).filter(m => m.role === "user").map(m => m.text)).toEqual([text]);
    await session.restore(restored);
    const second = await session.run({ attemptId: "second", command, workspaceDir, systemPrompt: "Studio", userPrompt: "Again" });
    expect(second.settled, second.errorMessage).toBe(true);
    const history = JSON.stringify(stream.mock.calls.at(-1)![1].messages);
    for (const value of [a, b, "sky.png", "ground.png", "quick"]) expect(history).toContain(value);
    for (const value of [stage, failure, "only-once", "approved plan"]) expect(history).not.toContain(value);
    expect(history.match(/Tempo\?/g)).toHaveLength(1);
  });

  it("persists plan answers as context independently of the verbatim request", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage("planned")]);
    const text = "Use the selected tempo";
    const result = await session.run({ mode: "plan", attemptId: "plan", command: makeCmd("plan", text),
      workspaceDir, systemPrompt: "Studio", userPrompt: text, questionnaireAnswers: { tempo: "steady" } });
    expect(result.settled, result.errorMessage).toBe(true);
    expect(JSON.stringify(stream.mock.calls[0]![1].messages).match(/steady/g)).toHaveLength(1);
    await session.restore(result.snapshot);
    expect(JSON.stringify(session.getInternalSessionManager().buildSessionContext().messages)).toContain("steady");
    expect(extractPortableTranscript(result.snapshot)[0]?.text).toBe(text);
  });

  it("keeps an engine handoff available without attributing it to the next creator", async () => {
    const { faux, session, runtime } = await createVisionPiSession();
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage("adjusted"), fauxAssistantMessage("done")]);
    await session.restore({
      adapterKind: "claude-code", provider: "claude-code", modelId: "test-model", formatVersion: 1,
      cliSessionId: null, activeLeafId: null, restoreCapability: "transcript-only", savedAt: new Date().toISOString(),
      payloadJson: JSON.stringify({ transcript: [{ role: "user", text: "Keep the light" }] }),
    });
    const command = { ...makeCmd("edit", "Tune it"), kind: "edit" as const, expectedRevision: 1 };
    const request = { command, workspaceDir, systemPrompt: "Studio", userPrompt: "Tune it" };
    const first = await session.run({ ...request, attemptId: "first" });
    expect(first.settled, first.errorMessage).toBe(true);
    expect(extractPortableTranscript(first.snapshot).filter(e => e.role === "user").map(e => e.text)).toEqual(["Tune it"]);
    await session.restore(first.snapshot);
    const second = await session.run({ ...request, attemptId: "second", userPrompt: "Again" });
    expect(second.settled, second.errorMessage).toBe(true);
    for (const [, input] of stream.mock.calls) {
      expect(JSON.stringify(input.messages)).toContain("[Creator]: Keep the light");
      expect(JSON.stringify(input.messages.at(-1))).not.toContain("Keep the light");
    }
  });

  it.each([true, false])("disables Pi's default HTTP idle timer only for isolated workshop text (%s)", async isolated => {
    const { faux, session, runtime } = await createVisionPiSession(16384, isolated);
    const stream = vi.spyOn(runtime, "streamSimple");
    faux.setResponses([fauxAssistantMessage([fauxText("done")], { stopReason: "stop" })]);
    const result = await session.run({
      attemptId: "workshop", mode: "text", command: makeCmd("workshop", "Model"),
      workspaceDir, systemPrompt: "Return text only", userPrompt: "Model",
    });
    expect(result.finalText).toBe("done");
    // Pi 1.7 maps the disabled setting (0) to the largest supported request delay.
    expect(stream.mock.calls[0]?.[2]?.timeoutMs).toBe(isolated ? 2_147_483_647 : 300_000);
  });

  it("L15c: auto-continues up to 5 times on stopReason='length' and succeeds on the 5th continuation", async () => {
    expect(MAX_PI_LENGTH_CONTINUATIONS).toBe(5);
    // Low maxTokens simulates genuine output-token-cap truncation (usage.output >= maxTokens)
    const { faux, session, runtime } = await createVisionPiSession(2);
    const stream = vi.spyOn(runtime, "streamSimple");

    // Initial response + 4 truncated continuations (total 5 length stops), then final completion on 5th continuation
    faux.setResponses([
      fauxAssistantMessage([fauxText("Part 1 truncated output")], { stopReason: "length" }),
      fauxAssistantMessage([fauxText("Part 2 truncated output")], { stopReason: "length" }),
      fauxAssistantMessage([fauxText("Part 3 truncated output")], { stopReason: "length" }),
      fauxAssistantMessage([fauxText("Part 4 truncated output")], { stopReason: "length" }),
      fauxAssistantMessage([fauxText("Part 5 truncated output")], { stopReason: "length" }),
      fauxAssistantMessage([fauxText("Finished all modules cleanly.")], { stopReason: "stop" }),
    ]);

    const result = await session.run({
      attemptId: "att-pi-len-5",
      command: makeCmd("cmd-pi-len-5", "Generate a complete multi-module game"),
      workspaceDir,
      systemPrompt: "Press Make agent",
      userPrompt: "Generate a complete multi-module game",
    });

    expect(faux.state.callCount).toBe(6);
    for (const [, input] of stream.mock.calls.slice(1)) {
      expect(JSON.stringify(input.messages.at(-1))).toContain("Your previous response was truncated");
    }
    expect(JSON.stringify(result.snapshot)).not.toContain("Your previous response was truncated");
    expect(result.settled).toBe(true);
    expect(result.disposition).toBe("settled");
    expect(result.finalText).toContain("Finished all modules cleanly.");
    expect(extractPortableTranscript(result.snapshot).filter(m => m.role === "user").map(m => m.text))
      .toEqual(["Generate a complete multi-module game"]);
    expect(result.errorMessage).toBeUndefined();
  });

  it("L15c: fails cleanly with truncation guidance if still truncated after 5 auto-continuations (including early provider stops)", async () => {
    // Default maxTokens=16384 exercises early provider length stops even when pi-coding-agent omits the truncated message via context_edit
    const { faux, session } = await createVisionPiSession(16384);

    // 6 consecutive length-truncated responses (initial + 5 continuations)
    faux.setResponses(
      Array.from({ length: 6 }, (_, idx) =>
        fauxAssistantMessage([fauxText(`Truncated chunk ${idx + 1}`)], { stopReason: "length" }),
      ),
    );

    const result = await session.run({
      attemptId: "att-pi-len-6",
      command: makeCmd("cmd-pi-len-6", "Generate unbounded output"),
      workspaceDir,
      systemPrompt: "Press Make agent",
      userPrompt: "Generate unbounded output",
    });

    expect(faux.state.callCount).toBe(6);
    expect(result.settled).toBe(false);
    expect(result.disposition).toBe("failed");
    expect(result.errorMessage).toContain("最大 Token 上限");
  });

  it("L8: forwards up to 6 userAttachments and accepts a 12.9 MiB valid PNG attachment under the unified 16 MiB contract", async () => {
    expect(MAX_REFERENCE_IMAGE_ATTACHMENTS).toBe(6);
    const { faux, session } = await createVisionPiSession();
    faux.setResponses([fauxAssistantMessage([fauxText("Reviewed all 6 references.")])]);

    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    // Construct a real ~12.96 MiB valid PNG (> old 10 MiB Pi limit & > old 12 MiB DataURL limit, <= 16 MiB unified contract)
    const bigRawBuf = makeValidUncompressedPng(1800, 1800);
    expect(bigRawBuf.byteLength).toBeGreaterThan(12 * 1024 * 1024);
    expect(bigRawBuf.byteLength).toBeLessThanOrEqual(MAX_REFERENCE_IMAGE_RAW_BYTES);
    const bigDataUrl = `data:image/png;base64,${bigRawBuf.toString("base64")}`;

    const attachments = [
      { id: "att-big", name: "concept-12mb.png", mediaType: "image/png" as const, dataUrl: bigDataUrl },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `att-${i + 2}`,
        name: `ref-${i + 2}.png`,
        mediaType: "image/png" as const,
        dataUrl: `data:image/png;base64,${tinyPngB64}`,
      })),
    ];

    const result = await session.run({
      attemptId: "att-pi-l8",
      command: makeCmd("cmd-pi-l8", "Use all 6 reference images"),
      workspaceDir,
      systemPrompt: "Press Make agent",
      userPrompt: "Use all 6 reference images",
      userAttachments: attachments,
    });

    expect(result.settled).toBe(true);
    const userMsg = session
      .getInternalSessionManager()
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user");
    expect(userMsg).toBeDefined();
    const imageBlocks =
      userMsg &&
      userMsg.type === "message" &&
      userMsg.message.role === "user" &&
      Array.isArray(userMsg.message.content)
        ? userMsg.message.content.filter((block) => block.type === "image")
        : [];
    expect(imageBlocks).toHaveLength(6);
  });
});
