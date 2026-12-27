// The tape is local to one mounted simulation. Store game controls, never DOM
// events or text. Keep an immutable starting state when the player retries.
export class RecentPlay<State, Input> {
  private readonly segments: { state: State; inputs: Input[] }[] = [];
  private replaying: readonly Input[] | null = null;
  private index = 0;
  private idle = 0;
  private source: "example" | "player" | null = null;
  private readonly stride: number;
  private sequence = 0;

  constructor(
    ticksPerSecond: number,
    private readonly change: (source: "example" | "player" | null) => void = () => {},
  ) {
    if (!Number.isFinite(ticksPerSecond) || ticksPerSecond <= 0) throw new RangeError("Invalid step rate");
    this.stride = Math.max(1, Math.round(ticksPerSecond / 2));
  }

  get playing() { return this.replaying !== null; }
  get hasInput() { return this.segments.length > 0; }
  get take() { return this.hasInput ? this.sequence : 0; }

  clear() {
    this.segments.length = 0;
    this.replaying = null;
    this.index = 0;
    this.idle = 0;
    this.source = null;
    this.change(null);
  }

  retry(example: { initial: () => State; inputs: readonly Input[] }): State;
  retry(): State | null;
  retry(example?: { initial: () => State; inputs: readonly Input[] }): State | null {
    const first = this.segments[0];
    if (!first && !example) return null;
    this.index = 0;
    this.replaying = first ? this.segments.flatMap(s => s.inputs) : example!.inputs;
    this.source = first ? "player" : "example";
    this.change(this.source);
    return first ? structuredClone(first.state) : example!.initial();
  }

  // Called exactly once before each simulation step. Inactive time before
  // the first action and long pauses after its consequence are not recorded.
  next(state: State, input: Input, active: boolean): Input {
    if (this.replaying && !active) {
      if (this.index < this.replaying.length) return structuredClone(this.replaying[this.index++]!);
      this.replaying = null;
      this.change(null);
    }
    if (active && (this.source || this.idle >= this.stride * 2)) this.clear();
    if (!active && (!this.hasInput || this.source || this.idle >= this.stride * 2)) return input;
    this.idle = active ? 0 : this.idle + 1;
    if (!this.hasInput) this.sequence++;
    let segment = this.segments.at(-1);
    if (!segment || segment.inputs.length >= this.stride) {
      segment = { state: structuredClone(state), inputs: [] };
      this.segments.push(segment);
      if (this.segments.length > 6) this.segments.shift();
    }
    segment.inputs.push(structuredClone(input));
    return input;
  }
}

export interface StageRetry {
  connect(connected: boolean): void;
  take(): number;
  replay(take: number): boolean;
}

/** Opt-in local preview support. Replays stay inside this game instance.
 * Only a take number and its acknowledgement cross the preview port. */
export function createStageRetry<State, Input>(
  ticksPerSecond: number, restore: (state: State) => void,
): StageRetry & { clear(): void; next(state: State, input: Input, active: boolean): Input } {
  const tape = new RecentPlay<State, Input>(ticksPerSecond);
  let connected = false;
  return {
    connect(on) { connected = on; tape.clear(); },
    clear() { tape.clear(); },
    take() { return connected ? tape.take : 0; },
    next(state, input, active) { return connected ? tape.next(state, input, active) : input; },
    replay(take) {
      if (!connected || !take || take !== tape.take) return false;
      const state = tape.retry();
      if (state === null) return false;
      restore(state);
      return true;
    },
  };
}

/** Called only after the preview bridge's normal origin and nonce handshake. */
export function handleStageRetry(
  msg: Record<string, unknown>, port: Pick<MessagePort, "postMessage">,
  retry: StageRetry | undefined, state: { seed: number; sceneId: string; phase: string }, revision: number,
): boolean {
  if (msg.type !== "pm:bridge:retry_recent") return false;
  if (typeof msg.reqId !== "string") return true;
  const ok = msg.sceneId === state.sceneId && msg.seed === state.seed && msg.appliedRevision === revision &&
    state.phase === "playing" && typeof msg.take === "number" && !!retry?.replay(msg.take);
  port.postMessage({ type: "pm:bridge:recent_retried", reqId: msg.reqId, take: msg.take, ok });
  return true;
}
