export interface AnchorPoint { x: number; y: number }
export interface AnchorFrame2D extends AnchorPoint {
  rotation?: number;
  scaleX?: number;
  scaleY?: number;
  pivot?: AnchorPoint;
}

function transform(frame: AnchorFrame2D, local: AnchorPoint): AnchorPoint {
  const x = (local.x - (frame.pivot?.x ?? 0)) * (frame.scaleX ?? 1);
  const y = (local.y - (frame.pivot?.y ?? 0)) * (frame.scaleY ?? 1);
  const c = Math.cos(frame.rotation ?? 0), s = Math.sin(frame.rotation ?? 0);
  return { x: frame.x + c * x - s * y, y: frame.y + s * x + c * y };
}

/** Map local pixels through pivot, signed scale and rotation. Supply ancestor
 * layers nearest first. An empty list preserves parent-space coordinates. */
export function anchorPoint2D(frame: AnchorFrame2D, local: AnchorPoint, parents: readonly AnchorFrame2D[] = []) {
  let point = transform(frame, local);
  for (const layer of parents) point = transform(layer, point);
  return point;
}

/** Move only this frame to meet a socket in the common outer space, even if
 * the two sprites live under independently mirrored or animated layers. */
export function pinAnchor2D(
  frame: AnchorFrame2D, local: AnchorPoint, target: AnchorPoint, parents: readonly AnchorFrame2D[] = [],
) {
  let tx = target.x, ty = target.y;
  for (let i = parents.length - 1; i >= 0; i--) {
    const layer = parents[i]!, dx = tx - layer.x, dy = ty - layer.y;
    const c = Math.cos(layer.rotation ?? 0), s = Math.sin(layer.rotation ?? 0);
    const sx = layer.scaleX ?? 1, sy = layer.scaleY ?? 1;
    if (!sx || !sy || !Number.isFinite(sx) || !Number.isFinite(sy)) return false;
    tx = (c * dx + s * dy) / sx + (layer.pivot?.x ?? 0);
    ty = (c * dy - s * dx) / sy + (layer.pivot?.y ?? 0);
  }
  const origin = transform(frame, local);
  const x = frame.x + (tx - origin.x), y = frame.y + (ty - origin.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  frame.x = x;
  frame.y = y;
  return true;
}

export interface MotionMarker {
  readonly at: number;
  readonly name: string;
}

/**
 * Engine-independent simulation clock, in seconds. Sample the exact pose at each
 * marker before delivering it, then the final pose. No wall clock or audio ownership.
 * Reset invalidates pending callbacks and allows a fresh zero marker.
 */
export function createMotionTimeline<M extends MotionMarker>(options: {
  duration: number;
  markers: readonly M[];
  loop?: boolean;
  sample: (phase: number, cycle: number) => void;
  fire: (marker: M, cycle: number, elapsed: number) => void;
}) {
  const { duration, sample, fire, loop } = options;
  if (!Number.isFinite(duration) || duration <= 0) throw new RangeError("Expected a positive duration");
  const markers = [...options.markers].sort((a, b) => a.at - b.at);
  if (markers.some(m => !(m.at >= 0 && m.at <= 1))) throw new RangeError("Expected normalized markers");
  let elapsed = 0, correction = 0, next = 0, cycle = 0, generation = 0, advancing = false;
  function reset() {
    generation++;
    elapsed = correction = next = cycle = 0;
  }
  function advance(dt: number) {
    if (advancing || dt < 0 || !Number.isFinite(dt) || (!loop && elapsed >= duration)) return;
    // Compensate repeated fractional steps. A marker at 0.1 s must fire on
    // step six at 60 Hz, even after thousands of cycles.
    const step = dt - correction;
    const sum = elapsed + step;
    const total = loop ? sum : Math.min(duration, sum);
    const nearest = Math.round(total / duration);
    if (!Number.isSafeInteger(nearest)) throw new RangeError("Timeline precision exhausted");
    const tolerance = 4 * Number.EPSILON * total;
    const boundary = nearest * duration;
    const atBoundary = Math.abs(total - boundary) <= tolerance;
    correction = (sum - elapsed) - step;
    const stamp = generation;
    advancing = true;
    try {
      while (markers.length && next < markers.length) {
        const marker = markers[next]!;
        const time = (cycle + marker.at) * duration;
        if (time > total + tolerance) break;
        next++;
        elapsed = time;
        sample(marker.at, cycle);
        if (stamp !== generation) return;
        fire(marker, cycle, time);
        if (stamp !== generation) return;
        if (next === markers.length && loop) { cycle++; next = 0; }
      }
      elapsed = total;
      const phase = atBoundary ? nearest : total / duration;
      const completed = loop ? Math.floor(phase) : 0;
      sample(phase - completed, completed);
    } finally { advancing = false; }
  }
  return { advance, reset, get elapsed() { return elapsed; } };
}
