export interface RecordingAudioBinding {
  readonly sessionId: string;
  readonly epoch: number;
}

export interface StageRecordingAudio {
  /** Resolves to null for an unavailable tap, including cancellation during startup. */
  readonly ready: Promise<MediaStream | null>;
  stop(): void;
  cancel(): void;
  dispose(): void;
}

const FRAMES = 1024;
const LEASE_MS = 3000;
const MAX_DURATION_MS = 65_000;

/** Schedule against the start of capture, never against the arrival of the previous packet. */
function createPcmSink(context: AudioContext, destination: MediaStreamAudioDestinationNode, origin: number) {
  const sources = new Set<AudioBufferSourceNode>();
  const arrivals: number[] = [];
  let rate: number | undefined;
  let nextFrame = 0;

  function push(message: Record<string, unknown>) {
    const { sampleRate, channels, timestampMs, samples } = message;
    if (typeof sampleRate !== "number" || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000 ||
        (rate !== undefined && sampleRate !== rate) || (channels !== 1 && channels !== 2) ||
        typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs < 0 || timestampMs >= MAX_DURATION_MS ||
        !(samples instanceof Float32Array) || samples.length !== FRAMES * channels ||
        !(samples.buffer instanceof ArrayBuffer) || samples.buffer.byteLength !== samples.byteLength) return;

    const now = performance.now();
    while (arrivals.length && now - arrivals[0]! >= 1000) arrivals.shift();
    if (arrivals.length >= 50) return;
    arrivals.push(now);

    // One complete batch plus a small delivery allowance. Missing batches leave
    // silence. Never replay late samples or queue an unbounded future mix.
    const frame = Math.round(timestampMs * sampleRate / 1000);
    const when = origin + (frame + FRAMES) / sampleRate + 0.04;
    if (frame < nextFrame || when < context.currentTime || when > context.currentTime + 0.3) return;
    for (const sample of samples) {
      if (!Number.isFinite(sample) || Math.abs(sample) > 1) return;
    }
    const buffer = context.createBuffer(channels, FRAMES, sampleRate);
    for (let c = 0; c < channels; c++) {
      const output = buffer.getChannelData(c);
      for (let i = 0; i < FRAMES; i++) output[i] = samples[i * channels + c]!;
    }
    const source = context.createBufferSource();
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      source.disconnect();
    };
    source.buffer = buffer;
    source.connect(destination);
    source.start(when);
    rate = sampleRate;
    nextFrame = frame + FRAMES;
  }

  return {
    push,
    dispose() {
      for (const source of sources) {
        source.onended = null;
        try { source.stop(); } catch { /* May not have started. */ }
        source.disconnect();
      }
      sources.clear();
      destination.disconnect();
      for (const track of destination.stream.getTracks()) track.stop();
    },
  };
}

/** Owns only the recording graph. No output to speakers and no access to game audio nodes. */
export function startStageRecordingAudio(
  port: MessagePort,
  identity: RecordingAudioBinding & { readonly recordingId: number },
  isCurrent: () => boolean,
  onRelease: () => void,
): StageRecordingAudio | null {
  let context: AudioContext;
  try { context = new AudioContext(); } catch { return null; }
  const origin = context.currentTime;
  let sink: ReturnType<typeof createPcmSink> | undefined;
  let started = false;
  let ended = false;
  let resolve!: (stream: MediaStream | null) => void;
  const ready = new Promise<MediaStream | null>(done => { resolve = done; });
  const startTime = performance.now();
  let deadline = startTime + LEASE_MS;
  const heartbeat = setInterval(() => {
    if (!check()) return;
    // A late timer must never renew an expired tap or extend startup.
    if (started) deadline = Math.min(performance.now() + LEASE_MS, startTime + MAX_DURATION_MS);
    send("heartbeat");
  }, 1000);
  let timeout = setTimeout(cancel, LEASE_MS);

  function send(action: "start" | "heartbeat" | "stop" | "cancel") {
    try {
      port.postMessage({ type: "pm:bridge:recording_audio", ...identity, action });
    } catch { cancel(); }
  }

  function end(action: "stop" | "cancel") {
    if (ended) return;
    ended = true;
    clearTimeout(timeout);
    clearInterval(heartbeat);
    port.removeEventListener("message", receive);
    port.removeEventListener("messageerror", cancel);
    port.removeEventListener("close", cancel);
    send(action);
    resolve(null);
    onRelease();
    sink?.dispose();
    sink = undefined;
    context.onstatechange = null;
    void context.close().catch(() => {});
  }

  function cancel() { end("cancel"); }
  function check() {
    if (!ended && (!isCurrent() || performance.now() >= deadline || (started && context.state !== "running"))) cancel();
    return !ended;
  }

  function receive(event: MessageEvent) {
    const msg = event.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object" || Array.isArray(msg) ||
        msg.sessionId !== identity.sessionId || msg.epoch !== identity.epoch ||
        msg.recordingId !== identity.recordingId || !check()) return;
    try {
      if (msg.type === "pm:bridge:recording_audio_pcm") {
        if (started) sink?.push(msg);
      } else if (msg.type === "pm:bridge:recording_audio_status") {
        if (msg.status === "started" && !started) {
          if (context.state !== "running") return cancel();
          const destination = context.createMediaStreamDestination();
          sink = createPcmSink(context, destination, origin);
          if (!destination.stream.getAudioTracks().some(track => track.readyState === "live")) return cancel();
          started = true;
          clearTimeout(timeout);
          timeout = setTimeout(cancel, startTime + MAX_DURATION_MS - performance.now());
          resolve(destination.stream);
        } else if (msg.status === "muted" || msg.status === "unsupported" || msg.status === "timeout" ||
                   msg.status === "stopped" || msg.status === "cancelled") {
          cancel();
        }
      }
    } catch { cancel(); }
  }

  try {
    context.onstatechange = check;
    port.addEventListener("message", receive);
    port.addEventListener("messageerror", cancel);
    port.addEventListener("close", cancel);
    send("start");
  } catch { cancel(); }
  return ended ? null : { ready, stop: () => end("stop"), cancel, dispose: cancel };
}
