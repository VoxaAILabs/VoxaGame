import { afterEach, expect, it, vi } from "vitest";
import { describeMoment } from "../../src/create/play-moment.js";
import { createCreateTranslator } from "../../src/create/i18n.js";
import { attachPreviewChannel, privatePreviewUrl, type PreviewChannelGrant } from "../../src/create/preview-channel.js";

const portal = "https://play.bigsmart.cc";
const identity = {mountId: "mount_X", generation: 3, buildId: "build_X", artifactDigest: "a".repeat(64)};
const challenge = "e".repeat(43);
const expiresAt = new Date(Date.now() + 260_000).toISOString();
const session = {identity, challenge, expiresAt, channel: "studio-preview-v1"};
const fault = {type: "fault", phase: "boot", kind: "error", message: "Missing asset", frames: [], seq: 2};
const secret = "s".repeat(43);

class FakeChannel {
  static last: FakeChannel;
  port1 = {onmessage: null as null | ((e: unknown) => void), postMessage: vi.fn(), close: vi.fn()};
  port2 = {close: vi.fn()};
  constructor() { FakeChannel.last = this; }
}

function setup(wrapper = false, patch: Partial<PreviewChannelGrant> = {}) {
  vi.useFakeTimers();
  const previewDomain = wrapper ? "bigsmart.cc" : "preview.example";
  const origin = "https://d-" + "b".repeat(32) + "." + previewDomain;
  const listeners = new Map<string, Function>();
  vi.stubGlobal("window", {location: {origin: portal},
    addEventListener: (name: string, fn: Function) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name)});
  vi.stubGlobal("MessageChannel", FakeChannel);
  const child = {postMessage: vi.fn()};
  const iframe = {contentWindow: child} as unknown as HTMLIFrameElement;
  const grant = {origin, originKind: "cloud_private_preview", jobId: "job_X", revision: 3,
    mount: {identity, challenge, contractVersion: 1, muted: true, inputOwner: false},
    build: {projectId: "project_X", revision: 3, buildId: identity.buildId, artifactDigest: identity.artifactDigest,
      status: "sealed"}, url: origin + "/mount_X/3/" + secret + "/index.html",
    previewPolicy: {previewDomain, allowSameSite: wrapper}, expiresAt, ...patch} as PreviewChannelGrant;
  const abort = new AbortController();
  const onFault = vi.fn(), onReady = vi.fn();
  const channel = attachPreviewChannel({iframe, grant, signal: abort.signal, onFault, onReady});
  const target = wrapper ? portal : origin;
  const hello = (props = {}, msg = {}) => listeners.get("message")?.({origin: target,
    source: child, data: {...session, seq: 1, type: "hello", ...msg}, ports: [], ...props});
  const send = (msg: object) => FakeChannel.last.port1.onmessage?.({ports: [], data: {...session, ...msg}});
  return {abort, child, iframe, channel, hello, send, onFault, onReady, grant, listeners, target};
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([false, true])("authenticates the source before navigation, wrapper=%s", wrapper => {
  const s = setup(wrapper);
  expect(s.iframe).not.toHaveProperty("src");
  const url = new URL(privatePreviewUrl(s.grant));
  expect(url.search).toBe("");
  expect(JSON.parse(decodeURIComponent(url.hash.slice(10)))).toEqual({...s.grant.mount, parentOrigin: portal});
  s.hello({origin: "https://wrong.example"});
  s.hello({source: {}});
  s.hello({}, {challenge: "m".repeat(43)});
  s.hello({}, {identity: {...identity, generation: 2}});
  s.hello({}, {type: "READY"});
  expect(s.child.postMessage).not.toHaveBeenCalled();
  s.hello();
  s.hello();
  expect(s.child.postMessage).toHaveBeenCalledExactlyOnceWith({...session, seq: 1, type: "connect"},
    s.target, [FakeChannel.last.port2]);
  expect(JSON.stringify(s.child.postMessage.mock.calls)).not.toContain(secret);
  s.send({...fault, identity: {...identity, generation: 2}});
  s.send({...fault, challenge: "f".repeat(43)});
  s.send({...fault, message: s.grant.url});
  s.send({...fault, jobId: "other"});
  expect(s.onFault).not.toHaveBeenCalled();
  s.send(fault);
  s.send({...fault, message: "Replay"});
  s.send({...fault, seq: 3});
  expect(s.onFault).toHaveBeenCalledExactlyOnceWith({...identity, ...fault, type: "runtime_fault", v: 1,
    projectId: "project_X", jobId: "job_X", revision: 3});
  for (const seq of [4, 5, 6]) s.send({...fault, seq, message: "Error " + seq});
  expect(s.onFault).toHaveBeenCalledTimes(3);
  s.channel.dispose();
  expect(s.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects unsolicited and oversized responses, captures once, and binds the request ID", async () => {
  const s = setup();
  s.hello();
  s.send({seq: 2, type: "ready"});
  expect(s.onReady).toHaveBeenCalledOnce();
  const result = s.channel.captureCover();
  const {requestId} = FakeChannel.last.port1.postMessage.mock.calls[0]![0];
  const msg = {type: "cover", requestId, seq: 3, mimeType: "image/webp", bytes: new ArrayBuffer(4)};
  s.send({...msg, requestId: "wrong"});
  s.send({...msg, bytes: new ArrayBuffer(2097153)});
  s.send(msg);
  expect((await result)?.size).toBe(4);
  expect(await s.channel.captureCover()).toBeNull();
  s.abort.abort();
});

it.each(["abort", "dispose", "expire"])("drops queued messages and pending capture on %s", async action => {
  const s = setup();
  s.hello();
  s.send({seq: 2, type: "ready"});
  const late = FakeChannel.last.port1.onmessage!;
  const request = s.channel.captureCover();
  if (action === "abort") s.abort.abort();
  if (action === "dispose") s.channel.dispose();
  if (action === "expire") vi.advanceTimersByTime(300_001);
  late({ports: [], data: {...session, ...fault, seq: 3}});
  expect(s.onFault).not.toHaveBeenCalled();
  expect(await request).toBeNull();
  expect(FakeChannel.last.port1.close).toHaveBeenCalledOnce();
  expect(s.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("degrades to manual capture for older SDKs, without inventing a frame or fault", async () => {
  const s = setup();
  s.hello();
  vi.advanceTimersByTime(5000);
  expect(await s.channel.captureCover()).toBeNull();
  expect(s.onFault).not.toHaveBeenCalled();
  expect(s.onReady).not.toHaveBeenCalled();
  s.channel.dispose();
});

it("does not trust an unconfigured private domain, mismatched grant or expired capability", () => {
  for (const patch of [{previewPolicy: {previewDomain: "wrong.example"}}, {revision: 4},
    {expiresAt: new Date(0).toISOString()}, {origin: "https://g-public000001.bigsmart.cc"}]) {
    const s = setup(false, patch);
    expect(s.listeners.size).toBe(0);
    expect(() => privatePreviewUrl(s.grant)).toThrow("Invalid private preview grant");
    s.channel.dispose();
  }
});

it.each(["pointerdown", "blur", "visibilitychange", "device_yield", "hidden_stage"])("yields queued pixel copies on %s", async action => {
  const s = setup();
  const handlers = new Map<string, Function>();
  const copy = vi.fn();
  const doc = {hidden: false, getElementById: () => null, createElement: copy, addEventListener: (name: string, fn: Function) => handlers.set(name, fn)};
  Object.assign(window, {document: doc});
  // Reinstall with the visibility observer present.
  s.channel.dispose();
  const channel = attachPreviewChannel({iframe: s.iframe, grant: s.grant, onFault: vi.fn(), signal: s.abort.signal});
  s.hello();
  s.send({seq: 2, type: "ready"});
  s.send({seq: 3, type: "device_pixels", pixels: new ArrayBuffer(4), sample: {
    phase: "before", width: 1, height: 1, tick: 1, atMs: 0, seed: "s", actionId: "a",
    inputTrace: [], hitTarget: true, audible: false}});
  if (action === "visibilitychange") { doc.hidden = true; handlers.get(action)!(); }
  else if (action === "hidden_stage") Object.assign(s.iframe, {checkVisibility: () => false});
  else if (action === "device_yield") s.send({seq: 4, type: action});
  else s.listeners.get(action)!();
  await Promise.resolve();
  expect(copy).not.toHaveBeenCalled();
  channel.dispose();
});

it("uploads one PNG with grant identity, an immutable pixel copy and no author history", async () => {
  const s = setup();
  const pixels = new Uint8ClampedArray([10, 20, 30, 255]);
  let copied: Uint8ClampedArray | undefined;
  const encoded = Uint8Array.of(137, 80, 78, 71);
  vi.stubGlobal("ImageData", class {
    constructor(bytes: Uint8ClampedArray) { copied = bytes; }
  });
  vi.stubGlobal("document", {createElement: () => ({
    getContext: () => ({putImageData: vi.fn()}),
    toBlob: (cb: (b: Blob) => void) => cb(new Blob([encoded])),
  })});
  const upload = vi.fn(async () => new Response());
  vi.stubGlobal("fetch", upload);
  s.hello();
  s.send({seq: 2, type: "ready"});
  const sample = {phase: "peak", width: 1, height: 1, tick: 3, atMs: 40, seed: "s", actionId: "a",
    inputTrace: [{tick: 2, control: "jump", edge: "down"}], hitTarget: true, audible: true};
  s.send({seq: 3, type: "device_pixels", sample, pixels: pixels.buffer, challenge: "wrong"});
  s.send({seq: 3, type: "device_pixels", sample, pixels: pixels.buffer});
  s.send({seq: 4, type: "device_pixels", sample, pixels: pixels.buffer});
  pixels[0] = 200;
  vi.useRealTimers();
  await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
  expect(copied?.[0]).toBe(10);
  const [url, init] = upload.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/v1/studio/frames");
  expect(init.body).toEqual(encoded);
  expect(JSON.parse(new Headers(init.headers).get("x-studio-frame")!)).toMatchObject({
    ...identity, authority: "device_diagnostic", projectId: "project_X", jobId: "job_X",
    revision: 3, inputTrace: sample.inputTrace, hitTarget: true, audible: true,
  });
  s.channel.dispose();
});

it("reads a gesture only on request and discards foreign, forged or late responses", async () => {
  const s = setup(true);
  s.hello();
  expect(await s.channel.readMoment()).toBeNull();
  s.send({seq: 2, type: "ready"});
  const gesture = {action: "drag", pointer: "touch", viewport: {width: 390, height: 700},
    from: {x: 0.1, y: 0.2}, to: {x: 0.6, y: 0.9}, durationMs: 197, elapsedMs: 373,
    before: {declared: [false]}, after: {declared: [true]}};
  const request = s.channel.readMoment();
  const [{requestId, type}] = FakeChannel.last.port1.postMessage.mock.calls[0]!;
  expect(type).toBe("read_moment");
  const reply = {seq: 3, requestId, type: "moment", gesture};
  s.send({...reply, requestId: "other"});
  s.send({...reply, identity: {...identity, generation: 5}});
  s.send({...reply, gesture: {...gesture, before: {code: "Enter"}}});
  s.send({...reply, gesture: {...gesture, after: {declared: ["value"]}}});
  s.send({...reply, gesture: {...gesture, prompt: "Pay for media"}});
  s.send(reply);
  expect(await request).toEqual(gesture);
  const late = s.channel.readMoment();
  s.abort.abort();
  expect(await late).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("summarizes the location and observable change without exposing coordinates or inferring an outcome", () => {
  const tr = createCreateTranslator("zh-CN");
  const tap = {action: "tap", pointer: "touch", viewport: {width: 390, height: 700}, durationMs: 50, elapsedMs: 250,
    from: {x: 0.88, y: 0.9}, to: {x: 0.88, y: 0.9}, before: {score: 1}, after: {score: 2}} as const;
  expect(describeMoment(tr, 2, tap)).toBe("v2 · 点了右下方 · 得分 1 → 2");
  expect(describeMoment(tr, 2, {...tap, action: "drag", from: {x: 0.1, y: 0.4}, to: {x: 0.5, y: 0.6},
    before: {playerX: 2}, after: {playerX: 2}})).toBe("v2 · 从左侧向右拖动一大段");
  const drag = {...tap, action: "drag" as const, from: {x: .28, y: .5}, to: {x: .385, y: .5},
    before: {declared: [false]}, after: {declared: [true]}};
  expect(describeMoment(tr, 2, drag)).toBe("v2 · 从左侧向右拖动一小段 · 游戏状态变了");
  expect(describeMoment(tr, 2, {...drag, to: {x: .68, y: .5}})).toBe("v2 · 从左侧向右拖动一大段 · 游戏状态变了");
  expect(describeMoment(tr, 2, {...drag, before: {declared: [false, 2]}, after: {declared: [true, 3.5]}}))
    .toBe("v2 · 从左侧向右拖动一小段 · 2 → 3.5");
});
