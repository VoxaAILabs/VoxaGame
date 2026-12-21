/**
 * Synchronous same-frame WebGL / Canvas2D capture helper for authorized draft diagnostics.
 *
 * Captures the live drawing buffer synchronously immediately after `renderFrame` / post-process
 * (before the browser clears the default WebGL swap chain), then encodes & hashes asynchronously
 * off the render critical path. Never reads 100ms-late black buffers.
 */

export type SameFrameCapturePhase = "before" | "peak" | "after" | "no_input";

export interface SameFrameCaptureRequest {
  readonly actionId: string;
  readonly phase: SameFrameCapturePhase;
  readonly tick: number;
  readonly maxDimension?: number;
  readonly mimeType?: "image/webp" | "image/png" | "image/jpeg";
  readonly quality?: number;
}

export interface SameFrameCaptureResult {
  readonly actionId: string;
  readonly phase: SameFrameCapturePhase;
  readonly tick: number;
  readonly atMs: number;
  readonly width: number;
  readonly height: number;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly frameDigest: string;
  readonly source: "same_render_frame";
  readonly nonBlackRatio: number;
  readonly meanLuma: number;
}

export interface SameFrameCaptureHelperOptions {
  /** Authorized draft diagnostic flag; capture requests are ignored when false (default false). */
  readonly authorized?: boolean;
  /** Optional hook to check whether the document is in the foreground (default checks document.hidden). */
  readonly isForeground?: () => boolean;
  /** Optional custom clock for deterministic tests. */
  readonly now?: () => number;
  /** Optional custom encoder hook (e.g. for non-DOM test environments). */
  readonly encodeCanvas?: (
    canvas: HTMLCanvasElement,
    mimeType: string,
    quality: number,
  ) => Promise<Uint8Array>;
  /** Callback fired when an async encoding completes. */
  readonly onCaptured?: (result: SameFrameCaptureResult) => void;
}

export interface SameFrameCaptureHelper {
  readonly authorized: boolean;
  readonly paused: boolean;
  readonly disposed: boolean;
  setAuthorized(authorized: boolean): void;
  /** Queue a one-shot capture that will execute synchronously on the next `captureAfterRender()` call. */
  requestCapture(request: SameFrameCaptureRequest): Promise<SameFrameCaptureResult | null>;
  /**
   * Invoke synchronously right after `renderer.render(...)` / post-process / Phaser POST_RENDER.
   * Performs a synchronous copy of the live drawing buffer if a capture is queued and authorized.
   */
  captureAfterRender(canvas: HTMLCanvasElement | null | undefined): boolean;
  /** Pause probes on background / user takeover and cancel queued captures. */
  pause(): void;
  resume(): void;
  dispose(): void;
}

interface QueuedCapture {
  readonly request: SameFrameCaptureRequest;
  readonly resolve: (result: SameFrameCaptureResult | null) => void;
}

// Pure-JS SHA-256 fallback used only when crypto.subtle is unavailable (e.g. non-secure test contexts).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexSync(data: Uint8Array): string {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  try {
    if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", copy);
      const hashBytes = new Uint8Array(hashBuffer);
      let hex = "";
      for (let i = 0; i < hashBytes.length; i++) {
        hex += hashBytes[i]!.toString(16).padStart(2, "0");
      }
      return hex;
    }
  } catch {
    // Fall back to pure-JS SHA-256.
  }
  return sha256HexSync(bytes);
}

function defaultIsForeground(): boolean {
  if (typeof document === "undefined") return true;
  return !document.hidden;
}

function computePixelLumaStats(rgba: Uint8ClampedArray): { nonBlackRatio: number; meanLuma: number } {
  const pixelCount = Math.floor(rgba.length / 4);
  if (pixelCount <= 0) return { nonBlackRatio: 0, meanLuma: 0 };
  const stride = Math.max(1, Math.floor(pixelCount / 4096));
  let sampled = 0;
  let nonBlack = 0;
  let lumaSum = 0;
  for (let p = 0; p < pixelCount; p += stride) {
    const idx = p * 4;
    const r = rgba[idx]!;
    const g = rgba[idx + 1]!;
    const b = rgba[idx + 2]!;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaSum += luma;
    if (r > 6 || g > 6 || b > 6) nonBlack += 1;
    sampled += 1;
  }
  return {
    nonBlackRatio: sampled > 0 ? Number((nonBlack / sampled).toFixed(4)) : 0,
    meanLuma: sampled > 0 ? Number((lumaSum / (sampled * 255)).toFixed(4)) : 0,
  };
}

function decodeBase64DataUrl(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return new Uint8Array();
  const base64 = dataUrl.slice(comma + 1);
  if (typeof atob === "function") {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array();
}

async function encodeStagingCanvas(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Uint8Array> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((b) => resolve(b), mimeType, quality);
      } catch {
        resolve(null);
      }
    });
    if (blob) {
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  if (typeof canvas.toDataURL === "function") {
    return decodeBase64DataUrl(canvas.toDataURL(mimeType, quality));
  }
  return new Uint8Array();
}

export function createSameFrameCaptureHelper(
  options: SameFrameCaptureHelperOptions = {},
): SameFrameCaptureHelper {
  let authorized = options.authorized === true;
  let paused = false;
  let disposed = false;
  const isForeground = options.isForeground ?? defaultIsForeground;
  const now = options.now ?? (() => (typeof performance !== "undefined" ? Math.round(performance.now()) : Date.now()));
  const queue: QueuedCapture[] = [];
  let stagingCanvas: HTMLCanvasElement | null = null;
  let stagingCtx: CanvasRenderingContext2D | null = null;

  const ensureStaging = (width: number, height: number): {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } | null => {
    if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
    if (!stagingCanvas) {
      stagingCanvas = document.createElement("canvas");
      stagingCtx = stagingCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (!stagingCtx) return null;
    if (stagingCanvas.width !== width || stagingCanvas.height !== height) {
      stagingCanvas.width = width;
      stagingCanvas.height = height;
    }
    return { canvas: stagingCanvas, ctx: stagingCtx };
  };

  const cancelPending = (): void => {
    while (queue.length > 0) {
      const next = queue.shift()!;
      next.resolve(null);
    }
  };

  return {
    get authorized() {
      return authorized;
    },
    get paused() {
      return paused;
    },
    get disposed() {
      return disposed;
    },
    setAuthorized(next: boolean) {
      authorized = Boolean(next);
      if (!authorized) cancelPending();
    },
    requestCapture(request: SameFrameCaptureRequest): Promise<SameFrameCaptureResult | null> {
      if (disposed || paused || !authorized || !isForeground()) {
        return Promise.resolve(null);
      }
      return new Promise<SameFrameCaptureResult | null>((resolve) => {
        // Bound queue size so runaway diagnostics never accumulate memory.
        if (queue.length >= 8) {
          const dropped = queue.shift();
          dropped?.resolve(null);
        }
        queue.push({ request, resolve });
      });
    },
    captureAfterRender(canvas: HTMLCanvasElement | null | undefined): boolean {
      if (disposed || paused || !authorized || queue.length === 0 || !canvas || !isForeground()) {
        return false;
      }
      const srcW = Math.max(0, Math.floor(canvas.width || 0));
      const srcH = Math.max(0, Math.floor(canvas.height || 0));
      if (srcW <= 0 || srcH <= 0) return false;

      const entry = queue.shift()!;
      const { request, resolve } = entry;
      const maxDim = Math.max(64, Math.min(2048, request.maxDimension ?? 960));
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
      const targetW = Math.max(1, Math.round(srcW * scale));
      const targetH = Math.max(1, Math.round(srcH * scale));
      const mimeType = request.mimeType ?? "image/webp";
      const quality = request.quality ?? 0.85;
      const capturedAtMs = Math.max(0, Math.round(now()));

      // Synchronous GPU -> 2D copy inside the SAME frame right after renderFrame/post-process!
      let nonBlackRatio = 0;
      let meanLuma = 0;
      let copiedCanvas: HTMLCanvasElement = canvas;
      let rawPixelsFallback: Uint8Array | null = null;

      const staging = ensureStaging(targetW, targetH);
      if (staging) {
        try {
          staging.ctx.clearRect(0, 0, targetW, targetH);
          staging.ctx.drawImage(canvas, 0, 0, srcW, srcH, 0, 0, targetW, targetH);
          const imageData = staging.ctx.getImageData(0, 0, targetW, targetH);
          const stats = computePixelLumaStats(imageData.data);
          nonBlackRatio = stats.nonBlackRatio;
          meanLuma = stats.meanLuma;
          copiedCanvas = staging.canvas;
        } catch {
          // Fall through to WebGL readPixels if drawImage is unsupported on a mock canvas.
          staging.canvas.width = 0;
          staging.canvas.height = 0;
        }
      }

      if (copiedCanvas === canvas && typeof canvas.getContext === "function") {
        try {
          const gl =
            (canvas.getContext("webgl2") as WebGLRenderingContext | null) ??
            (canvas.getContext("webgl") as WebGLRenderingContext | null);
          if (gl && typeof gl.readPixels === "function") {
            const pixels = new Uint8Array(srcW * srcH * 4);
            gl.readPixels(0, 0, srcW, srcH, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            const stats = computePixelLumaStats(new Uint8ClampedArray(pixels.buffer));
            nonBlackRatio = stats.nonBlackRatio;
            meanLuma = stats.meanLuma;
            rawPixelsFallback = pixels;
          }
        } catch {
          // Ignore non-WebGL mock canvases.
        }
      }

      // Async compression & SHA-256 hashing off the render critical path.
      const encode = options.encodeCanvas ?? encodeStagingCanvas;
      void (async () => {
        try {
          let bytes = await encode(copiedCanvas, mimeType, quality);
          if (bytes.byteLength === 0 && rawPixelsFallback) {
            bytes = rawPixelsFallback;
          }
          if (disposed) {
            resolve(null);
            return;
          }
          const frameDigest = await sha256HexBytes(bytes);
          const result: SameFrameCaptureResult = {
            actionId: request.actionId,
            phase: request.phase,
            tick: request.tick,
            atMs: capturedAtMs,
            width: targetW,
            height: targetH,
            mimeType,
            bytes,
            frameDigest,
            source: "same_render_frame",
            nonBlackRatio,
            meanLuma,
          };
          options.onCaptured?.(result);
          resolve(result);
        } catch {
          resolve(null);
        }
      })();

      return true;
    },
    pause() {
      paused = true;
      cancelPending();
    },
    resume() {
      if (!disposed) paused = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      paused = true;
      cancelPending();
      if (stagingCanvas) {
        stagingCanvas.width = 0;
        stagingCanvas.height = 0;
        stagingCanvas = null;
        stagingCtx = null;
      }
    },
  };
}

const hudEvent = "pressmake:capture-clean-cover";
const maxCoverBytes = 2 * 1024 * 1024;

// Chrome can emit an extended WebP with an ICC profile even for the
// default sRGB canvas. Keep only its single encoded frame, without a second
// lossy encode. Unsupported containers never reach the private upload.
async function withoutColorProfile(blob: Blob): Promise<Blob | null> {
  if (blob.type !== "image/webp") return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(12) !== "VP8X") return blob;
  const view = new DataView(bytes.buffer);
  if (bytes.length < 46 || view.getUint32(16, true) !== 10 || bytes[20] !== 0x20 || tag(30) !== "ICCP") return null;
  const size = view.getUint32(34, true);
  const frame = 38 + size + (size & 1);
  if (frame + 8 > bytes.length || !["VP8 ", "VP8L"].includes(tag(frame))) return null;
  const payload = view.getUint32(frame + 4, true);
  if (frame + 8 + payload + (payload & 1) !== bytes.length) return null;
  view.setUint32(4, 4 + bytes.length - frame, true);
  return new Blob([bytes.subarray(0, 12), bytes.subarray(frame)], {type: blob.type});
}

/** Owned by one authenticated prelude. There is no public queue or opt-in flag. */
export function createPrivateCoverCapture(
  active: () => boolean,
  dispatch: (event: Event) => void,
) {
  let consumed = false;
  let cancelled = false;
  let resolveFrame: ((canvas: HTMLCanvasElement | null) => void) | null = null;
  let requestId = "";
  let attempts = 0;
  const notify = (suffix: string, hidden: boolean) =>
    dispatch(new CustomEvent(hudEvent + suffix, {detail: {requestId, active: hidden, hidden, hudHidden: hidden}}));

  function cancel() {
    cancelled = true;
    resolveFrame?.(null);
    resolveFrame = null;
  }

  function afterRenderFrame(canvas: HTMLCanvasElement | null): boolean {
    if (!resolveFrame) return false;
    const complete = resolveFrame;
    resolveFrame = null;
    try {
      if (cancelled || !active() || !canvas || !canvas.width || !canvas.height) throw new Error();
      notify(":ready", true);
      const copy = document.createElement("canvas");
      copy.width = 1280;
      copy.height = 720;
      const ctx = copy.getContext("2d", {alpha: false, willReadFrequently: true});
      if (!ctx) throw new Error();
      // Fill the landscape frame. Keep portrait gameplay intact over a softened
      // extension of this exact frame, without reading WebGL after the callback.
      const portrait = canvas.width < canvas.height;
      const scale = (portrait ? Math.min : Math.max)(copy.width / canvas.width, copy.height / canvas.height);
      const width = Math.round(canvas.width * scale), height = Math.round(canvas.height * scale);
      const x = Math.floor((copy.width - width) / 2), y = Math.floor((copy.height - height) / 2);
      if (portrait) {
        const crop = canvas.width * copy.height / copy.width;
        ctx.filter = "blur(28px) brightness(.65)";
        ctx.drawImage(canvas, 0, (canvas.height - crop) / 2, canvas.width, crop, -84, -84, 1448, 888);
        ctx.filter = "none";
      }
      ctx.drawImage(canvas, x, y, width, height);
      const pixels = ctx.getImageData(Math.max(0, x), Math.max(0, y),
        Math.min(copy.width, width), Math.min(copy.height, height)).data;
      const stats = computePixelLumaStats(pixels);
      if (stats.nonBlackRatio < 0.01 || stats.meanLuma < 0.005 ||
          !pixels.some((v, index) => index % 4 !== 3 && v !== pixels[index % 4])) throw new Error();
      complete(copy);
      return true;
    } catch {
      if (++attempts < 2 && !cancelled) resolveFrame = complete;
      else complete(null);
      return false;
    }
  }

  async function capture(id: string): Promise<Blob | null> {
    if (consumed || cancelled || !active()) return null;
    consumed = true;
    requestId = id;
    const timer = setTimeout(cancel, 2200);
    let copy: HTMLCanvasElement | null;
    try {
      notify("", true);
      if (cancelled) return null;
      copy = await new Promise(resolve => { resolveFrame = resolve; });
    } finally {
      clearTimeout(timer);
      try { notify("", false); } finally { notify(":restore", false); }
    }
    if (!copy || cancelled || !active()) return null;
    const blob = await new Promise<Blob | null>(resolve => copy.toBlob(resolve, "image/webp", 0.88));
    if (!blob || !blob.size || blob.size > maxCoverBytes) return null;
    const clean = await withoutColorProfile(blob);
    return !cancelled && active() ? clean : null;
  }
  function pause() {
    if (consumed) cancel();
  }
  return {capture, afterRenderFrame, cancel, pause};
}
