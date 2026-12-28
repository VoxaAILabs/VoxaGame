import type { ExperienceReviewRequest, ExperienceReviewView } from "@pressmake/protocol";
import { ACTION_CLOCK } from "./action-clock.js";

// The script runs before game code, in a new isolated verification page. The
// analyser already connected by the host is the ONLY source. No new device,
// stream, destination or gain. The primary page alone may export PCM.
export function reviewClockScript(mode: ExperienceReviewRequest["audio"]) {
  return String.raw`
    ${ACTION_CLOCK}
    const clock = (() => {
      const now = performance.now.bind(performance);
      const encode = window.btoa.bind(window);
      const tracks = new WeakMap();
      const inputs = [], windows = [], releases = [];
      let active = false, serial = 0, began = 0, step = 0;
      // A short-lived success may fall between screenshots or during the
      // remaining wait for the primary outcome. Keep only a rejection signal
      // for this one metric. Never turn a missing read into a negative result.
      let watch, outcome;
      const sample = () => {
        if (!active || !watch) return;
        try {
          const state = window.__PRESSMAKE__?.getSnapshot?.();
          const value = state?.metrics?.[watch.metric.name];
          if (state?.seed !== watch.seed || state?.sceneId !== watch.sceneId ||
              !Object.hasOwn(state.metrics, watch.metric.name) || typeof value !== typeof watch.metric.equals ||
              (typeof value === "number" && !Number.isFinite(value))) outcome = "unknown";
          else if (value === watch.metric.equals) { outcome = "reached"; return; }
          else outcome ??= "sampled";
        } catch { outcome = "unknown"; }
        requestAnimationFrame(sample);
      };
      const listen = e => {
        if (!active || !e.isTrusted || e.repeat) return;
        // An additional pressed button on a live mouse pointer emits pointermove.
        if (e.type === "pointermove" && (e.pointerType !== "mouse" || e.button < 0 ||
            !(e.buttons & [1, 4, 2][e.button]))) return;
        inputs.push({ step, atMs: now(),
          ...(e.type !== "keydown" ? { point: [e.clientX, e.clientY] } : {}), control: e.type === "keydown" ? e.code :
          e.pointerType === "touch" ? "touch" : ["MouseLeft", "MouseMiddle", "MouseRight"][e.button] ?? "mouse" });
        if (watch && inputs.length === 1) requestAnimationFrame(sample);
      };
      // Relative holds stay local to the comparison. Ignore all events outside
      // the bounded replay in this isolated verification page.
      const release = e => {
        if (active && e.isTrusted && releases.length < 64)
          releases.push({ step, atMs: now(), ...(e.type === "pointerup" ? { point: [e.clientX, e.clientY] } : {}),
            control: e.code ?? (e.pointerType === "touch" ? "touch" : ["MouseLeft", "MouseMiddle", "MouseRight"][e.button] ?? "mouse") });
      };
      window.addEventListener("keyup", release, true);
      window.addEventListener("pointerup", release, true);
      window.addEventListener("keydown", listen, true);
      window.addEventListener("pointerdown", listen, true);
      window.addEventListener("pointermove", listen, true);
      const read = (rec) => {
        if (!active || !rec.connected || !${mode === "capture" || mode === "measure"}) return;
        const rate = rec.ctx.sampleRate;
        const stamp = now();
        const end = Math.round(rec.ctx.currentTime * rate);
        const buf = rec.peakBuf || rec.buf;
        let state = tracks.get(rec);
        if (!state) {
          state = { channel: serial++, end: Math.max(0, end - Math.round((stamp - began) * rate / 1000)) };
          tracks.set(rec, state);
        }
        const count = Math.min(buf.length, end - state.end);
        if (count <= 0) return;
        let sq = 0, peak = 0, crossings = 0, pcm = "";
        for (let i = buf.length - count; i < buf.length; i++) {
          const value = buf[i];
          peak = Math.max(peak, Math.abs(value));
          sq += value * value;
          if (i > buf.length - count && (value < 0) !== (buf[i-1] < 0)) crossings++;
          if (${mode === "capture"}) {
            const v = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
            pcm += String.fromCharCode(v & 255, (v >> 8) & 255);
          }
        }
        const durationMs = count * 1000 / rate;
        windows.push({ channel: state.channel, atMs: stamp - durationMs, durationMs,
          gapMs: (end - state.end - count) * 1000 / rate, rate, peak, rms: Math.sqrt(sq/count),
          crossings, ...(pcm ? { pcm: encode(pcm) } : {}) });
        state.end = end;
      };
      Object.defineProperty(window, "__pmReviewClock", {value: Object.freeze({
        start(target) { if (!began) { began = now(); active = true; watch = target; } },
        step(index) { step = index; },
        elapsed() { return inputs.length ? now() - inputs[0].atMs : null; },
        now,
        finish() { if (!active) return null; active = false; return {inputs, releases, windows, outcome}; }
      })});
      return { read };
    })();
  `;
}

export type ReviewFile = { path: string; sha256Hex: string };
export type StoreMedia = (bytes: Buffer, extension: "png" | "wav") => Promise<ReviewFile>;
type Window = ExperienceReviewView["audio"]["windows"][number] & { rate: number; pcm?: string };

function wav(samples: Buffer, rate: number) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

export async function storeGameAudio(mode: ExperienceReviewRequest["audio"], raw: unknown,
  zero: number, store: StoreMedia): Promise<ExperienceReviewView["audio"]> {
  const result: ExperienceReviewView["audio"] = {
    status: mode === "silent-intent" ? "silent-intent" : "unavailable", windows: [], tracks: [],
  };
  if (!Array.isArray(raw) || (mode !== "measure" && mode !== "capture")) return result;
  const streams = new Map<number, { rate: number; atMs: number; samples: Buffer[] }>();
  const flush = async (channel: number) => {
    const stream = streams.get(channel);
    if (!stream?.samples.length) return;
    streams.delete(channel);
    const data = Buffer.concat(stream.samples);
    const file = await store(wav(data, stream.rate), "wav");
    result.tracks.push({ ...file, atMs: stream.atMs, channel, durationMs: data.length * 500 / stream.rate,
      mimeType: "audio/wav" });
  };
  for (const w of raw as Window[]) {
    if (!w || ![w.rate, w.channel, w.atMs, w.durationMs, w.gapMs, w.peak, w.rms, w.crossings]
      .every(n => Number.isFinite(n) && n >= 0) || !Number.isSafeInteger(w.rate) || !w.rate ||
      !Number.isSafeInteger(w.channel) || !Number.isSafeInteger(w.crossings) || !w.durationMs) continue;
    const { channel, rate, durationMs, gapMs, peak, rms, crossings } = w;
    const atMs = w.atMs - zero;
    result.windows.push({ atMs, channel, durationMs, gapMs, peak, rms, crossings });
    if (mode !== "capture") continue;
    const bytes = typeof w.pcm === "string" ? Buffer.from(w.pcm, "base64") : undefined;
    // Split at overruns. Never fill holes with fabricated silence or join different contexts.
    if (gapMs || streams.get(channel)?.rate !== rate) await flush(channel);
    if (!bytes?.length || bytes.length !== Math.round(rate * durationMs / 1000) * 2) {
      await flush(channel);
      continue;
    }
    const stream = streams.get(channel) ?? { rate, atMs, samples: [] };
    stream.samples.push(bytes);
    streams.set(channel, stream);
  }
  for (const channel of streams.keys()) await flush(channel);
  result.status = result.tracks.length ? "captured" : result.windows.length ? "measured" : "unavailable";
  return result;
}
