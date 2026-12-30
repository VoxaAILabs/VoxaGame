/** Explicit game opt-in. Never unlock audio or acquire a source on behalf of a recorder. */
export interface StageRecordingAudioSource {
  /** Return the same final, post-mute mix while available, or null when locked or unavailable. */
  getRecordingTapNode(): AudioNode | null;
  isMuted(): boolean;
  /** Notify synchronously on mute, mix replacement or disposal. Return the unsubscribe function. */
  onRecordingTapInvalidated(listener: () => void): () => void;
}

/** Workbench supplies this as recordingAudio on connect. A capable bridge echoes it on ready. */
export interface StageRecordingAudioBinding {
  readonly sessionId: string;
  /** Mounted version generation, fixed for the lifetime of the authenticated port. */
  readonly epoch: number;
}

interface Recording extends StageRecordingAudioBinding {
  /** Strictly increasing positive safe integer within this port. */
  readonly recordingId: number;
}

export interface StageRecordingAudioControl extends Recording {
  readonly type: "pm:bridge:recording_audio";
  /** Send a heartbeat every second while recording. Silence for three seconds ends the tap. */
  readonly action: "start" | "heartbeat" | "stop" | "cancel";
}

export interface StageRecordingAudioStatus extends Recording {
  readonly type: "pm:bridge:recording_audio_status";
  readonly status: "started" | "stopped" | "cancelled" | "muted" | "unsupported" | "timeout";
}

export interface StageRecordingAudioChunk extends Recording {
  readonly type: "pm:bridge:recording_audio_pcm";
  /** First sample on the game audio clock, in milliseconds since receipt of start. Gaps are silence. */
  readonly timestampMs: number;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  /** 1024 interleaved frames, at most 48 kHz and 50 messages per second. */
  readonly samples: Float32Array;
}

const FRAMES = 1024;
const LEASE_MS = 3000;
const MAX_DURATION_MS = 65_000; // The Workbench recorder caps clips at 60 seconds.
const PROCESSOR = "pm-stage-recording-v1";
const registrations = new WeakMap<BaseAudioContext, Promise<void>>();

// A sink with no outputs. Batch render quanta off the main thread and timestamp
// at the first input frame, independent of scheduling delays in either window.
const processorSource = `
registerProcessor("${PROCESSOR}", class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = true;
    this.port.onmessage = () => { this.active = false; this.port.close(); };
  }
  process([input]) {
    if (!this.active) return false;
    const channels = input.length;
    if (!channels) return true;
    for (let i = 0; i < input[0].length; i++) {
      const frame = currentFrame + i;
      if (!this.samples || this.channels !== channels || frame !== this.frame + this.offset) {
        this.frame = frame;
        this.channels = channels;
        this.offset = 0;
        this.samples = new Float32Array(${FRAMES} * channels);
      }
      for (let c = 0; c < channels; c++) {
        const sample = input[c][i];
        this.samples[this.offset * channels + c] = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      }
      if (++this.offset === ${FRAMES}) {
        const samples = this.samples;
        this.port.postMessage({ frame: this.frame, channels, samples }, [samples.buffer]);
        this.samples = null;
      }
    }
    return true;
  }
});`;

function registerSink(context: BaseAudioContext) {
  const registered = registrations.get(context);
  if (registered) return registered;
  const url = URL.createObjectURL(new Blob([processorSource], { type: "text/javascript" }));
  const pending = Promise.resolve().then(() => context.audioWorklet.addModule(url))
    .catch(error => { registrations.delete(context); throw error; })
    .finally(() => URL.revokeObjectURL(url));
  registrations.set(context, pending);
  return pending;
}

type Status = StageRecordingAudioStatus["status"];

function createTap(port: MessagePort, source: StageRecordingAudioSource, id: Recording) {
  let ended = false;
  let mix: AudioNode | null = null;
  let sink: AudioWorkletNode | undefined;
  let unsubscribe: (() => void) | undefined;
  const started = performance.now();
  let deadline = started + LEASE_MS;
  let timer = setTimeout(expire, LEASE_MS);

  function report(status: Status) {
    port.postMessage({ type: "pm:bridge:recording_audio_status", ...id, status } satisfies StageRecordingAudioStatus);
  }

  function end(status: Status = "cancelled") {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    try { unsubscribe?.(); } catch { /* A game callback cannot prevent disconnection. */ }
    unsubscribe = undefined;
    mix?.context?.removeEventListener?.("statechange", checkSource);
    if (sink) {
      sink.onprocessorerror = null;
      sink.port.onmessage = null;
      try { mix?.disconnect(sink); } catch { /* Never disconnect the game's other outputs. */ }
      try { sink.port.postMessage("stop"); } catch { /* The processor may have failed. */ }
      sink.port.close();
      sink.disconnect();
      sink = undefined;
    }
    mix = null;
    try { report(status); } catch { /* Port already closed. */ }
  }

  function expire() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) end("timeout");
    else timer = setTimeout(expire, remaining);
  }

  function checkSource() {
    if (ended) return false;
    try {
      if (performance.now() >= deadline) end("timeout");
      else if (source.isMuted() !== false) end("muted");
      else if (!mix || mix.context.state !== "running" || source.getRecordingTapNode() !== mix) end("unsupported");
    } catch { end("unsupported"); }
    return !ended;
  }

  async function connect() {
    if (source.isMuted() !== false) return end("muted");
    mix = source.getRecordingTapNode();
    if (!mix || !checkSource()) return end("unsupported");
    const context = mix.context;
    const { sampleRate } = context;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000 ||
        !context.audioWorklet || typeof AudioWorkletNode === "undefined") return end("unsupported");

    const firstFrame = Math.round(context.currentTime * sampleRate);
    context.addEventListener("statechange", checkSource);
    const release = source.onRecordingTapInvalidated(() => {
      if (checkSource()) end("cancelled");
    });
    if (ended) return release();
    unsubscribe = release;
    await registerSink(context);
    if (!checkSource()) return;
    sink = new AudioWorkletNode(context, PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: "clamped-max",
    });
    let nextFrame = firstFrame;
    const sent: number[] = [];
    sink.onprocessorerror = () => end("unsupported");
    sink.port.onmessage = ({ data }) => {
      if (!checkSource()) return;
      const { frame, channels, samples } = data ?? {};
      if (!Number.isSafeInteger(frame) || frame < nextFrame || (channels !== 1 && channels !== 2) ||
          !(samples instanceof Float32Array) || samples.length !== channels * FRAMES ||
          samples.buffer.byteLength !== samples.byteLength) return;
      nextFrame = frame + FRAMES;
      const now = performance.now();
      while (sent.length && now - sent[0]! >= 1000) sent.shift();
      if (sent.length >= 50) return;
      sent.push(now);
      const chunk: StageRecordingAudioChunk = {
        type: "pm:bridge:recording_audio_pcm", ...id,
        timestampMs: (frame - firstFrame) * 1000 / sampleRate, sampleRate, channels, samples,
      };
      try { port.postMessage(chunk, [samples.buffer]); } catch { end("cancelled"); }
    };
    mix.connect(sink);
    report("started");
  }

  return {
    recordingId: id.recordingId,
    start() { void connect().catch(() => end("unsupported")); },
    end,
    heartbeat() {
      // A heartbeat cannot extend worklet startup or revive an expired recording.
      if (sink && checkSource()) deadline = Math.min(performance.now() + LEASE_MS, started + MAX_DURATION_MS);
    },
  };
}

/** Called only after the local preview nonce, parent and origin checks, at bridge readiness. */
export function bindStageRecordingAudio(port: MessagePort, request: unknown, source?: StageRecordingAudioSource) {
  if (!source || !request || typeof request !== "object" || Array.isArray(request)) return;
  const { sessionId, epoch } = request as StageRecordingAudioBinding;
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128 ||
      !Number.isSafeInteger(epoch) || epoch < 0) return;
  const binding = { sessionId, epoch };
  let disposed = false;
  let tap: ReturnType<typeof createTap> | undefined;

  function dispose() {
    if (disposed) return;
    disposed = true;
    port.removeEventListener("close", dispose);
    port.removeEventListener("messageerror", dispose);
    window.removeEventListener("pagehide", dispose);
    tap?.end();
  }
  port.addEventListener("close", dispose);
  port.addEventListener("messageerror", dispose);
  window.addEventListener("pagehide", dispose);

  return {
    port, binding, dispose,
    stop() { tap?.end(); },
    handle(msg: Record<string, unknown>) {
      if (disposed || msg.type !== "pm:bridge:recording_audio") return false;
      const { recordingId, action } = msg;
      if (msg.sessionId !== sessionId || msg.epoch !== epoch || typeof recordingId !== "number" ||
          !Number.isSafeInteger(recordingId) || recordingId <= 0) return true;
      if (action === "start" && recordingId > (tap?.recordingId ?? 0)) {
        tap?.end();
        if (disposed) return true;
        tap = createTap(port, source, { ...binding, recordingId });
        tap.start();
      } else if (tap?.recordingId === recordingId) {
        if (action === "heartbeat") tap.heartbeat();
        if (action === "stop" || action === "cancel") tap.end(action === "stop" ? "stopped" : "cancelled");
      }
      return true;
    },
  };
}
