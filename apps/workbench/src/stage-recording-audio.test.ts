import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStageRecordingAudio } from "./stage-recording-audio.js";

const id = { sessionId: "recording-session", epoch: 2, recordingId: 3 };

function harness() {
  vi.useFakeTimers();
  const port = Object.assign(new EventTarget(), { postMessage: vi.fn() });
  const track = { readyState: "live", stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const destination = { stream, disconnect: vi.fn() };
  const source = () => ({
    buffer: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
    onended: null as (() => void) | null,
  });
  const sources: ReturnType<typeof source>[] = [];
  const buffers: Float32Array[][] = [];
  const context = {
    currentTime: 10, state: "running", close: vi.fn(async () => {}), resume: vi.fn(),
    createMediaStreamDestination: vi.fn(() => destination),
    createBuffer: vi.fn((channels: number, length: number, _rate: number) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      buffers.push(data);
      return { getChannelData: (c: number) => data[c] };
    }),
    createBufferSource() {
      const node = source();
      sources.push(node);
      return node;
    },
  };
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  const release = vi.fn();
  let current = true;
  const audio = startStageRecordingAudio(port as unknown as MessagePort, id, () => current, release)!;
  const emit = (data: object) => port.dispatchEvent(new MessageEvent("message", { data: { ...id, ...data } }));
  const status = (status: string, fields = {}) => emit({ type: "pm:bridge:recording_audio_status", status, ...fields });
  const pcm = (timestampMs = 0, fields = {}) => emit({
    type: "pm:bridge:recording_audio_pcm", timestampMs, sampleRate: 48000, channels: 1,
    samples: new Float32Array(1024).fill(0.25), ...fields,
  });
  function expectReleased() {
    expect(release).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(context.resume).not.toHaveBeenCalled();
    for (const event of ["message", "messageerror", "close"]) {
      expect(getEventListeners(port, event)).toHaveLength(0);
    }
    expect(vi.getTimerCount()).toBe(0);
  }
  return { audio, context, destination, track, port, sources, buffers, status, pcm, expectReleased,
    invalidate() { current = false; } };
}

describe("isolated stage recording audio", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not ask for a tap without a recording AudioContext", () => {
    vi.stubGlobal("AudioContext", undefined);
    const port = { postMessage: vi.fn() };
    expect(startStageRecordingAudio(port as unknown as MessagePort, id, () => true, vi.fn())).toBeNull();
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it("falls back to video when the recording destination cannot be created", async () => {
    const h = harness();
    h.context.createMediaStreamDestination.mockImplementation(() => { throw new Error("unsupported"); });
    h.status("started");
    expect(await h.audio.ready).toBeNull();
    h.expectReleased();
  });

  it("does not renew an expired heartbeat after a stalled event loop", () => {
    const h = harness();
    h.status("started");
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 3500);
    vi.advanceTimersByTime(1000);
    expect(h.port.postMessage.mock.calls.map(([control]) => control.action)).toEqual(["start", "cancel"]);
    h.expectReleased();
  });

  it("deinterleaves stereo and leaves missing frames silent without drifting or replaying old PCM", async () => {
    const h = harness();
    h.context.currentTime += 0.02;
    h.status("started");
    expect(await h.audio.ready).toBe(h.destination.stream);
    const samples = Float32Array.from({ length: 2048 }, (_, i) => (i % 2 ? -1 : 1) * (i >> 1) / 1024);
    h.pcm(0, { samples, channels: 2 });
    h.pcm(0);
    h.pcm(10);
    h.pcm(3072 / 48);
    h.pcm(1024 / 48);
    expect(h.context.createBuffer).toHaveBeenCalledWith(2, 1024, 48000);
    expect(h.buffers[0]![0]![1023]).toBe(samples[2046]);
    expect(h.buffers[0]![1]![1023]).toBe(samples[2047]);
    expect(h.buffers[1]![0]![0]).toBe(0.25);
    expect(h.sources[0]!.connect).toHaveBeenCalledWith(h.destination);
    const times = h.sources.map(node => node.start.mock.calls[0]![0]);
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeCloseTo(3072 / 48000, 8);
    h.sources[0]!.onended!();
    h.context.currentTime += 1;
    h.pcm(512);
    h.pcm(60_000);
    h.pcm(1024);
    expect(h.sources).toHaveLength(3);
    h.audio.stop();
    h.audio.dispose();
    expect(h.sources[0]!.stop).not.toHaveBeenCalled();
    expect(h.sources[1]!.stop).toHaveBeenCalledOnce();
    for (const node of h.sources) expect(node.disconnect).toHaveBeenCalledOnce();
    expect(h.track.stop).toHaveBeenCalledOnce();
    expect(h.destination.disconnect).toHaveBeenCalledOnce();
    expect(h.port.postMessage).toHaveBeenLastCalledWith({ ...id, type: "pm:bridge:recording_audio", action: "stop" });
    h.expectReleased();
  });

  it("rejects stale identity, pre-start packets, unknown status, and a superseded port", () => {
    const h = harness();
    const foreign = [{ sessionId: "old" }, { epoch: 1 }, { recordingId: 4 }];
    for (const fields of foreign) h.status("started", fields);
    h.status("something");
    h.pcm();
    expect(h.context.createMediaStreamDestination).not.toHaveBeenCalled();
    h.status("started");
    for (const fields of foreign) {
      h.pcm(0, fields);
      h.status("muted", fields);
    }
    expect(h.sources).toHaveLength(0);
    h.pcm();
    h.invalidate();
    h.pcm(50);
    expect(h.sources).toHaveLength(1);
    h.expectReleased();
  });

  it("validates timestamps, complete bounded samples, channel count and the game clock rate", () => {
    const h = harness();
    h.status("started");
    for (const timestamp of [-1, Infinity, NaN, 65000]) h.pcm(timestamp);
    for (const sampleRate of [0, 7999, 44100.1, 48001, NaN, "48000"]) h.pcm(0, { sampleRate });
    for (const channels of [0, 2, 3, "1"]) h.pcm(0, { channels });
    for (const samples of [new Float32Array(1023), new Float32Array(1025).subarray(1),
      new Float32Array(new SharedArrayBuffer(4096)), new Uint8Array(1024), ...[NaN, Infinity, -1.01, 1.1]
        .map(value => new Float32Array(1024).fill(value))]) h.pcm(0, { samples });
    expect(h.buffers).toHaveLength(0);
    h.context.currentTime += 0.13;
    h.pcm(0, { sampleRate: 8000 });
    h.pcm(128, { sampleRate: 44100 });
    expect(h.buffers).toHaveLength(1);
    h.audio.cancel();
    h.expectReleased();
  });

  it("caps each rolling second at 50 packets and recovers after the window", () => {
    const h = harness();
    h.status("started");
    for (let i = 0; i < 52; i++) {
      h.context.currentTime = 10 + i * 1024 / 48000;
      h.pcm(i * 1024 / 48);
    }
    expect(h.sources).toHaveLength(50);
    vi.advanceTimersByTime(1000);
    h.pcm(52 * 1024 / 48);
    expect(h.sources).toHaveLength(51);
    h.audio.dispose();
    h.expectReleased();
  });

  it.each(["muted", "unsupported", "timeout", "cancelled", "stopped"])("drops queued audio on %s and never restarts", status => {
    const h = harness();
    h.status("started");
    h.pcm();
    h.status(status);
    h.status("started");
    h.pcm(50);
    expect(h.sources).toHaveLength(1);
    expect(h.sources[0]!.stop).toHaveBeenCalledOnce();
    expect(h.track.stop).toHaveBeenCalledOnce();
    h.expectReleased();
  });

  it.each(["cancel", "dispose", "close", "messageerror", "suspended", "timeout"])("settles pending startup on %s", async reason => {
    const h = harness();
    if (reason === "timeout") vi.advanceTimersByTime(3000);
    else if (reason === "suspended") { h.context.state = "suspended"; h.status("started"); }
    else if (reason === "cancel" || reason === "dispose") h.audio[reason]();
    else h.port.dispatchEvent(new Event(reason));
    expect(await h.audio.ready).toBeNull();
    h.status("started");
    expect(h.context.createMediaStreamDestination).not.toHaveBeenCalled();
    h.expectReleased();
  });

  it("limits even a responsive tap to 65 seconds", () => {
    const h = harness();
    h.status("started");
    vi.advanceTimersByTime(65_000);
    h.expectReleased();
  });
});
