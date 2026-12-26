import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { VisualReviewEvidenceManifestSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { captureActionCanvas } from "./quality-gate.js";
import {
  assertTrustedHostVisualCapture,
  buildVisualReviewEvidenceManifest,
  collectVisualReviewFramesFromViewportRun,
  computeInputTraceDigest,
  persistVisualReviewEvidenceManifest,
  resolveVisualReviewBackend,
  verifyVisualReviewEvidenceManifestFiles,
  type VisualReviewCapturedFrameInput,
} from "./visual-review-evidence.js";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function makeTestPng(width: number, height: number, rgb: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgb(x, y);
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("Wave 1B — Host-side Visual Review Evidence Manifest", () => {
  const digest = "a".repeat(64);
  const cleanPng = makeTestPng(32, 24, (x, y) => [20 + x * 5, 30 + y * 6, 80]);
  const hudPng = makeTestPng(32, 24, (x, y) => [20 + x * 5, 40 + y * 5, 110]);
  const burst1Png = makeTestPng(32, 24, (x, y) => [40 + x * 4, 30 + y * 5, 120]);
  const burst2Png = makeTestPng(32, 24, (x, y) => [60 + x * 4, 50 + y * 4, 140]);
  const burst3Png = makeTestPng(32, 24, (x, y) => [80 + x * 3, 70 + y * 4, 160]);

  it("keeps the actual canvas and HUD action separate and rejects blank or stale readbacks", async () => {
    const action = { seed: 42, sceneId: "main", tick: 28 };
    const frame = { ...action, phase: "playing", timestampMs: 12, png: "data:image/png;base64," + cleanPng.toString("base64") };
    const clean = await captureActionCanvas(async () => frame, action);
    expect(clean).toEqual({ png: cleanPng, tick: 28, timestampMs: 12 });
    const frames = collectVisualReviewFramesFromViewportRun({ viewportId: "mobile", cleanActionPng: clean!,
      actionHudPng: { png: hudPng, tick: 28, timestampMs: 12 } });
    expect(frames).toMatchObject([
      { id: "mobile-clean-action", source: "host-canvas-readback", png: cleanPng },
      { id: "mobile-hud-action", source: "host-page-screenshot", png: hudPng },
    ]);
    const blank = makeTestPng(32, 24, () => [0, 0, 0]);
    for (const invalid of [{ tick: 27 }, { sceneId: "other" }, { seed: 0 }, { phase: "menu" }, { png: "not an image" },
      { png: "data:image/png;base64," + blank.toString("base64") }]) {
      expect(await captureActionCanvas(async () => ({ ...frame, ...invalid }), action)).toBeUndefined();
    }
    await expect(captureActionCanvas(async () => frame, action, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps failed attempts diagnostic and does not pair captures across devices or runs", () => {
    const quality = { viewport: "desktop", runtime: { rendererBackend: "webgl2", degraded: false },
      frames: { inputExercised: true, playingPng: cleanPng, actionPng: burst1Png,
        playingViewport: "desktop", actionViewport: "desktop", playingTick: 4, actionTick: 24,
        playingTimestampMs: 10, actionTimestampMs: 500, playingFrameIncludesDom: false, actionFrameIncludesDom: false } } as const;
    const labels = (options: Parameters<typeof collectVisualReviewFramesFromViewportRun>[0]) =>
      collectVisualReviewFramesFromViewportRun(options).map(f => f.cameraLabel);
    expect(labels({ viewportId: "desktop", quality })).toEqual(["gameplay-action", "gameplay-before-input"]);
    expect(labels({ viewportId: "mobile", quality })).toEqual([]);
    expect(labels({ viewportId: "desktop", quality, cleanActionPng: { png: burst2Png, tick: 21, timestampMs: 420 } }))
      .toEqual(["gameplay-action"]);
    expect(labels({ viewportId: "desktop", quality: { ...quality, frames: { ...quality.frames, actionTick: 2 } } }))
      .toEqual(["gameplay-start"]);
    expect(labels({ viewportId: "desktop", quality: { ...quality, frames: { ...quality.frames, representativeActionFailed: true } },
      actionHudPng: { png: hudPng, tick: 24, timestampMs: 500 } })).toEqual(["gameplay-start", "hud-attempt"]);
  });

  it("builds, persists, and SHA-256-verifies a deterministic manifest with clean, HUD, and burst frames", async () => {
    const traceDigestA = computeInputTraceDigest(42, [
      {
        viewportId: "desktop",
        steps: [
          { tick: 4, action: "key_down", key: "ArrowUp" },
          { tick: 20, action: "key_up", key: "ArrowUp" },
        ],
      },
    ]);
    const traceDigestB = computeInputTraceDigest(42, [
      {
        viewportId: "desktop",
        steps: [
          { tick: 4, action: "key_down", key: "ArrowUp" },
          { tick: 20, action: "key_up", key: "ArrowUp" },
        ],
      },
    ]);
    const traceDigestDifferent = computeInputTraceDigest(99, [
      {
        viewportId: "desktop",
        steps: [{ tick: 4, action: "key_down", key: "ArrowUp" }],
      },
    ]);
    expect(traceDigestA).toBe(traceDigestB);
    expect(traceDigestA).not.toBe(traceDigestDifferent);

    const frames = collectVisualReviewFramesFromViewportRun({
      viewportId: "desktop",
      quality: {
        viewport: "desktop",
        frames: {
          playingViewport: "desktop",
          actionViewport: "desktop",
          playingTick: 10,
          actionTick: 28,
          playingFrameIncludesDom: false,
          actionFrameIncludesDom: false,
          playingPng: cleanPng,
          actionPng: cleanPng,
        },
        runtime: { rendererBackend: "webgl2", degraded: false, renderCapabilityTier: "high-desktop" },
      },
      playingHudPng: { png: hudPng, tick: 12, timestampMs: 240 },
      actionHudPng: { png: burst1Png, tick: 28, timestampMs: 560 },
      burstCaptures: [
        { label: "launch", tick: 30, timestampMs: 620, png: burst1Png },
        { label: "move", tick: 36, timestampMs: 720, png: burst2Png },
        { label: "turn", tick: 42, timestampMs: 820, png: burst3Png },
      ],
      weatherLabel: "rain-dusk",
    });

    expect(frames.map((f) => f.kind)).toEqual([
      "clean_frame",
      "hud_frame",
      "hud_frame",
      "burst_frame",
      "burst_frame",
      "burst_frame",
    ]);

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-vr-manifest-"));
    try {
      const evidenceDir = path.join(tempRoot, "cas", "evidence", "ev-1");
      const manifest = await persistVisualReviewEvidenceManifest({
        artifactDigestHex: digest,
        seed: 42,
        backend: resolveVisualReviewBackend({
          renderMode: "hardware",
          gameplayCanvasBackend: "webgpu",
          gpuRenderer: "Apple M5 Pro",
          gpuBackend: "ANGLE Metal",
          webgl2Available: true,
        }),
        viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
        exposure: 1.1,
        qualityTier: "high-desktop",
        frames,
        inputTraceDigest: traceDigestA,
        evidenceOutputDir: evidenceDir,
        evidenceBaseDir: tempRoot,
      });

      expect(VisualReviewEvidenceManifestSchema.parse(manifest)).toEqual(manifest);
      expect(manifest.schemaVersion).toBe(2);
      expect(manifest.artifactDigestHex).toBe(digest);
      expect(manifest.seed).toBe(42);
      expect(manifest.backend).toBe("webgpu");
      expect(manifest.inputTraceDigest).toBe(traceDigestA);
      expect(manifest.frames).toHaveLength(6);
      expect(manifest.frames[0]!.sha256Hex).toBe(sha256Hex(cleanPng));
      expect(manifest.frames[1]!.sha256Hex).toBe(sha256Hex(hudPng));
      expect(manifest.frames[4]!.sha256Hex).toBe(sha256Hex(burst2Png));
      expect(manifest.frames[0]!.weatherLabel).toBe("rain-dusk");

      const persistedJson = JSON.parse(
        await readFile(path.join(evidenceDir, "visual-review-manifest.json"), "utf8"),
      );
      expect(persistedJson).toEqual(manifest);

      const verified = await verifyVisualReviewEvidenceManifestFiles(manifest, tempRoot);
      expect(verified).toEqual({ ok: true, errors: [], verifiedFrames: 6 });

      // Negative: tampering with 1 byte of a persisted frame breaks SHA-256 verification
      const targetFrameAbs = path.join(tempRoot, manifest.frames[0]!.relPath);
      const originalBytes = await readFile(targetFrameAbs);
      const tampered = Buffer.from(originalBytes);
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
      await writeFile(targetFrameAbs, tampered);

      const tamperedCheck = await verifyVisualReviewEvidenceManifestFiles(manifest, tempRoot);
      expect(tamperedCheck.ok).toBe(false);
      expect(tamperedCheck.errors[0]).toMatch(/SHA-256 mismatch/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("strictly rejects game/agent self-reported PNG sources, malformed PNG bytes, duplicate ids, and path traversal", () => {
    // 1. Untrusted capture source (game self-reported or agent-supplied PNG)
    const selfReported = {
      id: "forged-cover",
      kind: "clean_frame" as const,
      tick: 10,
      timestampMs: 160,
      png: cleanPng,
      source: "game-self-reported",
    } as unknown as VisualReviewCapturedFrameInput;
    expect(() => assertTrustedHostVisualCapture(selfReported)).toThrow(/Untrusted visual review frame source/);

    const agentSupplied = {
      id: "agent-cover",
      kind: "hud_frame" as const,
      tick: 12,
      timestampMs: 200,
      png: hudPng,
      source: "agent-supplied",
    } as unknown as VisualReviewCapturedFrameInput;
    expect(() =>
      buildVisualReviewEvidenceManifest({
        artifactDigestHex: digest,
        seed: 42,
        backend: "webgl2",
        viewport: { id: "desktop", width: 1280, height: 720 },
        frames: [agentSupplied],
      }),
    ).toThrow(/Untrusted visual review frame source/);

    // 2. Non-PNG / forged bytes rejected
    expect(() =>
      assertTrustedHostVisualCapture({
        id: "not-a-png",
        kind: "clean_frame",
        tick: 1,
        timestampMs: 16,
        png: Buffer.from("fake-png-text"),
        source: "host-page-screenshot",
      }),
    ).toThrow();

    // 3. Path traversal relPath rejected
    expect(() =>
      buildVisualReviewEvidenceManifest({
        artifactDigestHex: digest,
        seed: 42,
        backend: "webgl2",
        viewport: { id: "desktop", width: 1280, height: 720 },
        frames: [
          {
            id: "escape",
            kind: "clean_frame",
            tick: 1,
            timestampMs: 16,
            png: cleanPng,
            source: "host-page-screenshot",
            relPath: "../escape.png",
          },
        ],
      }),
    ).toThrow();

    // 4. Duplicate frame id rejected by VisualReviewEvidenceManifestSchema
    expect(() =>
      buildVisualReviewEvidenceManifest({
        artifactDigestHex: digest,
        seed: 42,
        backend: "webgl2",
        viewport: { id: "desktop", width: 1280, height: 720 },
        frames: [
          {
            id: "dup-frame",
            kind: "clean_frame",
            tick: 1,
            timestampMs: 16,
            png: cleanPng,
            source: "host-canvas-readback",
            relPath: "frames/a.png",
          },
          {
            id: "dup-frame",
            kind: "hud_frame",
            tick: 2,
            timestampMs: 32,
            png: hudPng,
            source: "host-page-screenshot",
            relPath: "frames/b.png",
          },
        ],
      }),
    ).toThrow(/Duplicate visual review frame id/);
  });

  it("maps runtime environment backends cleanly including software fallback detection", () => {
    expect(
      resolveVisualReviewBackend({
        renderMode: "software",
        gameplayCanvasBackend: "webgl2",
        gpuRenderer: "Google SwiftShader",
        gpuBackend: "SwiftShader",
        webgl2Available: true,
      }),
    ).toBe("software");
    expect(
      resolveVisualReviewBackend({
        renderMode: "hardware",
        gameplayCanvasBackend: "webgl2",
        gpuRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro)",
        gpuBackend: "ANGLE Metal",
        webgl2Available: true,
      }),
    ).toBe("webgl2");
    expect(
      resolveVisualReviewBackend({
        renderMode: "hardware",
        gameplayCanvasBackend: "canvas2d",
        gpuBackend: "canvas2d",
        webgl2Available: false,
      }),
    ).toBe("canvas2d");
    expect(resolveVisualReviewBackend(undefined)).toBe("unknown");
  });
});
