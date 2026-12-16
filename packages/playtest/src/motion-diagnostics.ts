/**
 * Optional author diagnostics only. These measurements have no acceptance
 * criteria and must stay out of character contracts and promotion evidence.
 * Frame numbers are zero-based input indices. Positions are in metres.
 */
type Point = readonly [number, number, number];
type Status = "ok" | "drift_detected" | "skipped";
export interface MotionDiagnostic {
  status: Status;
  quantity: string;
  unit: "m" | "tooth·rad";
  peak: number | null;
  peakFrame: number | null;
  rms: number | null;
  samples: number;
  note: string;
}

// Default tolerance only suppresses numerical noise. Authors choose the scale
// meaningful for their mechanism. Do not combine errors with different units.
function measurement(quantity: string, unit: MotionDiagnostic["unit"], tolerance = 1e-9) {
  let squares = 0, samples = 0, peak = 0, peakFrame = 0;
  return {
    record(frame: number, residual: number) {
      if (!Number.isFinite(residual)) return;
      const error = Math.abs(residual);
      if (!samples || error > peak) { peak = error; peakFrame = frame; }
      squares += error * error;
      samples++;
    },
    report(): MotionDiagnostic {
      if (!samples || !Number.isFinite(tolerance) || tolerance < 0) {
        return { quantity, unit, samples: 0, status: "skipped", peak: null, peakFrame: null, rms: null,
          note: "No comparable annotated samples or invalid tolerance." };
      }
      return { quantity, unit, samples, status: peak > tolerance ? "drift_detected" : "ok",
        peak, peakFrame, rms: Math.sqrt(squares / samples),
        note: `Peak absolute error ${peak > tolerance ? "exceeds" : "within"} author tolerance ${tolerance} ${unit}.` };
    },
  };
}

function valid(p?: Point): p is Point {
  return p?.length === 3 && p.every(Number.isFinite);
}
function distance(a: Point, b: Point) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
function dot(a: Point, b: Point) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export interface SupportSample {
  supported?: boolean;
  sole?: Point;
  /** World-space origin and orthonormal tangents fixed to the carrier. */
  surface?: { id: string; origin: Point; u: Point; v: Point };
}

export function diagnoseSupportDrift(frames: readonly SupportSample[], toleranceMeters?: number): MotionDiagnostic {
  const drift = measurement("tangential sole displacement", "m", toleranceMeters);
  let anchor: { id: string; u: number; v: number } | undefined;
  for (const [i, { supported, sole, surface }] of frames.entries()) {
    if (!supported || !valid(sole) || !surface?.id || !valid(surface.origin) || !valid(surface.u) || !valid(surface.v) ||
        Math.abs(dot(surface.u, surface.v)) > 1e-6 || Math.abs(dot(surface.u, surface.u) - 1) > 1e-6 ||
        Math.abs(dot(surface.v, surface.v) - 1) > 1e-6) {
      anchor = undefined;
      continue;
    }
    const { id, origin } = surface;
    const delta: Point = [sole[0] - origin[0], sole[1] - origin[1], sole[2] - origin[2]];
    const u = dot(delta, surface.u), v = dot(delta, surface.v);
    if (anchor?.id !== id) anchor = { id, u, v };
    else drift.record(i, Math.hypot(u - anchor.u, v - anchor.v));
  }
  return drift.report();
}

export function diagnoseLinkage(
  frames: readonly { pinA?: Point; pinB?: Point }[], nominalMeters?: number, toleranceMeters?: number,
): MotionDiagnostic {
  const length = measurement("pin spacing", "m", toleranceMeters);
  if (nominalMeters && nominalMeters > 0 && Number.isFinite(nominalMeters)) {
    frames.forEach(({ pinA, pinB }, i) => {
      if (valid(pinA) && valid(pinB)) length.record(i, distance(pinA, pinB) - nominalMeters);
    });
  }
  return length.report();
}

export interface GearSample {
  engaged?: boolean;
  /** Continuous unwrapped radians, positive around the same axis. */
  angles?: readonly [number, number];
  centers?: readonly [Point, Point];
  /** Mating contact positions measured independently in a common space. */
  contacts?: readonly [Point, Point];
}

// Surface the first drifting measurement with its own units and frame. Keep
// every component available so a phase error cannot hide a geometric one.
function summarize<T extends Record<string, MotionDiagnostic>>(checks: T) {
  const all = Object.values(checks);
  return { ...(all.find(r => r.status === "drift_detected") ?? all.find(r => r.status === "ok") ?? all[0]!), checks };
}

export function diagnoseExternalGears(frames: readonly GearSample[], options: {
  teeth?: readonly [number, number];
  phaseTolerance?: number;
  centerDistanceMeters?: number;
  toleranceMeters?: number;
} = {}) {
  const phase = measurement("external mesh phase", "tooth·rad", options.phaseTolerance);
  const spacing = measurement("gear center distance", "m", options.toleranceMeters);
  const contact = measurement("contact separation", "m", options.toleranceMeters);
  const { teeth, centerDistanceMeters } = options;
  let start: GearSample["angles"];
  if (teeth?.length === 2 && teeth.every(z => Number.isSafeInteger(z) && z > 0)) {
    for (const [i, { engaged, angles, centers, contacts }] of frames.entries()) {
      if (!engaged || angles?.length !== 2 || !angles.every(Number.isFinite)) {
        start = undefined;
        continue;
      }
      if (!start) start = angles;
      else phase.record(i, teeth[0] * (angles[0] - start[0]) + teeth[1] * (angles[1] - start[1]));
      if (centerDistanceMeters && centerDistanceMeters > 0 && valid(centers?.[0]) && valid(centers?.[1])) {
        spacing.record(i, distance(...centers) - centerDistanceMeters);
      }
      if (valid(contacts?.[0]) && valid(contacts?.[1])) contact.record(i, distance(...contacts));
    }
  }
  return summarize({ phase: phase.report(), centerDistance: spacing.report(), contact: contact.report() });
}

export interface ChainSample {
  /** One increasing unwrapped arc coordinate per pin, without repeating the first. */
  arcMeters?: readonly number[];
  loopMeters?: number;
  /** Alternative for rigid links: ordered pin positions, also without repeating the first. */
  pins?: readonly Point[];
}

export function diagnoseChain(frames: readonly ChainSample[], pitchMeters?: number, toleranceMeters?: number) {
  const pitch = measurement("adjacent pitch", "m", toleranceMeters);
  const seam = measurement("closing pitch", "m", toleranceMeters);
  if (pitchMeters && pitchMeters > 0 && Number.isFinite(pitchMeters)) {
    for (const [i, { arcMeters, loopMeters, pins }] of frames.entries()) {
      if (arcMeters && arcMeters.length >= 3 && arcMeters.every(Number.isFinite)) {
        for (let j = 1; j < arcMeters.length; j++) pitch.record(i, arcMeters[j]! - arcMeters[j - 1]! - pitchMeters);
        if (loopMeters && loopMeters > 0) seam.record(i, loopMeters - (arcMeters.at(-1)! - arcMeters[0]!) - pitchMeters);
      } else if (pins && pins.length >= 3 && pins.every(valid)) {
        for (let j = 1; j < pins.length; j++) pitch.record(i, distance(pins[j]!, pins[j - 1]!) - pitchMeters);
        seam.record(i, distance(pins.at(-1)!, pins[0]!) - pitchMeters);
      }
    }
  }
  return summarize({ pitch: pitch.report(), seam: seam.report() });
}
