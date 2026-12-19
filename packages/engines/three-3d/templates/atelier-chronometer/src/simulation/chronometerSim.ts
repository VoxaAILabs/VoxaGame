import { COMB_TINE_COUNT, DRUM_PIN_COUNT } from "../horology/musicalCarillon.ts";
import type {
  CalibrationTrialDef,
  ClutchId,
  HarmonyDetent,
  MelodyPresetId,
  MicrometerStep,
  PlayMode,
  SimCallbacks,
  SimulationState,
  TempoDetent,
  TourbillonDetent,
  Tuning,
} from "../types.ts";

export const FIXED_DT = 1 / 60;
const MAX_EVENTS = 28;

export const TEMPO_RATIOS: readonly number[] = [1.0, 1.5, 2.0];
export const HARMONY_RATIOS: readonly number[] = [1.0, 1.5, -1.0];
export const TOURBILLON_DIRS: readonly number[] = [1, -1];
export const MICROMETER_FACTORS: Record<MicrometerStep, number> = {
  [-1]: 0.84,
  [0]: 1.0,
  [1]: 1.18,
};

/** 4 Curated Masterpiece 16-Step Drum Pin Patterns (each maps cleanly onto the 128-tine comb!). */
export const MELODY_PRESETS: Record<MelodyPresetId, readonly boolean[]> = {
  // Baroque Fugue — crisp contrapuntal Swiss carillon cadence
  baroque: [
    true, false, true, false, true, true, false, true,
    true, false, true, true, false, true, false, true,
  ],
  // Minimalist Pentatonic — spacious nocturnal crystalline motif
  pentatonic: [
    true, false, false, true, false, true, false, false,
    true, false, true, false, false, true, false, false,
  ],
  // Celestial Waltz — lilting 3-feel ornate chime phrase
  waltz: [
    true, false, true, true, false, false, true, false,
    true, true, false, true, false, false, true, false,
  ],
  // Free Compose — open sparse starter beat ready for player customization
  free: [
    true, false, false, false, true, false, false, false,
    true, false, false, false, true, false, false, false,
  ],
};

/** Maps each of the 16 rotary drum pins to a rich harmonic steel tine index on the 128-tine comb. */
export const DRUM_PIN_TO_TINE: readonly number[] = [
  14, 22, 30, 38, 44, 52, 58, 66,
  74, 80, 88, 94, 102, 108, 114, 120,
];

/** 4 Master Calibration Trials — true mechanical synchronization challenges (zero empty-hole filler!). */
export const CALIBRATION_TRIALS: readonly CalibrationTrialDef[] = [
  {
    index: 0,
    roman: "I",
    id: "golden-fifth",
    targetTempo: 1, // 3:2 Golden Fifth
    targetHarmony: null,
    targetTourbillon: null,
    targetMicrometer: null,
    minTension: 0.62,
    minActivePins: 0,
    requireCombPluck: false,
  },
  {
    index: 1,
    roman: "II",
    id: "retrograde-tourbillon",
    targetTempo: null,
    targetHarmony: null,
    targetTourbillon: 1, // Retrograde CCW
    targetMicrometer: 0, // Calibrated center
    minTension: 0.50,
    minActivePins: 0,
    requireCombPluck: false,
  },
  {
    index: 2,
    roman: "III",
    id: "counterpoint-carillon",
    targetTempo: null,
    targetHarmony: 1, // Syncopated 3:2
    targetTourbillon: null,
    targetMicrometer: null,
    minTension: 0.45,
    minActivePins: 8,
    requireCombPluck: true,
  },
  {
    index: 3,
    roman: "IV",
    id: "grand-resonance",
    targetTempo: 2, // 2:1 Allegro Octave
    targetHarmony: 2, // Retrograde -1x
    targetTourbillon: 1, // Retrograde CCW
    targetMicrometer: 1, // +1 Fast Resonance Trim
    minTension: 0.72,
    minActivePins: 6,
    requireCombPluck: false,
  },
];

export function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

function pushEvent(state: SimulationState, ev: string): void {
  state.events.push(ev);
  if (state.events.length > MAX_EVENTS) {
    state.events.splice(0, state.events.length - MAX_EVENTS);
  }
}

export function getActiveTrial(state: SimulationState): CalibrationTrialDef {
  return CALIBRATION_TRIALS[clamp(state.trialIndex, 0, CALIBRATION_TRIALS.length - 1)]!;
}

export function applyMelodyPreset(state: SimulationState, preset: MelodyPresetId): void {
  state.melodyPreset = preset;
  const pattern = MELODY_PRESETS[preset];
  for (let i = 0; i < DRUM_PIN_COUNT; i++) {
    state.drumPins[i] = pattern[i] ?? false;
  }
  pushEvent(state, `melody:${preset}`);
}

export function createInitialSimulation(seed = 42, sceneId = "main"): SimulationState {
  const initialPins = [...MELODY_PRESETS.baroque];
  return {
    phase: "menu",
    mode: "perform",
    seed,
    sceneId,
    tick: 0,
    score: 0,
    driveRunning: true,
    paceMultiplier: 1.0,
    masterPhase: 0,
    driveVelocity: 1.0,
    springTension: 0.56,
    ratioTrainPhase: 0,
    harmonicDrumPhase: 0,
    tourbillonPhase: 0,
    crankPhase: 0.65,
    pendulumAngle: 0,
    pendulumVel: 0,
    balancePhase: 0,
    tempoDetent: 0,
    harmonyDetent: 0,
    tourbillonDetent: 0,
    micrometer: 0,
    tempoAnim: 0,
    harmonyAnim: 0,
    tourbillonAnim: 0,
    micrometerAnim: 0,
    melodyPreset: "baroque",
    drumPins: initialPins,
    drumPinAnim: initialPins.map((v) => (v ? 1 : 0)),
    tineDeflect: new Float32Array(COMB_TINE_COUNT),
    tineVel: new Float32Array(COMB_TINE_COUNT),
    tineFlash: new Float32Array(COMB_TINE_COUNT),
    combSweepAngleDeg: -59,
    totalCombPlucks: 0,
    totalClutchShifts: 0,
    totalDrumPinToggles: 0,
    totalWindDragEvents: 0,
    trialIndex: 0,
    completedTrials: 0,
    resonanceCharge: 0,
    climaxActive: false,
    climaxTimer: 0,
    climaxArpeggioIndex: 0,
    trialCombPlucked: false,
    allTrialsComplete: false,
    events: ["init"],
  };
}

export function setPlayMode(state: SimulationState, mode: PlayMode, trialIndex = 0): void {
  state.mode = mode;
  state.resonanceCharge = 0;
  state.climaxActive = false;
  state.climaxTimer = 0;
  state.trialCombPlucked = false;
  if (mode === "calibrate") {
    state.trialIndex = clamp(trialIndex, 0, CALIBRATION_TRIALS.length - 1);
    // For Trial II, start micrometer slightly off-trim so player gets to calibrate it cleanly!
    if (state.trialIndex === 1 && state.micrometer === 0) {
      state.micrometer = -1;
    }
    pushEvent(state, `mode:calibrate:trial-${state.trialIndex + 1}`);
  } else {
    pushEvent(state, "mode:perform");
  }
}

export function advanceTrial(state: SimulationState): void {
  if (state.trialIndex + 1 < CALIBRATION_TRIALS.length) {
    setPlayMode(state, "calibrate", state.trialIndex + 1);
  } else {
    state.allTrialsComplete = true;
    setPlayMode(state, "perform", 0);
  }
}

export function shiftClutch(
  state: SimulationState,
  id: ClutchId,
  callbacks: SimCallbacks,
): number {
  let nextDetent = 0;
  if (id === "tempo") {
    state.tempoDetent = ((state.tempoDetent + 1) % 3) as TempoDetent;
    nextDetent = state.tempoDetent;
  } else if (id === "harmony") {
    state.harmonyDetent = ((state.harmonyDetent + 1) % 3) as HarmonyDetent;
    nextDetent = state.harmonyDetent;
  } else {
    state.tourbillonDetent = ((state.tourbillonDetent + 1) % 2) as TourbillonDetent;
    nextDetent = state.tourbillonDetent;
  }
  state.totalClutchShifts++;
  state.score += 45;
  // Tactile mechanical impulse shakes the far-left counterweight pendulum slightly!
  state.pendulumVel += (id === "tourbillon" ? -0.18 : 0.14);
  pushEvent(state, `clutch:${id}:${nextDetent}`);
  callbacks.onClutchShift?.(id, nextDetent);
  return nextDetent;
}

export function stepMicrometer(
  state: SimulationState,
  callbacks: SimCallbacks,
): MicrometerStep {
  const order: readonly MicrometerStep[] = [-1, 0, 1];
  const idx = order.indexOf(state.micrometer);
  state.micrometer = order[(idx + 1) % order.length]!;
  state.score += 30;
  pushEvent(state, `micrometer:${state.micrometer}`);
  callbacks.onMicrometerClick?.(state.micrometer);
  return state.micrometer;
}

export function toggleDrumPin(
  state: SimulationState,
  pinIndex: number,
  callbacks: SimCallbacks,
): boolean {
  if (pinIndex < 0 || pinIndex >= DRUM_PIN_COUNT) return false;
  const next = !state.drumPins[pinIndex];
  state.drumPins[pinIndex] = next;
  state.totalDrumPinToggles++;
  state.score += 25;
  if (next) {
    // Immediately audition the corresponding comb tine when enabling a pin!
    const tine = DRUM_PIN_TO_TINE[pinIndex] ?? 64;
    pluckCombTine(state, tine, 0.85, true, callbacks);
  }
  pushEvent(state, `drum-pin:${pinIndex}:${next ? "on" : "off"}`);
  callbacks.onDrumPinToggle?.(pinIndex, next);
  return next;
}

export function pluckCombTine(
  state: SimulationState,
  tineIndex: number,
  strength: number,
  fromUser: boolean,
  callbacks: SimCallbacks,
): void {
  const idx = clamp(Math.round(tineIndex), 0, COMB_TINE_COUNT - 1);
  // Real cantilever downward pluck deflection + spring velocity
  state.tineDeflect[idx] = clamp((state.tineDeflect[idx] ?? 0) + 0.88 * strength, -1.25, 1.25);
  state.tineVel[idx] = (state.tineVel[idx] ?? 0) - 9.5 * strength;
  state.tineFlash[idx] = Math.max(state.tineFlash[idx] ?? 0, clamp(strength, 0.25, 1.0));

  // Subtle sympathetic micro-vibration in adjacent tines
  if (idx > 0) {
    state.tineDeflect[idx - 1] = clamp((state.tineDeflect[idx - 1] ?? 0) + 0.24 * strength, -1.0, 1.0);
    state.tineFlash[idx - 1] = Math.max(state.tineFlash[idx - 1] ?? 0, 0.28 * strength);
  }
  if (idx + 1 < COMB_TINE_COUNT) {
    state.tineDeflect[idx + 1] = clamp((state.tineDeflect[idx + 1] ?? 0) + 0.24 * strength, -1.0, 1.0);
    state.tineFlash[idx + 1] = Math.max(state.tineFlash[idx + 1] ?? 0, 0.28 * strength);
  }

  if (fromUser) {
    state.totalCombPlucks++;
    state.trialCombPlucked = true;
    state.score += 15;
    pushEvent(state, `comb:pluck:${idx}`);
  }
  callbacks.onCombPluck?.(idx, strength, fromUser);
}

export function applyManualWindDelta(
  state: SimulationState,
  deltaRad: number,
  rate: number,
  callbacks: SimCallbacks,
): void {
  state.masterPhase += deltaRad;
  state.driveVelocity = clamp(state.driveVelocity * 0.45 + rate * 0.55, -5.5, 5.5);
  const absDelta = Math.abs(deltaRad);
  if (deltaRad >= 0) {
    state.springTension = clamp(state.springTension + absDelta * 0.14, 0.05, 1.0);
  } else {
    state.springTension = clamp(state.springTension - absDelta * 0.08, 0.05, 1.0);
  }
  state.pendulumVel += clamp(deltaRad * 0.14, -0.06, 0.06);
  state.totalWindDragEvents++;
  if (absDelta > 0.025) {
    callbacks.onWindRatchet?.(clamp(absDelta * 7, 0.35, 1.0), deltaRad >= 0 ? 1 : -1);
  }
}

export interface StepInput {
  readonly windInput: number;
  readonly holdingWind: boolean;
  readonly manualDelta: number;
}

export function evaluateTrialConditions(state: SimulationState): {
  met: boolean;
  progress: number;
  activePins: number;
} {
  const trial = getActiveTrial(state);
  let checks = 0;
  let passed = 0;

  if (trial.targetTempo !== null) {
    checks++;
    if (state.tempoDetent === trial.targetTempo) passed++;
  }
  if (trial.targetHarmony !== null) {
    checks++;
    if (state.harmonyDetent === trial.targetHarmony) passed++;
  }
  if (trial.targetTourbillon !== null) {
    checks++;
    if (state.tourbillonDetent === trial.targetTourbillon) passed++;
  }
  if (trial.targetMicrometer !== null) {
    checks++;
    if (state.micrometer === trial.targetMicrometer) passed++;
  }
  if (trial.minTension > 0) {
    checks++;
    if (state.springTension >= trial.minTension) passed++;
  }
  const activePins = state.drumPins.reduce((acc, v) => acc + (v ? 1 : 0), 0);
  if (trial.minActivePins > 0) {
    checks++;
    if (activePins >= trial.minActivePins) passed++;
  }
  if (trial.requireCombPluck) {
    checks++;
    if (state.trialCombPlucked) passed++;
  }

  return {
    met: checks > 0 && passed === checks,
    progress: checks > 0 ? passed / checks : 0,
    activePins,
  };
}

export function stepSimulation(
  state: SimulationState,
  dt: number,
  tuning: Tuning,
  input: StepInput,
  callbacks: SimCallbacks,
): void {
  state.tick++;

  const torqueGain = clamp(tuning.windingTorque, 0.5, 2.0);
  const paceGain = clamp(tuning.mechanismPace, 0.25, 2.0) * state.paceMultiplier;
  const microFactor = MICROMETER_FACTORS[state.micrometer];
  const tempoRatio = TEMPO_RATIOS[state.tempoDetent]!;
  const harmonyRatio = HARMONY_RATIOS[state.harmonyDetent]!;
  const tourbDir = TOURBILLON_DIRS[state.tourbillonDetent]!;

  // 1. Flywheel drive velocity & mainspring tension dynamics
  const baseCruise = state.driveRunning ? paceGain * (0.68 + state.springTension * 0.52) : 0;
  const targetVel = baseCruise + input.windInput * 2.4 * torqueGain;
  if (!input.holdingWind) {
    const damp = Math.abs(state.driveVelocity) > Math.abs(targetVel) ? 3.2 : 2.6;
    state.driveVelocity += (targetVel - state.driveVelocity) * (1 - Math.exp(-dt * damp));
    if (Math.abs(state.driveVelocity) < 0.001 && targetVel === 0) state.driveVelocity = 0;
  }

  const prevMaster = state.masterPhase;
  const deltaMaster = state.driveVelocity * dt + input.manualDelta;
  state.masterPhase += deltaMaster;

  // Mainspring tension gently recharges on positive wind input and drifts slowly toward comfortable 0.52 cruise
  if (input.windInput > 0.05) {
    state.springTension = clamp(state.springTension + input.windInput * dt * 0.34 * torqueGain, 0.05, 1.0);
    if (state.tick % 6 === 0) {
      callbacks.onWindRatchet?.(clamp(Math.abs(input.windInput), 0.4, 1.0), 1);
    }
  } else if (input.windInput < -0.05) {
    state.springTension = clamp(state.springTension + input.windInput * dt * 0.22 * torqueGain, 0.05, 1.0);
    if (state.tick % 6 === 0) {
      callbacks.onWindRatchet?.(clamp(Math.abs(input.windInput), 0.4, 1.0), -1);
    }
  } else if (!input.holdingWind && state.driveRunning) {
    // Gentle drift toward sustainable idle tension 0.54 (so players can surge past 0.75 by winding!)
    state.springTension += (0.54 - state.springTension) * (1 - Math.exp(-dt * 0.085));
  }

  // 2. Smoothly integrate downstream clutch-coupled phases (zero snap discontinuity when shifting clutches!)
  const ratioDelta = deltaMaster * tempoRatio;
  const prevDrum = state.harmonicDrumPhase;
  const harmonyDelta = deltaMaster * tempoRatio * harmonyRatio * 0.65;
  const tourbDelta = deltaMaster * tempoRatio * microFactor * tourbDir * 1.15;

  state.ratioTrainPhase += ratioDelta;
  state.harmonicDrumPhase += harmonyDelta;
  state.tourbillonPhase += tourbDelta;
  state.crankPhase += ratioDelta * 1.35 * tourbDir;

  // 3. Balance wheel oscillation & authentic Swiss lever escapement tick/tock
  const prevHalfCycle = Math.floor(state.balancePhase / Math.PI);
  state.balancePhase += Math.abs(deltaMaster) * 7.6 * microFactor * (0.8 + tempoRatio * 0.28);
  const nextHalfCycle = Math.floor(state.balancePhase / Math.PI);
  if (nextHalfCycle !== prevHalfCycle && Math.abs(state.driveVelocity) > 0.08) {
    callbacks.onEscapementTick?.(nextHalfCycle % 2 === 0, Math.abs(state.driveVelocity) * tempoRatio);
  }

  // 4. Damped articulated counterweight pendulum (sub-stepped for silky stability)
  const subSteps = 3;
  const subDt = dt / subSteps;
  const driveKick =
    0.22 * Math.sin(state.masterPhase * 2.75) * Math.min(Math.abs(state.driveVelocity), 1.8) +
    (state.masterPhase - prevMaster) * 0.28;
  for (let s = 0; s < subSteps; s++) {
    state.pendulumVel += subDt * (-8.2 * Math.sin(state.pendulumAngle) - 1.35 * state.pendulumVel + driveKick);
    state.pendulumAngle = clamp(state.pendulumAngle + state.pendulumVel * subDt, -0.58, 0.58);
  }

  // 5. Smooth physical interpolation of clutch levers, micrometer, and 16 drum pins
  const mechLerp = 1 - Math.exp(-dt * 14);
  state.tempoAnim += (state.tempoDetent - state.tempoAnim) * mechLerp;
  state.harmonyAnim += (state.harmonyDetent - state.harmonyAnim) * mechLerp;
  state.tourbillonAnim += (state.tourbillonDetent - state.tourbillonAnim) * mechLerp;
  state.micrometerAnim += (state.micrometer - state.micrometerAnim) * mechLerp;
  for (let i = 0; i < DRUM_PIN_COUNT; i++) {
    const target = state.drumPins[i] ? 1 : 0;
    state.drumPinAnim[i] = (state.drumPinAnim[i] ?? 0) + (target - (state.drumPinAnim[i] ?? 0)) * mechLerp;
  }

  // 6. Sweeping harmonic stylus arm + 16-pin rotary drum triggering the 128-tine comb!
  const sweepNorm = 0.5 * (1 - Math.cos(state.harmonicDrumPhase * 0.55));
  state.combSweepAngleDeg = -59 + sweepNorm * 130;

  // Detect rotary drum passing each 1/16th step to fire active brass pins onto the steel comb!
  const prevStep = Math.floor((prevDrum / (Math.PI * 2)) * DRUM_PIN_COUNT);
  const currStep = Math.floor((state.harmonicDrumPhase / (Math.PI * 2)) * DRUM_PIN_COUNT);
  if (currStep !== prevStep && Math.abs(harmonyDelta) > 0.0001) {
    const stepIdx = ((currStep % DRUM_PIN_COUNT) + DRUM_PIN_COUNT) % DRUM_PIN_COUNT;
    if (state.drumPins[stepIdx]) {
      const tineIdx = DRUM_PIN_TO_TINE[stepIdx]!;
      pluckCombTine(state, tineIdx, 0.72, false, callbacks);
    }
  }

  // Gentle physical stylus brush deflection on the tine directly beneath the moving stylus arm
  const stylusTine = clamp(Math.round(sweepNorm * (COMB_TINE_COUNT - 1)), 0, COMB_TINE_COUNT - 1);
  if (Math.abs(harmonyDelta) > 0.0005 && (state.tineDeflect[stylusTine] ?? 0) < 0.25) {
    state.tineDeflect[stylusTine] = Math.max(state.tineDeflect[stylusTine] ?? 0, 0.22);
  }

  // 7. 128-Tine spring-damper vibration physics (crisp metallic steel cantilever resonance!)
  const flashDecay = Math.exp(-dt * 4.2);
  for (let i = 0; i < COMB_TINE_COUNT; i++) {
    let d = state.tineDeflect[i] ?? 0;
    let v = state.tineVel[i] ?? 0;
    if (Math.abs(d) > 0.0005 || Math.abs(v) > 0.0005) {
      const accel = -220 * d - 13.5 * v;
      v += accel * dt;
      d += v * dt;
      if (Math.abs(d) < 0.0006 && Math.abs(v) < 0.002) {
        d = 0;
        v = 0;
      }
      state.tineDeflect[i] = d;
      state.tineVel[i] = v;
    }
    const fl = state.tineFlash[i] ?? 0;
    state.tineFlash[i] = fl > 0.003 ? fl * flashDecay : 0;
  }

  // 8. Master Calibration Challenge evaluation & full-movement harmonic resonance climax!
  if (state.phase === "playing" && state.mode === "calibrate") {
    if (!state.climaxActive) {
      const evalRes = evaluateTrialConditions(state);
      if (evalRes.met) {
        state.resonanceCharge = clamp(state.resonanceCharge + dt * 0.92, 0, 1);
        if (state.resonanceCharge >= 1) {
          state.climaxActive = true;
          state.climaxTimer = 0;
          state.climaxArpeggioIndex = 0;
          state.completedTrials = Math.max(state.completedTrials, state.trialIndex + 1);
          state.score += 500 + state.trialIndex * 200;
          pushEvent(state, `trial:locked:${state.trialIndex + 1}`);
          callbacks.onTrialLocked?.(state.trialIndex);
          callbacks.onClimaxTrigger?.();
        }
      } else {
        state.resonanceCharge = Math.max(0, state.resonanceCharge - dt * 0.45);
      }
    } else {
      state.climaxTimer += dt;
      // Sweeping 128-tine glissando arpeggio cascading across the entire steel comb during climax!
      const targetArp = Math.min(COMB_TINE_COUNT - 1, Math.floor(state.climaxTimer * 52));
      while (state.climaxArpeggioIndex < targetArp) {
        if (state.climaxArpeggioIndex % 4 === 0) {
          pluckCombTine(state, state.climaxArpeggioIndex, 0.9, false, callbacks);
        } else {
          state.tineDeflect[state.climaxArpeggioIndex] = 0.72;
          state.tineFlash[state.climaxArpeggioIndex] = 0.85;
        }
        state.climaxArpeggioIndex++;
      }
    }
  } else {
    state.resonanceCharge = Math.max(0, state.resonanceCharge - dt * 0.8);
  }
}
