import { afterEach, expect, it, vi } from "vitest";
import { createCloudStudioTransport } from "@pressmake/studio-ui/runtime";
import { openCreate } from "../../src/create/index.js";
import { createMockDomEnvironment } from "./dom-harness.js";

const releaseId = "pixel0000001";
const url = new URL("https://play.bigsmart.cc/create?remix=" + releaseId + "&lang=en");
const source = {
  releaseId, title: "Moon", engine: "phaser-2d", coreAction: "Jump",
  expectedManifestDigest: "9".repeat(64), allowed: true, editableSnapshot: true,
} as const;
const copy = '[data-testid="remix-fork-btn"]';
const status = '[role="status"]';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it.each(["headers", "body"])("bounds stalled %s even when fetch ignores abort", async phase => {
  vi.useFakeTimers();
  const { root, asRoot } = createMockDomEnvironment();
  const headers = gate(), body = gate();
  const response = Response.json({ ok: true, data: source });
  const text = response.text.bind(response);
  const read = vi.spyOn(response, "text").mockImplementation(async () => {
    await body.wait;
    return text();
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    await headers.wait;
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  const onMounted = vi.fn();
  const opened = openCreate(asRoot, url, { onMounted });
  const signal = fetch.mock.calls[0]![1]!.signal!;
  const remove = vi.spyOn(signal, "removeEventListener");
  expect(root.querySelector(status)?.textContent).toBe("Checking remix availability");
  expect(root.textContent).not.toContain("%");
  expect(root.querySelector(copy)).toBeNull();
  await vi.advanceTimersByTimeAsync(4_000);
  if (phase === "body") headers.release();
  await vi.advanceTimersByTimeAsync(3_999);
  expect(read).toHaveBeenCalledTimes(phase === "body" ? 1 : 0);
  expect(signal.aborted).toBe(false);
  expect(root.querySelector("a")).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await opened;
  expect(signal.aborted).toBe(true);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  expect(root.querySelector(status)?.textContent).toBe("Could not check remix availability.");
  const retry = root.querySelector("a")!;
  expect(retry.textContent).toBe("Retry");
  expect(retry.getAttribute("href")).toBe(url.pathname + url.search);
  headers.release();
  body.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(root.querySelector("a")).toBe(retry);
  expect(onMounted).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
});

it.each(["navigate", "pagehide"])("ignores a late grant after %s without clearing the next route", async action => {
  vi.useFakeTimers();
  const { doc, root, asRoot } = createMockDomEnvironment();
  const win = new EventTarget();
  Object.assign(doc, { defaultView: win });
  const remove = vi.spyOn(win, "removeEventListener");
  const pending = gate(), navigation = new AbortController();
  const read = vi.fn(async (_release: string, _signal: AbortSignal) => {
    await pending.wait;
    return { ...source, contextualPromptStarter: "Jump higher" };
  });
  const onMounted = vi.fn();
  const options = { fetchRemixProvenance: read, signal: navigation.signal, onMounted };
  const opened = openCreate(asRoot, url, options);
  const signal = read.mock.calls[0]![1];
  if (action === "pagehide") win.dispatchEvent(new Event("pagehide"));
  else navigation.abort();
  root.textContent = "Next page";
  const result = await opened;
  if (action === "navigate") expect(result).toBe(404);
  expect(signal.aborted).toBe(true);
  expect(remove).toHaveBeenCalledWith("pagehide", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  pending.release();
  await vi.advanceTimersByTimeAsync(8_001);
  navigation.abort();
  expect(await openCreate(asRoot, url, options)).toBe(404);
  expect(root.textContent).toBe("Next page");
  expect(read).toHaveBeenCalledOnce();
  expect(onMounted).not.toHaveBeenCalled();
});

it("keeps an explicit lookup authoritative even with a readerless test transport", async () => {
  const { root, asRoot } = createMockDomEnvironment();
  const { fetchRemixProvenance: _unused, ...transport } = createCloudStudioTransport();
  const read = vi.fn().mockResolvedValue(null);
  const onMounted = vi.fn();
  await openCreate(asRoot, url, { transport, fetchRemixProvenance: read, onMounted });
  expect(read).toHaveBeenCalledExactlyOnceWith(releaseId, expect.any(AbortSignal));
  expect(root.querySelector(status)?.textContent).toContain("does not allow");
  expect(root.querySelector(copy)).toBeNull();
  expect(onMounted).not.toHaveBeenCalled();
});

it.each([
  ["forbidden", 403, source],
  ["missing", 404, source],
  ["wrong release", 200, { ...source, releaseId: "game00000001" }],
  ["malformed", 200, { ...source, expectedManifestDigest: "invalid" }],
  ["revoked", 200, { ...source, allowed: false }],
  ["no snapshot", 200, { ...source, editableSnapshot: false }],
] as const)("does not offer a starter or blank creation for a %s source", async (_, code, data) => {
  vi.useFakeTimers();
  const { root, asRoot } = createMockDomEnvironment();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data, { status: code }));
  vi.stubGlobal("fetch", fetch);
  const onMounted = vi.fn();
  await openCreate(asRoot, url, { onMounted });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    url.origin + "/api/v1/play/releases/" + releaseId + "/remix", expect.objectContaining({ method: "GET" }));
  expect(vi.getTimerCount()).toBe(0);
  expect(root.querySelector(status)?.textContent).toBe("This release does not allow editable remixing.");
  expect(root.querySelector(copy)).toBeNull();
  expect(root.querySelector('[data-testid="composer-submit"]')).toBeNull();
  expect(onMounted).not.toHaveBeenCalled();
});

it.each([null, { releaseId: "game00000001" }, { allowed: "false" }, { expectedManifestDigest: "" }])(
  "checks injected grants independently of the cloud decoder (%j)", async patch => {
    const { root, asRoot } = createMockDomEnvironment();
    const transport = createCloudStudioTransport();
    transport.fetchRemixProvenance = vi.fn().mockResolvedValue(patch &&
      { ...source, contextualPromptStarter: "Jump higher", ...patch });
    const onMounted = vi.fn();
    await openCreate(asRoot, url, { transport, onMounted });
    expect(root.querySelector(status)?.textContent).toContain("does not allow");
    expect(root.querySelector(copy)).toBeNull();
    expect(onMounted).not.toHaveBeenCalled();
  });

it("does not open a template for a malformed remix URL", async () => {
  const { root, asRoot } = createMockDomEnvironment();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await openCreate(asRoot, new URL("/create?remix=bad&template=pixel-dash", url));
  expect(root.querySelector(status)?.textContent).toContain("does not allow");
  expect(fetch).not.toHaveBeenCalled();
});
