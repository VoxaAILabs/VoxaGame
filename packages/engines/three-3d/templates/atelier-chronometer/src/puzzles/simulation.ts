import { computeMeshedPhase, gearPitchRadius } from "../horology/geometryBuilders.ts";
import { COMB_PIN_COUNT, getCombPinAngleDeg } from "../horology/musicalComb.ts";
import type {
  GearTeeth,
  NodeSimState,
  PlayMode,
  SimCallbacks,
  SimulationState,
  TorqueLinkState,
  Tuning,
} from "../types.ts";
import { CHAMBERS, getActiveChamber } from "./chambers.ts";

export const FIXED_DT = 1 / 60;
const MESH_TOLERANCE = 2.0;
const COLLISION_MARGIN = 2.4;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function buildNodesForChamber(chamberIndex: number, mode: PlayMode): NodeSimState[] {
  const def = getActiveChamber(chamberIndex, mode);
  return def.nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    x: n.x,
    y: n.y,
    teeth: n.fixedTeeth ?? n.initialTeeth ?? null,
    powered: n.kind === "drive",
    speedRatio: n.kind === "drive" ? 1 : 0,
    phaseOffset: 0,
    angle: 0,
    reversed: mode === "zen" && n.kind === "clutch",
    leverAnim: mode === "zen" && n.kind === "clutch" ? 1 : -1,
    satisfied: false,
    charge: 0,
    snapAnim: 1,
    rejectAnim: 0,
    sourceId: null,
  }));
}

function buildCombPinsForChamber(chamberIndex: number, mode: PlayMode): boolean[] {
  const def = getActiveChamber(chamberIndex, mode);
  const pins = new Array<boolean>(COMB_PIN_COUNT).fill(false);
  for (const idx of def.initialCombPins) {
    if (idx >= 0 && idx < COMB_PIN_COUNT) pins[idx] = true;
  }
  return pins;
}

export function createInitialSimulation(seed = 42, sceneId = "main"): SimulationState {
  const def = getActiveChamber(0, "puzzle");
  const state: SimulationState = {
    phase: "menu",
    mode: "puzzle",
    seed,
    sceneId,
    tick: 0,
    chamberIndex: 0,
    solvedChambers: 0,
    score: 0,
    selectedTeeth: def.defaultTrayTeeth,
    windPhase: 0,
    driveVelocity: 1.0,
    driveRunning: true,
    paceMultiplier: 1.0,
    pendulumAngle: 0,
    pendulumVel: 0,
    balancePhase: 0,
    stylusAngleDeg: -36,
    combPins: buildCombPinsForChamber(0, "puzzle"),
    combPinFlash: new Array<number>(COMB_PIN_COUNT).fill(0),
    nodes: buildNodesForChamber(0, "puzzle"),
    links: [],
    vaultCharge: 0,
    vaultBloom: 0,
    chamberSolved: false,
    solvedTimer: 0,
    placedGears: 0,
    events: [],
  };
  recomputeKinematics(state);
  return state;
}

export function loadChamber(state: SimulationState, chamberIndex: number, mode: PlayMode = state.mode): void {
  state.mode = mode;
  state.chamberIndex = clamp(chamberIndex, 0, CHAMBERS.length - 1);
  const def = getActiveChamber(state.chamberIndex, mode);
  state.selectedTeeth = def.defaultTrayTeeth;
  state.nodes = buildNodesForChamber(state.chamberIndex, mode);
  state.combPins = buildCombPinsForChamber(state.chamberIndex, mode);
  state.combPinFlash.fill(0);
  state.vaultCharge = 0;
  state.vaultBloom = mode === "zen" ? 1 : 0;
  state.chamberSolved = false;
  state.solvedTimer = 0;
  recomputeKinematics(state);
}

/**
 * Checks if mounting `teeth` onto socket `nodeId` would physically collide with any
 * adjacent occupied gear (pitch radii overlap by more than tolerance).
 */
export function canFitGearOnSocket(state: SimulationState, nodeId: string, teeth: GearTeeth): boolean {
  const target = state.nodes.find((n) => n.id === nodeId);
  if (!target || target.kind !== "socket") return false;
  const rNew = gearPitchRadius(teeth);
  for (const other of state.nodes) {
    if (other.id === target.id || other.teeth === null) continue;
    const dist = Math.hypot(other.x - target.x, other.y - target.y);
    const rSum = rNew + gearPitchRadius(other.teeth);
    if (rSum > dist + COLLISION_MARGIN) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether placing `teeth` on `nodeId` forms at least one exact pitch-circle mesh.
 */
export function wouldMeshOnSocket(state: SimulationState, nodeId: string, teeth: GearTeeth): boolean {
  const target = state.nodes.find((n) => n.id === nodeId);
  if (!target) return false;
  const rNew = gearPitchRadius(teeth);
  for (const other of state.nodes) {
    if (other.id === target.id || other.teeth === null) continue;
    const dist = Math.hypot(other.x - target.x, other.y - target.y);
    const rSum = rNew + gearPitchRadius(other.teeth);
    if (Math.abs(rSum - dist) <= MESH_TOLERANCE) return true;
  }
  return false;
}

/**
 * Breadth-first kinematic solver: propagates torque from Mainspring Drive across all
 * exact-meshed gears, applies reverser clutch flips, computes exact tooth-valley phase
 * offsets so ZERO gears ever interpenetrate, and evaluates Vault Core satisfaction!
 */
export function recomputeKinematics(state: SimulationState): void {
  const def = getActiveChamber(state.chamberIndex, state.mode);
  const defMap = new Map(def.nodes.map((d) => [d.id, d]));

  for (const node of state.nodes) {
    node.powered = false;
    node.speedRatio = 0;
    node.sourceId = null;
    node.satisfied = false;
  }

  const drive = state.nodes.find((n) => n.kind === "drive");
  const links: TorqueLinkState[] = [];
  if (!drive || drive.teeth === null) {
    state.links = links;
    return;
  }

  drive.powered = true;
  drive.speedRatio = 1.0;
  drive.phaseOffset = 0;

  const queue: NodeSimState[] = [drive];
  const visited = new Set<string>([drive.id]);

  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr.teeth === null) continue;
    const rCurr = gearPitchRadius(curr.teeth);

    for (const next of state.nodes) {
      if (visited.has(next.id) || next.teeth === null) continue;
      const dist = Math.hypot(next.x - curr.x, next.y - curr.y);
      const rSum = rCurr + gearPitchRadius(next.teeth);

      if (Math.abs(rSum - dist) <= MESH_TOLERANCE) {
        visited.add(next.id);
        next.powered = true;
        next.sourceId = curr.id;

        // Standard meshing inverts spin direction; an engaged reverser clutch flips output back!
        let ratio = -curr.speedRatio * (curr.teeth / next.teeth);
        if (next.kind === "clutch" && next.reversed) {
          ratio = -ratio;
        }
        next.speedRatio = ratio;
        next.phaseOffset = computeMeshedPhase(
          curr.x,
          curr.y,
          curr.teeth,
          curr.phaseOffset,
          next.x,
          next.y,
          next.teeth,
        );

        links.push({
          fromId: curr.id,
          toId: next.id,
          active: true,
          speedRatio: curr.speedRatio,
        });
        queue.push(next);
      }
    }
  }

  // Evaluate every Vault Core's torque & spin-direction criteria
  for (const node of state.nodes) {
    if (node.kind !== "vault") continue;
    const spec = defMap.get(node.id);
    if (!spec || !node.powered) {
      node.satisfied = false;
      continue;
    }
    const dir = Math.sign(node.speedRatio);
    const dirOk = !spec.requiredDir || dir === spec.requiredDir;
    const spdOk = !spec.minSpeedRatio || Math.abs(node.speedRatio) >= spec.minSpeedRatio - 0.01;
    node.satisfied = dirOk && spdOk;
  }

  state.links = links;
}

export function placeOrToggleSocketGear(
  state: SimulationState,
  nodeId: string,
  teeth: GearTeeth,
  cb?: SimCallbacks,
): "placed" | "removed" | "rejected" {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node || node.kind !== "socket") return "rejected";

  // Clicking an occupied socket with the same gear removes it; different gear swaps it
  if (node.teeth === teeth) {
    node.teeth = null;
    node.snapAnim = 0;
    recomputeKinematics(state);
    cb?.onGearRemove?.();
    return "removed";
  }

  if (!canFitGearOnSocket(state, nodeId, teeth)) {
    node.rejectAnim = 1.0;
    cb?.onGearReject?.();
    return "rejected";
  }

  node.teeth = teeth;
  node.snapAnim = 0.0;
  state.placedGears += 1;
  recomputeKinematics(state);
  const meshed = node.powered || wouldMeshOnSocket(state, nodeId, teeth);
  cb?.onGearSnap?.(teeth, meshed);
  return "placed";
}

export function toggleClutch(state: SimulationState, nodeId: string, cb?: SimCallbacks): boolean | null {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node || node.kind !== "clutch") return null;
  node.reversed = !node.reversed;
  recomputeKinematics(state);
  cb?.onClutchFlip?.(node.reversed);
  return node.reversed;
}

export function toggleCombPin(state: SimulationState, pinIndex: number, cb?: SimCallbacks): boolean {
  if (pinIndex < 0 || pinIndex >= COMB_PIN_COUNT) return false;
  const next = !state.combPins[pinIndex];
  state.combPins[pinIndex] = next;
  if (next) {
    state.combPinFlash[pinIndex] = 0.85;
  }
  cb?.onPinToggle?.(pinIndex, next);
  return next;
}

export interface StepInput {
  /** Direct winding velocity impulse from WIND roller drag or A/D/Arrows (-6..+6). */
  windInput: number;
  /** True while user is actively holding/dragging the brass WIND roller. */
  holdingWindRoller: boolean;
  /** Direct manual phase delta when dragging the WIND roller pixel-by-pixel. */
  manualPhaseDelta: number;
}

export function areCombTargetsSatisfied(state: SimulationState): boolean {
  const def = getActiveChamber(state.chamberIndex, state.mode);
  if (def.targetCombPins.length === 0) return true;
  return def.targetCombPins.every((pinIdx) => Boolean(state.combPins[pinIdx]));
}

export function stepSimulation(
  state: SimulationState,
  dt: number,
  tuning: Tuning,
  input: StepInput,
  cb?: SimCallbacks,
): void {
  state.tick += 1;

  const prevWindPhase = state.windPhase;
  const prevStylus = state.stylusAngleDeg;
  const prevTickBucket = Math.floor(prevWindPhase * 4.2);

  // Target drive velocity (live tuning: mechanismPace + windingTorque!)
  const cruiseVel =
    state.phase === "menu"
      ? 0.58 * tuning.mechanismPace
      : state.driveRunning
        ? 1.15 * state.paceMultiplier * tuning.mechanismPace
        : 0;

  if (input.holdingWindRoller) {
    state.windPhase += input.manualPhaseDelta * tuning.windingTorque;
    state.driveVelocity = input.windInput * tuning.windingTorque;
    if (Math.abs(input.manualPhaseDelta) > 0.015) {
      cb?.onWindRatchet?.(Math.min(1, Math.abs(input.manualPhaseDelta) * 5.5), Math.sign(input.manualPhaseDelta));
    }
  } else {
    // Apply keyboard winding impulse cleanly
    if (Math.abs(input.windInput) > 0.01) {
      state.driveVelocity = clamp(
        state.driveVelocity + input.windInput * 4.8 * tuning.windingTorque * dt,
        -6.5,
        6.5,
      );
      if (state.tick % 5 === 0) {
        cb?.onWindRatchet?.(0.55, Math.sign(input.windInput));
      }
    }
    const damp = Math.abs(state.driveVelocity) > Math.abs(cruiseVel) ? 3.2 : 2.6;
    state.driveVelocity += (cruiseVel - state.driveVelocity) * (1 - Math.exp(-dt * damp));
    if (Math.abs(state.driveVelocity) < 0.002 && cruiseVel === 0) {
      state.driveVelocity = 0;
    }
    state.windPhase += state.driveVelocity * dt;
  }

  // Swiss escapement beat & balance wheel phase
  state.balancePhase += dt * (4.4 + Math.min(4.0, Math.abs(state.driveVelocity) * 2.1));
  const nextTickBucket = Math.floor(state.windPhase * 4.2);
  if (nextTickBucket !== prevTickBucket && state.phase === "playing") {
    cb?.onEscapementTick?.((nextTickBucket & 1) === 1, Math.abs(state.driveVelocity));
  }

  // Damped harmonic regulator pendulum driven gently by gear train velocity
  const driveForce = 0.28 * Math.sin(state.windPhase * 2.4) * Math.min(Math.abs(state.driveVelocity), 1.8);
  state.pendulumVel += dt * (-8.2 * Math.sin(state.pendulumAngle) - 1.35 * state.pendulumVel + driveForce);
  state.pendulumAngle += state.pendulumVel * dt;

  // Musical comb reader stylus sweep (-36 deg .. +56 deg smooth sinusoidal sweep)
  const combMid = 10;
  const combHalf = 46;
  state.stylusAngleDeg = combMid - combHalf * Math.cos(state.windPhase * 0.56);

  // Detect reader stylus crossings over active brass chime pins!
  const def = getActiveChamber(state.chamberIndex, state.mode);
  for (let i = 0; i < COMB_PIN_COUNT; i++) {
    state.combPinFlash[i] = Math.max(0, (state.combPinFlash[i] ?? 0) - dt * 1.45);
    if (!state.combPins[i]) continue;
    const pinDeg = getCombPinAngleDeg(i);
    const crossedForward = prevStylus < pinDeg && state.stylusAngleDeg >= pinDeg;
    const crossedBackward = prevStylus > pinDeg && state.stylusAngleDeg <= pinDeg;
    if ((crossedForward || crossedBackward) && state.phase === "playing") {
      state.combPinFlash[i] = 1.0;
      const isTarget = def.targetCombPins.includes(i);
      cb?.onCombStrike?.(i, i, isTarget);
    }
  }

  // Update node rotations, snap pop-in, clutch lever swing, and Vault Core charging
  let vaultCount = 0;
  let totalVaultCharge = 0;
  let allVaultsSatisfied = true;

  for (const node of state.nodes) {
    if (node.powered) {
      node.angle = node.phaseOffset + state.windPhase * node.speedRatio;
    }
    node.snapAnim = Math.min(1, node.snapAnim + dt * 5.2);
    node.rejectAnim = Math.max(0, node.rejectAnim - dt * 3.6);
    const targetLever = node.reversed ? 1 : -1;
    node.leverAnim += (targetLever - node.leverAnim) * Math.min(1, dt * 14);

    if (node.kind === "vault") {
      vaultCount += 1;
      const prevCharge = node.charge;
      if (node.satisfied) {
        // Winding faster accelerates resonance lock!
        const chargeRate = 0.58 + Math.min(1.6, Math.abs(state.driveVelocity) * 0.42);
        node.charge = Math.min(1, node.charge + dt * chargeRate);
        if (prevCharge < 1 && node.charge >= 1) {
          cb?.onVaultCoreLocked?.(node.id);
        }
      } else {
        node.charge = Math.max(0, node.charge - dt * 0.65);
        allVaultsSatisfied = false;
      }
      totalVaultCharge += node.charge;
    }
  }

  // Overall Vault resonance & 3D Iris Bloom
  if (state.mode === "zen") {
    state.vaultCharge = 1;
    state.vaultBloom += (1 - state.vaultBloom) * Math.min(1, dt * 3.5);
    return;
  }

  const combOk = areCombTargetsSatisfied(state);
  const avgCoreCharge = vaultCount > 0 ? totalVaultCharge / vaultCount : 0;
  const combFactor = def.targetCombPins.length === 0
    ? 1
    : def.targetCombPins.filter((idx) => state.combPins[idx]).length / def.targetCombPins.length;

  const targetVaultCharge = avgCoreCharge * (def.targetCombPins.length > 0 ? 0.72 + 0.28 * combFactor : 1);
  state.vaultCharge += (targetVaultCharge - state.vaultCharge) * Math.min(1, dt * 8);

  const readyToSolve =
    state.phase === "playing" &&
    !state.chamberSolved &&
    vaultCount > 0 &&
    allVaultsSatisfied &&
    avgCoreCharge >= 0.995 &&
    combOk;

  if (readyToSolve) {
    state.chamberSolved = true;
    state.solvedTimer = 0;
    state.solvedChambers = Math.max(state.solvedChambers, state.chamberIndex + 1);
    state.score += 250 + state.chamberIndex * 100;
    state.events.push(`chamber_${def.roman}_solved`);
    if (state.events.length > 16) state.events.shift();
    // Light up celebratory comb cascade
    for (let i = 0; i < COMB_PIN_COUNT; i++) {
      state.combPinFlash[i] = 1.0;
    }
    cb?.onChamberSolved?.(state.chamberIndex);
  }

  if (state.chamberSolved) {
    state.solvedTimer += dt;
    state.vaultBloom = Math.min(1, state.vaultBloom + dt * 1.05);
  } else {
    state.vaultBloom = Math.max(0, state.vaultBloom - dt * 2.4);
  }
}
