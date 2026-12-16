/** All inputs are logical CSS dimensions or linear scale factors, never a previously budgeted DPR. */
export interface ResolutionBudgetInput {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly devicePixelRatio: number;
  readonly maxDpr: number;
  readonly internalScale: number;
  /** Optional area of the main scene only, excluding MSAA, shadows and auxiliary targets. */
  readonly maxScenePixels?: number | undefined;
  /** Minimum DPR before applying internalScale (default 0.5). */
  readonly minDpr?: number;
  /** Set only for a separate scene target. The final canvas keeps this scale (normally 1). */
  readonly outputScale?: number;
}

export interface ResolutionBudget {
  readonly cssWidth: number;
  readonly cssHeight: number;
  /** Device/user/tier DPR before applying either the scene scale or the area cap. */
  readonly dpr: number;
  readonly internalScale: number;
  /** Scene pixels per CSS pixel along one axis, before rounding. */
  readonly effectiveScale: number;
  /** Effective scene scale relative to dpr, for comparison with the authored renderScale. */
  readonly renderScale: number;
  readonly maxScenePixels: number | null;
  readonly budgetClamped: boolean;
  readonly softLimitExceeded: boolean;
  /** Pass these three values together to renderer.setDrawingBufferSize, without further scaling. */
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly outputDpr: number;
  readonly drawingBufferWidth: number;
  readonly drawingBufferHeight: number;
  readonly drawingBufferPixels: number;
  /** Physical dimensions of the main target (the drawing buffer for direct rendering). */
  readonly sceneWidth: number;
  readonly sceneHeight: number;
  readonly scenePixels: number;
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function pixels(value: number): number {
  return Math.max(1, Math.floor(value));
}

/**
 * Resolve once from the unscaled viewport. Standalone authors can use the
 * output triple for direct rendering, or outputScale: 1 and sceneWidth/Height
 * for a separate physical-pixel target. Never feed effectiveScale back as dpr.
 */
export function resolveResolutionBudget(input: ResolutionBudgetInput): ResolutionBudget {
  const cssWidth = pixels(positive(input.cssWidth, 1));
  const cssHeight = pixels(positive(input.cssHeight, 1));
  const minDpr = positive(input.minDpr, 0.5);
  const dpr = Math.max(minDpr, Math.min(positive(input.devicePixelRatio, 1), positive(input.maxDpr, 2)));
  const internalScale = positive(input.internalScale, 1);
  const maxScenePixels = positive(input.maxScenePixels, 0) || null;
  const requested = dpr * internalScale;
  const limit = maxScenePixels === null ? Infinity : Math.sqrt(maxScenePixels / (cssWidth * cssHeight));
  const budgetClamped = limit < requested;
  const effectiveScale = Math.max(minDpr * internalScale, Math.min(requested, limit));

  // Preserve the unbudgeted pipeline's logical-size rounding before DPR.
  // With a budget, round once in physical pixels after enforcing the area.
  const separate = input.outputScale !== undefined;
  const scale = separate ? positive(input.outputScale, 1) : maxScenePixels === null ? internalScale : 1;
  let outputWidth = pixels(cssWidth * scale);
  let outputHeight = pixels(cssHeight * scale);
  let outputDpr = separate || maxScenePixels === null ? dpr : effectiveScale;
  const drawingBufferWidth = pixels(outputWidth * outputDpr);
  const drawingBufferHeight = pixels(outputHeight * outputDpr);
  if (outputWidth * outputDpr < 1 || outputHeight * outputDpr < 1) {
    // Three floors both edges. Even a one-CSS-pixel viewport needs a nonempty buffer.
    outputWidth = drawingBufferWidth;
    outputHeight = drawingBufferHeight;
    outputDpr = 1;
  }
  const sceneEdge = (edge: number) => maxScenePixels === null
    ? pixels(pixels(edge * internalScale) * dpr)
    : pixels(edge * effectiveScale);
  const sceneWidth = separate ? sceneEdge(cssWidth) : drawingBufferWidth;
  const sceneHeight = separate ? sceneEdge(cssHeight) : drawingBufferHeight;
  const scenePixels = sceneWidth * sceneHeight;
  return {
    cssWidth, cssHeight, dpr, internalScale, effectiveScale,
    renderScale: budgetClamped ? effectiveScale / dpr : internalScale,
    maxScenePixels, budgetClamped,
    softLimitExceeded: maxScenePixels !== null && scenePixels > maxScenePixels,
    outputWidth, outputHeight, outputDpr,
    drawingBufferWidth, drawingBufferHeight, drawingBufferPixels: drawingBufferWidth * drawingBufferHeight,
    sceneWidth, sceneHeight, scenePixels,
  };
}
