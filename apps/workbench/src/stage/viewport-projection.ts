import type { SingleStageController } from "../stage-controller.js";
import type { PreviewSessionInfo, ProjectedStageObject, StageProjectionSnapshot } from "../types.js";

type Viewport = StageProjectionSnapshot["viewport"];

function sameViewport(a: Viewport, b: Viewport): boolean {
  return a.cssWidth === b.cssWidth && a.cssHeight === b.cssHeight && a.dpr === b.dpr;
}

function sameBounds(a: ProjectedStageObject, b: ProjectedStageObject | undefined): boolean {
  const left = a.screenBounds, right = b?.screenBounds;
  return a.objectId === b?.objectId && left?.x === right?.x && left?.y === right?.y &&
    left?.w === right?.w && left?.h === right?.h;
}

function sameGeometry(a: StageProjectionSnapshot, b: StageProjectionSnapshot): boolean {
  if (!sameViewport(a.viewport, b.viewport) || a.selectedObjectId !== b.selectedObjectId) return false;
  if (a.selectedObjectId) {
    const selected = a.objects.find(o => o.objectId === a.selectedObjectId);
    return !!selected && sameBounds(selected, b.objects.find(o => o.objectId === a.selectedObjectId));
  }
  // Before a pick, any visible object can be the next target.
  return a.objects.length === b.objects.length && a.objects.every((o, i) => sameBounds(o, b.objects[i]));
}

// Some previews publish a new viewport before the camera settles, then suppress
// further updates while the simulation tick is unchanged. Only request snapshots;
// the existing bridge listeners own selection and rendering.
export function createViewportProjectionSync(
  stage: SingleStageController,
  canRefresh: (preview: PreviewSessionInfo) => boolean,
) {
  const quietMs = 100; // Allow the normal 80 ms bridge stream to supply the next sample.
  let previous: StageProjectionSnapshot | undefined;
  let frame: number | null = null;
  let lastArrival = -Infinity;
  let nextRequest = 0;
  let awaitingReply = false;

  function reset() {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    previous = undefined;
    lastArrival = -Infinity;
    nextRequest = 0;
    awaitingReply = false;
  }

  function resize() {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    const preview = stage.getCurrentPreview();
    if (!preview || stage.getBridgeMode() !== "connected" || !canRefresh(preview)) return;
    const mount = stage.getMountGeneration();
    const start = performance.now();
    let lastRequest = -Infinity;
    let last = stage.getLastProjection();
    let stableSince = 0;
    let samples = 0;

    const step = () => {
      frame = null;
      const now = performance.now();
      if (now - start >= 1000 || stage.getMountGeneration() !== mount || stage.getCurrentPreview() !== preview ||
          stage.getBridgeMode() !== "connected" || !canRefresh(preview)) return;

      const current = stage.getLastProjection();
      // Re-reading the cached snapshot on another animation frame is not evidence of stability.
      if (current && current !== last) {
        if (!samples || !last || !sameGeometry(last, current)) {
          stableSince = now;
          samples = 1;
        } else if (++samples >= 3 && now - stableSince >= quietMs) {
          return;
        }
        last = current;
      }
      // Track the initial movement every frame, then sample more sparsely as it slows.
      if (now >= nextRequest && (now - start < quietMs || now - lastRequest >= 32)) {
        lastRequest = now;
        awaitingReply = true;
        nextRequest = now + quietMs;
        void stage.bridge.requestProjection();
      }
      frame = window.requestAnimationFrame(step);
    };
    frame = window.requestAnimationFrame(step);
  }

  function onProjection(projection: StageProjectionSnapshot, now: number) {
    const changed = previous && !sameViewport(previous.viewport, projection.viewport);
    // A burst of viewport changes at one tick is not a running projection stream.
    const streaming = !awaitingReply && now - lastArrival <= quietMs && (!changed || previous?.tick !== projection.tick);
    nextRequest = streaming ? now + quietMs : now;
    lastArrival = now;
    awaitingReply = false;
    previous = projection;
    if (changed && frame === null) resize();
  }

  return { resize, onProjection, reset };
}
