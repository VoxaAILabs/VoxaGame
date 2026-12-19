// macOS Electron 45: an emulated touch ACK on an OSR widget can fault in
// Chromium's gesture router before the dispatch promise resolves. Choose the
// compositor at construction, including for sessions that can change viewport.
// Both paths stay hidden, sandboxed and hardware accelerated.
export function needsHiddenTouchSurface(
  viewport: { hasTouch: boolean; isMobile: boolean },
  canChangeViewport = false,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "darwin" && (viewport.hasTouch || viewport.isMobile || canChangeViewport);
}

// A window without OSR emits no paint events. Wait for the current document
// to submit a new frame, then read its compositor surface, never a cached frame.
export async function captureTouchSurface(
  send: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<Buffer> {
  const ready = await send("Runtime.evaluate", {
    expression: "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
    awaitPromise: true,
    returnByValue: true,
  }) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  if (ready.exceptionDetails || ready.result?.value !== true) throw new Error("Touch surface did not present a frame");
  const shot = await send("Page.captureScreenshot", { format: "png", fromSurface: true }) as { data?: string };
  if (!shot.data) throw new Error("Empty touch surface");
  return Buffer.from(shot.data, "base64");
}


// CDP Page.captureScreenshot changes visibility on a hidden macOS widget and
// throttles subsequent animation frames. Capture without changing visibility.
// NativeImage contains physical pixels on Retina displays.
export async function hiddenSurfaceShot(
  contents: Pick<Electron.WebContents, "capturePage">,
  viewport: { width: number; height: number; dpr?: number },
): Promise<{ data: string }> {
  const frame = await contents.capturePage(undefined, { stayHidden: true });
  if (frame.isEmpty()) throw new Error("Empty hidden compositor frame");
  const { width, height } = frame.getSize();
  const targetWidth = viewport.width * (viewport.dpr ?? 1);
  const targetHeight = viewport.height * (viewport.dpr ?? 1);
  if (width * viewport.height !== height * viewport.width) throw new Error("Unexpected hidden viewport dimensions");
  const image = width > targetWidth
    ? frame.resize({ width: targetWidth, height: targetHeight, quality: "best" }) : frame;
  return { data: image.toPNG().toString("base64") };
}
