import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  VisualReviewEvidenceManifestSchema,
  assertSafeRelativePosixPath,
  canonicalJson,
  type InputTraceStep,
  type RuntimeEnvironmentInfo,
  type ViewportId,
  type VisualReviewBackend,
  type VisualReviewEvidenceFrame,
  type VisualReviewEvidenceManifest,
  type VisualReviewFrameKind,
  type VisualReviewViewport,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { decodeStandardPngRgba } from "./png.js";
import type { ViewportQuality } from "./quality-gate.js";

/** Bind extra diagnostics to the same pixels as the selected action, outside the signed input trace. */
export function collectRenderObservations(runs: readonly ViewportQuality[]) {
  return runs.flatMap(({ viewport, frames, runtime }) => {
    const frame = runtime.sceneAudit?.actionFrame;
    if (!runtime.renderObservation || !frame || frame.tick !== frames.actionTick ||
        !frames.actionPng || frame.sha256Hex !== sha256Hex(frames.actionPng)) return [];
    return [{ viewport, tick: frame.tick, sha256Hex: frame.sha256Hex, ...runtime.renderObservation }];
  });
}

/**
 * Strictly enumerates host-side black-box capture origins.
 * Game self-reported PNGs or agent-supplied images are NEVER permitted here.
 */
export const TRUSTED_HOST_VISUAL_CAPTURE_SOURCES = Object.freeze([
  "host-page-screenshot",
  "host-canvas-readback",
] as const);

export type TrustedVisualReviewCaptureSource =
  (typeof TRUSTED_HOST_VISUAL_CAPTURE_SOURCES)[number];

const TRUSTED_CAPTURE_SOURCE_SET = new Set<string>(TRUSTED_HOST_VISUAL_CAPTURE_SOURCES);

export interface VisualReviewCapturedFrameInput {
  readonly id: string;
  readonly kind: VisualReviewFrameKind;
  readonly tick: number;
  readonly timestampMs: number;
  readonly png: Buffer;
  /** Must strictly originate from host browser capture (never game/agent self-reported). */
  readonly source: TrustedVisualReviewCaptureSource;
  readonly cameraLabel?: string;
  readonly weatherLabel?: string;
  /** Optional safe POSIX path relative to `evidenceBaseDir`. */
  readonly relPath?: string;
}

export interface BuildVisualReviewEvidenceManifestParams {
  readonly artifactDigestHex: string;
  readonly seed: number;
  readonly backend: VisualReviewBackend;
  readonly viewport: VisualReviewViewport;
  readonly exposure?: number;
  readonly qualityTier?: string;
  readonly frames: readonly VisualReviewCapturedFrameInput[];
  /** Relative POSIX directory prefix under `evidenceBaseDir` for auto-generated frame paths. */
  readonly framesRelDir?: string;
  readonly shortClipRef?: string;
  readonly shortClipBytes?: Buffer;
  readonly inputTraceDigest?: string;
  readonly createdAt?: string;
}

export interface BuiltVisualReviewEvidencePackage {
  readonly manifest: VisualReviewEvidenceManifest;
  readonly filesToWrite: ReadonlyArray<{
    readonly relPath: string;
    readonly bytes: Buffer;
    readonly sha256Hex: string;
  }>;
}

export interface PersistVisualReviewEvidenceManifestParams
  extends BuildVisualReviewEvidenceManifestParams {
  readonly evidenceOutputDir: string;
  readonly evidenceBaseDir?: string;
  readonly manifestFileName?: string;
  readonly signal?: AbortSignal;
}

export interface VisualReviewManifestVerificationResult {
  readonly ok: boolean;
  readonly errors: string[];
  readonly verifiedFrames: number;
}

const SOFTWARE_RENDERER_RE = /swiftshader|software|llvmpipe|lavapipe|basic render|fallback/i;

/**
 * Normalizes observed runtime environment backend telemetry into a canonical
 * `VisualReviewBackend` token for the visual review evidence manifest.
 */
export function resolveVisualReviewBackend(
  env: Pick<
    RuntimeEnvironmentInfo,
    "renderMode" | "gameplayCanvasBackend" | "gpuRenderer" | "gpuBackend" | "webgl2Available"
  > | undefined,
): VisualReviewBackend {
  if (!env) return "unknown";
  const rendererName = env.gpuRenderer ?? env.gpuBackend ?? "";
  if (env.renderMode === "software" || SOFTWARE_RENDERER_RE.test(rendererName)) {
    return "software";
  }
  if (
    env.gameplayCanvasBackend === "webgpu" ||
    env.gameplayCanvasBackend === "webgl2" ||
    env.gameplayCanvasBackend === "webgl" ||
    env.gameplayCanvasBackend === "canvas2d"
  ) {
    return env.gameplayCanvasBackend;
  }
  if (env.webgl2Available) return "webgl2";
  return "unknown";
}

/**
 * Computes a deterministic SHA-256 digest over the exact host-replayed input trace
 * so blind reviewers and multimodal critics can verify replay identity.
 */
export function computeInputTraceDigest(
  seed: number,
  traceSteps: ReadonlyArray<{ readonly viewportId: string; readonly steps: readonly InputTraceStep[] }>,
): string {
  return sha256Hex(
    canonicalJson({
      seed,
      traceSteps: traceSteps.map((entry) => ({
        viewportId: entry.viewportId,
        steps: entry.steps,
      })),
    }),
  );
}

/**
 * Validates that a captured visual-review frame originated from a trusted host capture
 * channel and contains a real decodable PNG with non-zero dimensions.
 */
export function assertTrustedHostVisualCapture(frame: VisualReviewCapturedFrameInput): {
  readonly width: number;
  readonly height: number;
  readonly sha256Hex: string;
} {
  if (!frame || typeof frame !== "object") {
    throw new Error("Visual review frame entry must be an object");
  }
  if (!TRUSTED_CAPTURE_SOURCE_SET.has(String((frame as { source?: unknown }).source ?? ""))) {
    throw new Error(
      `Untrusted visual review frame source "${String((frame as { source?: unknown }).source ?? "missing")}" for frame "${frame.id}"; only host-captured rendered frames are accepted`,
    );
  }
  if (!Buffer.isBuffer(frame.png) || frame.png.length === 0) {
    throw new Error(`Visual review frame "${frame.id}" has empty or non-Buffer PNG bytes`);
  }
  const decoded = decodeStandardPngRgba(frame.png);
  if (decoded.width <= 0 || decoded.height <= 0) {
    throw new Error(`Visual review frame "${frame.id}" decoded with invalid dimensions ${decoded.width}x${decoded.height}`);
  }
  return {
    width: decoded.width,
    height: decoded.height,
    sha256Hex: sha256Hex(frame.png),
  };
}

function sanitizeFileToken(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "frame";
}

function toSafeRelPosixPath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  return assertSafeRelativePosixPath(normalized);
}

function resolvePathInsideRoot(rootDir: string, relPosixPath: string): string {
  const safeRel = toSafeRelPosixPath(relPosixPath);
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, safeRel);
  const relBack = path.relative(absRoot, absTarget);
  if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
    throw new Error(`Visual review evidence path escapes evidence root: ${relPosixPath}`);
  }
  return absTarget;
}

/**
 * Pure, deterministic host-side visual review evidence manifest builder.
 * Validates every frame against host capture provenance & real PNG decoding,
 * computes real SHA-256 digests, and produces a schema-validated Wave 1A
 * `VisualReviewEvidenceManifest` ready for human blind review or Wave 2 critics.
 */
export function buildVisualReviewEvidenceManifest(
  params: BuildVisualReviewEvidenceManifestParams,
): BuiltVisualReviewEvidencePackage {
  if (!params.frames.length) {
    throw new Error("Visual review evidence manifest requires at least one host-captured frame");
  }

  const baseFramesDir = params.framesRelDir ? toSafeRelPosixPath(params.framesRelDir) : "frames";
  const manifestFrames: VisualReviewEvidenceFrame[] = [];
  const filesToWrite: Array<{ relPath: string; bytes: Buffer; sha256Hex: string }> = [];

  for (let idx = 0; idx < params.frames.length; idx++) {
    const entry = params.frames[idx]!;
    const verified = assertTrustedHostVisualCapture(entry);
    const tick = Number.isSafeInteger(entry.tick) && entry.tick >= 0 ? entry.tick : 0;
    const timestampMs =
      Number.isSafeInteger(entry.timestampMs) && entry.timestampMs >= 0
        ? entry.timestampMs
        : Math.max(0, Math.round(entry.timestampMs));
    const defaultName = `visual-review-${params.viewport.id}-${String(idx + 1).padStart(2, "0")}-${sanitizeFileToken(entry.kind)}-${sanitizeFileToken(entry.id)}.png`;
    const relPath = entry.relPath
      ? toSafeRelPosixPath(entry.relPath)
      : toSafeRelPosixPath(`${baseFramesDir}/${defaultName}`);
    if (!/\.png$/i.test(relPath)) {
      throw new Error(`Visual review frame relPath must end with .png: ${relPath}`);
    }

    manifestFrames.push({
      id: entry.id.trim(),
      kind: entry.kind,
      tick,
      timestampMs,
      relPath,
      sha256Hex: verified.sha256Hex,
      ...(entry.cameraLabel?.trim() ? { cameraLabel: entry.cameraLabel.trim() } : {}),
      ...(entry.weatherLabel?.trim() ? { weatherLabel: entry.weatherLabel.trim() } : {}),
    });

    filesToWrite.push({
      relPath,
      bytes: entry.png,
      sha256Hex: verified.sha256Hex,
    });
  }

  let shortClipRef: string | undefined;
  let shortClipSha256Hex: string | undefined;
  if (params.shortClipBytes) {
    if (!Buffer.isBuffer(params.shortClipBytes) || params.shortClipBytes.length === 0) {
      throw new Error("shortClipBytes must be a non-empty Buffer when provided");
    }
    shortClipRef = toSafeRelPosixPath(
      params.shortClipRef ?? `${baseFramesDir}/visual-review-${params.viewport.id}-clip.webm`,
    );
    shortClipSha256Hex = sha256Hex(params.shortClipBytes);
    filesToWrite.push({
      relPath: shortClipRef,
      bytes: params.shortClipBytes,
      sha256Hex: shortClipSha256Hex,
    });
  } else if (params.shortClipRef) {
    shortClipRef = toSafeRelPosixPath(params.shortClipRef);
  }

  const exposure =
    typeof params.exposure === "number" && Number.isFinite(params.exposure) && params.exposure > 0
      ? Math.min(16, params.exposure)
      : 1;
  const qualityTier = params.qualityTier?.trim() || "default";

  const manifest = VisualReviewEvidenceManifestSchema.parse({
    schemaVersion: 2,
    artifactDigestHex: params.artifactDigestHex,
    seed: params.seed,
    backend: params.backend,
    viewport: {
      id: params.viewport.id,
      width: params.viewport.width,
      height: params.viewport.height,
      ...(params.viewport.dpr !== undefined ? { dpr: params.viewport.dpr } : {}),
    },
    exposure,
    qualityTier,
    frames: manifestFrames,
    ...(shortClipRef ? { shortClipRef } : {}),
    ...(shortClipSha256Hex ? { shortClipSha256Hex } : {}),
    ...(params.inputTraceDigest ? { inputTraceDigest: params.inputTraceDigest } : {}),
    createdAt: params.createdAt ?? new Date().toISOString(),
  });

  return { manifest, filesToWrite };
}

/**
 * Writes every host-captured frame PNG and the deterministic `visual-review-manifest.json`
 * inside the evidence output directory, returning the schema-validated manifest.
 */
export async function persistVisualReviewEvidenceManifest(
  params: PersistVisualReviewEvidenceManifestParams,
): Promise<VisualReviewEvidenceManifest> {
  const baseDir = path.resolve(params.evidenceBaseDir ?? params.evidenceOutputDir);
  const outputDir = path.resolve(params.evidenceOutputDir);
  const framesDirAbs = path.join(outputDir, "frames");
  const defaultRelFramesDir = path.relative(baseDir, framesDirAbs).split(path.sep).join("/");
  const framesRelDir =
    params.framesRelDir ??
    (defaultRelFramesDir && !defaultRelFramesDir.startsWith("..") ? defaultRelFramesDir : "frames");

  const { manifest, filesToWrite } = buildVisualReviewEvidenceManifest({
    ...params,
    framesRelDir,
  });

  for (const file of filesToWrite) {
    const absPath = resolvePathInsideRoot(baseDir, file.relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, file.bytes, { signal: params.signal });
  }

  await mkdir(outputDir, { recursive: true });
  const manifestName = sanitizeFileToken(params.manifestFileName ?? "visual-review-manifest.json");
  const safeManifestFile = manifestName.endsWith(".json") ? manifestName : `${manifestName}.json`;
  await writeFile(
    path.join(outputDir, safeManifestFile),
    JSON.stringify(manifest, null, 2),
    { encoding: "utf8", signal: params.signal },
  );

  return manifest;
}

/**
 * Verifies every file listed in a `VisualReviewEvidenceManifest` exists inside `evidenceBaseDir`,
 * decodes as a valid PNG (for image frames), and matches its recorded SHA-256 digest.
 */
export async function verifyVisualReviewEvidenceManifestFiles(
  manifest: VisualReviewEvidenceManifest,
  evidenceBaseDir: string,
): Promise<VisualReviewManifestVerificationResult> {
  const errors: string[] = [];
  const parsed = VisualReviewEvidenceManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `Schema error: ${issue.message}`),
      verifiedFrames: 0,
    };
  }

  let verifiedFrames = 0;
  for (const frame of parsed.data.frames) {
    try {
      const absPath = resolvePathInsideRoot(evidenceBaseDir, frame.relPath);
      const bytes = await readFile(absPath);
      const actualHash = sha256Hex(bytes);
      if (actualHash !== frame.sha256Hex) {
        errors.push(
          `SHA-256 mismatch for frame "${frame.id}" (${frame.relPath}): expected ${frame.sha256Hex}, got ${actualHash}`,
        );
        continue;
      }
      const decoded = decodeStandardPngRgba(bytes);
      if (decoded.width <= 0 || decoded.height <= 0) {
        errors.push(`Invalid PNG dimensions for frame "${frame.id}" (${frame.relPath})`);
        continue;
      }
      verifiedFrames += 1;
    } catch (err) {
      errors.push(
        `Failed to verify frame "${frame.id}" (${frame.relPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (parsed.data.shortClipRef && parsed.data.shortClipSha256Hex) {
    try {
      const absClip = resolvePathInsideRoot(evidenceBaseDir, parsed.data.shortClipRef);
      const bytes = await readFile(absClip);
      const actualHash = sha256Hex(bytes);
      if (actualHash !== parsed.data.shortClipSha256Hex) {
        errors.push(
          `SHA-256 mismatch for short clip (${parsed.data.shortClipRef}): expected ${parsed.data.shortClipSha256Hex}, got ${actualHash}`,
        );
      }
    } catch (err) {
      errors.push(
        `Failed to verify short clip (${parsed.data.shortClipRef}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    ok: errors.length === 0 && verifiedFrames === parsed.data.frames.length,
    errors,
    verifiedFrames,
  };
}

export interface HostBurstFrameCapture {
  readonly label: string;
  readonly tick: number;
  readonly timestampMs: number;
  readonly png: Buffer;
  readonly cameraLabel?: string;
  readonly weatherLabel?: string;
}

/**
 * Assembles host-captured `clean_frame`, `hud_frame`, and `burst_frame` entries from
 * a single viewport playtest run without ever trusting game or agent self-reported images.
 */
export function collectVisualReviewFramesFromViewportRun(params: {
  readonly viewportId: ViewportId;
  readonly quality?: ViewportQuality;
  readonly cleanCanvasPng?: { readonly png: Buffer; readonly tick: number; readonly timestampMs: number };
  readonly cleanActionPng?: { readonly png: Buffer; readonly tick: number; readonly timestampMs: number };
  readonly playingHudPng?: { readonly png: Buffer; readonly tick: number; readonly timestampMs: number };
  readonly actionHudPng?: { readonly png: Buffer; readonly tick: number; readonly timestampMs: number };
  readonly burstCaptures?: readonly HostBurstFrameCapture[];
  readonly weatherLabel?: string;
}): VisualReviewCapturedFrameInput[] {
  const out: VisualReviewCapturedFrameInput[] = [];
  const vp = params.viewportId;
  const qFrames = params.quality?.viewport === vp ? params.quality.frames : undefined;
  const cleanQualityAction = qFrames?.actionPng && qFrames.actionViewport === vp &&
    qFrames.actionFrameIncludesDom === false && qFrames.actionTick !== undefined &&
    qFrames.playingTick !== undefined && qFrames.actionTick > qFrames.playingTick &&
    !qFrames.representativeActionFailed;

  // 1. Clean (no-HUD) frame from pure canvas capture when available
  if (params.cleanActionPng || cleanQualityAction) {
    out.push({
      id: `${vp}-clean-action`,
      kind: "clean_frame",
      tick: params.cleanActionPng?.tick ?? qFrames?.actionTick ?? 0,
      timestampMs: params.cleanActionPng?.timestampMs ?? qFrames?.actionTimestampMs ?? 0,
      png: params.cleanActionPng?.png ?? qFrames!.actionPng!,
      source: "host-canvas-readback",
      cameraLabel: "gameplay-action",
      ...(params.weatherLabel ? { weatherLabel: params.weatherLabel } : {}),
    });
  } else if (qFrames?.playingPng && qFrames.playingViewport === vp && qFrames.playingFrameIncludesDom === false) {
    out.push({
      id: `${vp}-clean-playing`,
      kind: "clean_frame",
      tick: qFrames.playingTick ?? 0,
      timestampMs: qFrames.playingTimestampMs ?? 0,
      png: qFrames.playingPng,
      source: "host-canvas-readback",
      cameraLabel: "gameplay-start",
      ...(params.weatherLabel ? { weatherLabel: params.weatherLabel } : {}),
    });
  } else if (params.cleanCanvasPng) {
    out.push({
      id: `${vp}-clean-canvas`,
      kind: "clean_frame",
      tick: params.cleanCanvasPng.tick,
      timestampMs: params.cleanCanvasPng.timestampMs,
      png: params.cleanCanvasPng.png,
      source: "host-page-screenshot",
      cameraLabel: "gameplay-canvas",
      ...(params.weatherLabel ? { weatherLabel: params.weatherLabel } : {}),
    });
  }

  // 2. HUD-inclusive gameplay frames from host Playwright page.screenshot
  if (params.playingHudPng) {
    out.push({
      id: `${vp}-hud-playing`,
      kind: "hud_frame",
      tick: params.playingHudPng.tick,
      timestampMs: params.playingHudPng.timestampMs,
      png: params.playingHudPng.png,
      source: "host-page-screenshot",
      cameraLabel: "hud-playing",
      ...(params.weatherLabel ? { weatherLabel: params.weatherLabel } : {}),
    });
  }
  if (params.actionHudPng) {
    const label = qFrames?.representativeActionFailed ? "hud-attempt" : "hud-action";
    out.push({
      id: `${vp}-${label}`,
      kind: "hud_frame",
      tick: params.actionHudPng.tick,
      timestampMs: params.actionHudPng.timestampMs,
      png: params.actionHudPng.png,
      source: "host-page-screenshot",
      cameraLabel: label,
      ...(params.weatherLabel ? { weatherLabel: params.weatherLabel } : {}),
    });
  }

  // Pair the submitted action frame with its earlier same-run, uncomposited frame.
  if (!params.cleanActionPng && cleanQualityAction && qFrames.playingPng && qFrames.playingViewport === vp &&
      qFrames.playingFrameIncludesDom === false && qFrames.playingTick !== undefined &&
      qFrames.inputExercised && qFrames.playingTimestampMs !== undefined) {
    out.push({ id: `${vp}-burst-before-input`, kind: "burst_frame", tick: qFrames.playingTick,
      timestampMs: qFrames.playingTimestampMs, png: qFrames.playingPng, source: "host-canvas-readback",
      cameraLabel: "gameplay-before-input" });
  }

  if (qFrames?.rearQuarter) {
    out.push({ id: `${vp}-rear-quarter`, kind: "burst_frame", ...qFrames.rearQuarter,
      source: "host-canvas-readback", cameraLabel: "rear-quarter" });
  }

  // 3. Action burst frames (e.g. launch / move / turn) captured directly by host browser
  for (let i = 0; i < (params.burstCaptures?.length ?? 0); i++) {
    const burst = params.burstCaptures![i]!;
    out.push({
      id: `${vp}-burst-${String(i + 1).padStart(2, "0")}-${sanitizeFileToken(burst.label)}`,
      kind: "burst_frame",
      tick: burst.tick,
      timestampMs: burst.timestampMs,
      png: burst.png,
      source: "host-page-screenshot",
      cameraLabel: burst.cameraLabel ?? `burst-${sanitizeFileToken(burst.label)}`,
      ...(burst.weatherLabel ?? params.weatherLabel
        ? { weatherLabel: burst.weatherLabel ?? params.weatherLabel }
        : {}),
    });
  }

  return out;
}
