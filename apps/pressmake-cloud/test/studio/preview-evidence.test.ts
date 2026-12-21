import { runInNewContext } from "node:vm";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateSafeRelativeArtifactPath } from "@pressmake/cloud-contract";
import { sha256Hex } from "../../src/auth/pkce.js";
import { buildFileKey } from "../../src/studio/builds.js";
import { PRELUDE_PATH } from "../../src/studio/preview-prelude.js";
import {
  putCover, readBoundCover, readBoundDiagnostic, revoke, saveRuntimeFault, serveCover, servePreviewRelay,
} from "../../src/studio/preview.js";
import { api, context, data, harness, owner, portal, sealed, template, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => { h = await harness(); h.clock.set(new Date()); });
afterEach(() => {
  vi.restoreAllMocks();
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

// Baseline JPEG and simple VP8, both encoded from the same opaque 160x90 RGB image.
const jpeg = Buffer.from("/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCABaAKADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQAmEcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//2Q==", "base64");
const webp = Buffer.from("UklGRmIAAABXRUJQVlA4IFYAAABwBgCdASqgAFoAPm02mUmkIyKhIIgAgA2JaW7hdJlwAAFZ2IvEFRz2xF4gqOe2IvEFRz2xF4gqOe2Iu7AA/v2ST//4DdfFtMv//kGPJT0NZrgAAAAAAA==", "base64");

function png(width = 160, extra = "") {
  function chunk(name: string, contents: Buffer) {
    const block = Buffer.alloc(contents.length + 12);
    block.writeUInt32BE(contents.length);
    block.write(name, 4);
    contents.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(90, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    ...(extra ? [chunk(extra, Buffer.alloc(8))] : []),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 3 + 1) * 90))), chunk("IEND", Buffer.alloc(0))]);
}

async function prepare(wrapper = false) {
  if (wrapper) Object.assign(h.env, {PREVIEW_DOMAIN: "bigsmart.cc", PREVIEW_ALLOW_SAME_SITE: "1",
    PREVIEW_HOST_PREFIX: "px7m4k"});
  const ctx = context(h);
  const {lease, src} = await template(h);
  const build = await sealed(h, lease, src);
  const {buildId, projectId, revision} = build;
  const grant = await data(api(h, "/builds/" + buildId + "/preview", {}));
  const {mountId, generation} = grant.mount.identity;
  const fault = {v: 1, type: "runtime_fault", ...grant.mount.identity, revision, projectId,
    jobId: lease.jobId, seq: 1, kind: "error", phase: "boot", message: "Boot failed",
    frames: [{file: "index.html", line: 1, col: 4}]};
  const base = portal + "/api/v1/studio/projects/" + projectId;
  const query = "?revision=" + revision + "&buildId=" + buildId;
  const auto = "&mountId=" + mountId + "&generation=" + generation;
  const upload = (bytes: Uint8Array = webp, type = "image/webp", suffix = "") => new Request(
    base + "/covers" + query + suffix, {method: "POST", body: new Uint8Array(bytes), headers: {"content-type": type}});
  const cover = (suffix = "") => new Request(base + "/cover" + suffix);
  const cancel = () => revoke(ctx, mountId, generation);
  // The A1 migration is independent of this lane. Exercise both layouts.
  const columns = h.db.sqlite.prepare("PRAGMA table_info(studio_projects)").all();
  if (!columns.some(c => c.name === "archived_at")) h.db.sqlite.exec(
    "ALTER TABLE studio_projects ADD COLUMN archived_at TEXT; ALTER TABLE studio_projects ADD COLUMN cover_blob_digest TEXT;");
  return {ctx, buildId, projectId, revision, grant, fault, upload, cover, auto, cancel};
}

function scriptScope() {
  const listeners = new Map<string, Function>();
  const parent = {postMessage: vi.fn()};
  const scope = {
    addEventListener: (name: string, fn: Function) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
    parent, top: parent, URL, TextEncoder, setTimeout: vi.fn(), clearTimeout: vi.fn(),
  };
  return {scope, parent, listeners};
}

it("serves the parser-blocking prelude only under a live grant, preserving sealed bytes and HEAD", async () => {
  const {grant, buildId, cancel} = await prepare();
  const key = buildFileKey(owner, buildId, "index.html");
  const sealedHtml = await (await h.bucket.get(key))!.text();
  expect(validateSafeRelativeArtifactPath(PRELUDE_PATH).ok).toBe(false);
  const script = new URL(PRELUDE_PATH, grant.url).href;
  for (const url of [grant.url, script]) {
    const get = await h.fetch(url);
    const head = await h.fetch(url, {method: "HEAD"});
    expect([get.status, head.status]).toEqual([200, 200]);
    expect(get.headers.get("content-length")).toBeNull();
    expect(head.headers.get("content-length")).toBeNull();
    expect(await head.text()).toBe("");
    const text = await get.text();
    if (url === grant.url) expect(text).toBe('<!doctype html><script src="./' + PRELUDE_PATH + '"></script>' + sealedHtml);
    expect(text).not.toContain(new URL(grant.url).pathname.split("/")[3]);
    expect((await h.fetch(url + "?token=bad")).status).toBe(404);
  }
  expect(await (await h.bucket.get(key))!.text()).toBe(sealedHtml);
  await cancel();
  expect((await h.fetch(script)).status).toBe(404);
});

it("delivers early faults before SDK init, redacts secrets, verifies the port and tears down", async () => {
  const {grant} = await prepare();
  const script = await (await h.fetch(new URL(PRELUDE_PATH, grant.url).href)).text();
  const {parent, listeners, scope} = scriptScope();
  const location = new URL(grant.url);
  location.hash = "voxaPlay=" + encodeURIComponent(JSON.stringify({...grant.mount, parentOrigin: portal}));
  const window = {};
  runInNewContext(script, {...scope, window, location});
  const [hello, target] = parent.postMessage.mock.calls[0]!;
  expect(target).toBe(portal);
  const filename = new URL("assets/chunk.js", location).href;
  listeners.get("error")!({target: window, message: grant.url, filename, lineno: 7, colno: 19});
  listeners.get("unhandledrejection")!({reason: {message: "Missing actor", stack: "Error\n at start (" + filename + ":8:4)"}});
  listeners.get("webglcontextlost")!();
  listeners.get("webglcontextlost")!();
  listeners.get("error")!({target: {}});
  const port = {postMessage: vi.fn(), close: vi.fn()};
  const connect = {origin: portal, source: parent, data: {...hello, type: "connect"}, ports: [port]};
  const receive = listeners.get("message")!;
  receive({...connect, origin: "https://bad.example"});
  receive({...connect, source: {}});
  receive({...connect, data: {...connect.data, challenge: "wrong"}});
  expect(port.postMessage).not.toHaveBeenCalled();
  receive(connect);
  const reports = port.postMessage.mock.calls.map(([m]) => m);
  expect(reports).toHaveLength(3);
  expect(reports[0]).toMatchObject({seq: 2, phase: "boot", kind: "error", message: "Runtime error",
    frames: [{file: "assets/chunk.js", line: 7, col: 19}]});
  expect(reports[1]).toMatchObject({kind: "rejection", frames: [{file: "assets/chunk.js", line: 8, col: 4}]});
  expect(reports[2].kind).toBe("webgl");
  expect(JSON.stringify(reports)).not.toContain("https://");
  listeners.get("pagehide")!();
  expect(listeners.size).toBe(0);
  expect(port.close).toHaveBeenCalledOnce();
});

it("restores the HUD for a sealed game using legacy cover events only during the requested capture", async () => {
  const {grant} = await prepare();
  const script = await (await h.fetch(new URL(PRELUDE_PATH, grant.url).href)).text();
  const {parent, listeners, scope} = scriptScope();
  const location = new URL(grant.url);
  location.hash = "voxaPlay=" + encodeURIComponent(JSON.stringify({...grant.mount, parentOrigin: portal}));
  const window = {} as {__VOXA_PRIVATE_PREVIEW__: (...args: unknown[]) => {frame(): void}};
  runInNewContext(script, {...scope, window, location});
  const [hello] = parent.postMessage.mock.calls[0]!;
  const port = {postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn()};
  listeners.get("message")!({origin: portal, source: parent, data: {...hello, type: "connect"}, ports: [port]});
  const name = "pressmake:capture-clean-cover";
  const flags: unknown[] = [];
  window.__VOXA_PRIVATE_PREVIEW__(grant.mount.identity, grant.mount.challenge, portal, {
    async capture(requestId: string) {
      for (const hidden of [true, false]) {
        const detail = {requestId, hidden, active: undefined};
        listeners.get(name)!({detail});
        flags.push(detail.active);
      }
    },
  }).frame();
  await port.onmessage({data: {...hello, seq: 2, type: "capture_cover", requestId: "frame"}, ports: []});
  expect(flags).toEqual([true, false]);
  expect(listeners.has(name)).toBe(false);
});

it("pins the wrapper to the only trusted script and authenticates both relay legs", async () => {
  const {grant} = await prepare(true);
  const {mountId, generation} = grant.mount.identity;
  const response = await h.fetch(portal + "/create/preview/" + mountId + "/" + generation,
    {headers: {authorization: "Bearer " + owner}});
  const path = "/create/preview-relay.js";
  expect(response.headers.get("content-security-policy")!.split("; ")).toContain("script-src " + portal + path);
  const html = await response.text();
  expect(html.match(/<script[^>]*>/g)).toEqual(['<script src="' + path + '">']);
  expect(html).not.toContain(new URL(grant.url).pathname.split("/")[3]);
  const script = await servePreviewRelay(new Request(portal + path)).text();
  expect(servePreviewRelay(new Request(portal + path + "?x")).status).toBe(404);
  const {parent, listeners, scope} = scriptScope();
  const child = {postMessage: vi.fn()};
  const dataset = Object.fromEntries([...html.matchAll(/data-([a-z-]+)="([^"]+)"/g)]
    .map(m => [m[1]!.replace("preview-origin", "previewOrigin"), m[2]]));
  runInNewContext(script, {...scope, window: {}, location: new URL(portal), document: {
    querySelector: () => ({dataset, contentWindow: child})}});
  const receive = listeners.get("message")!;
  const hello = {type: "hello", channel: "studio-preview-v1", seq: 1, identity: grant.mount.identity,
    expiresAt: grant.expiresAt, challenge: grant.mount.challenge};
  const inbound = {data: hello, source: child, origin: new URL(grant.url).origin, ports: []};
  receive({...inbound, source: {}});
  receive({...inbound, origin: portal});
  expect(parent.postMessage).not.toHaveBeenCalled();
  receive(inbound);
  expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(hello, portal);
  const connect = {data: {...hello, type: "connect"}, ports: [{}], origin: portal, source: parent};
  receive({...connect, origin: inbound.origin});
  receive({...connect, source: child});
  receive({...connect, data: {...connect.data, challenge: "a".repeat(43)}});
  expect(child.postMessage).not.toHaveBeenCalled();
  receive(connect);
  expect(child.postMessage).toHaveBeenCalledExactlyOnceWith(connect.data, inbound.origin, connect.ports);
  expect(listeners.size).toBe(0);
});

it("binds evidence to the active owner, revision, granted job and sealed bundle only", async () => {
  const {ctx, projectId, revision, fault, cancel} = await prepare();
  for (const patch of [{jobId: "other"}, {projectId: "other"}, {revision: 9}, {generation: 9}, {message: "secret=abc"},
    {frames: [{file: "missing.js", line: 1, col: 4}]}, {authority: "trusted_checker"}]) {
    await expect(saveRuntimeFault(ctx, projectId, {...fault, ...patch})).rejects.toThrow();
  }
  await expect(saveRuntimeFault(context(h, viewer), projectId, fault)).rejects.toThrow();
  const {diagnosticId, expiresAt} = await saveRuntimeFault(ctx, projectId, fault);
  expect(Date.parse(expiresAt)).toBeGreaterThan(+ctx.now());
  expect(await readBoundDiagnostic(ctx, projectId, revision, diagnosticId)).toEqual(fault);
  await expect(readBoundDiagnostic(ctx, projectId, 99, diagnosticId)).rejects.toThrow();
  await expect(readBoundDiagnostic(context(h, viewer), projectId, revision, diagnosticId)).rejects.toThrow();
  expect(h.db.sqlite.prepare("SELECT * FROM studio_checks").all()).toHaveLength(0);
  await cancel();
  await expect(readBoundDiagnostic(ctx, projectId, revision, diagnosticId)).rejects.toThrow();
});

it("serializes concurrent replays and caps each mount at three distinct faults", async () => {
  const {ctx, projectId, fault} = await prepare();
  const submit = (seq: number, message = "Fault " + seq) => saveRuntimeFault(ctx, projectId, {...fault, seq, message});
  const initial = await Promise.allSettled([submit(1), submit(1)]);
  expect(initial.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await expect(submit(1, "Another")).rejects.toThrow();
  await expect(submit(2, "Fault 1")).rejects.toThrow();
  await submit(3);
  await submit(4);
  await expect(submit(5)).rejects.toThrow();
});

it.each([["image/webp", webp], ["image/jpeg", jpeg], ["image/png", png()]] as const)(
  "binds static %s bytes by digest and serves only the committed owner cover", async (mime, bytes) => {
    const {ctx, projectId, buildId, revision, upload, cover, auto} = await prepare();
    const {coverId} = await putCover(ctx, projectId, upload(bytes, mime, auto));
    expect(coverId).toBe(await sha256Hex(bytes));
    expect(await putCover(ctx, projectId, upload(bytes, mime))).toEqual({coverId});
    const read = await readBoundCover(ctx, projectId, revision, buildId, coverId);
    expect(read).toMatchObject({mimeType: mime, width: 160, height: 90});
    await expect(readBoundCover(ctx, projectId, revision + 1, buildId, coverId)).rejects.toThrow();
    await expect(serveCover(ctx, projectId, cover())).rejects.toThrow();
    h.db.sqlite.prepare("UPDATE studio_projects SET cover_blob_digest=? WHERE project_id=?").run(coverId, projectId);
    const response = await serveCover(ctx, projectId, cover("?digest=" + coverId));
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    await expect(serveCover(ctx, projectId, cover("?digest=old"))).rejects.toThrow();
    await expect(serveCover(context(h, viewer), projectId, cover())).rejects.toThrow();
  });

it("rejects wrong MIME, malformed, non-wide, animated, metadata, trailing and oversized covers", async () => {
  const {ctx, projectId, upload} = await prepare();
  for (const request of [upload(webp, "image/png"), upload(webp.subarray(0, 32)), upload(png(170), "image/png"),
    upload(png(160, "acTL"), "image/png"), upload(png(160, "tEXt"), "image/png"),
    upload(Buffer.concat([jpeg, Buffer.from("extra")]), "image/jpeg"),
    upload(Buffer.concat([webp, Buffer.from("extra")])), upload(Buffer.alloc(2097153)),
    upload(webp, "image/webp", "&mountId=missing"), upload(webp, "image/webp", "&revision=2")]) {
    await expect(putCover(ctx, projectId, request)).rejects.toThrow();
  }
  await expect(putCover(context(h, viewer), projectId, upload())).rejects.toThrow();
});

it("rechecks grants after R2 operations and refuses mid-read revocation", async () => {
  const {ctx, projectId, grant, upload, auto, cancel} = await prepare();
  const get = h.bucket.get.bind(h.bucket);
  vi.spyOn(h.bucket, "get").mockImplementationOnce(async key => { const result = await get(key); await cancel(); return result; });
  expect((await h.fetch(grant.url)).status).toBe(404);
  await expect(putCover(ctx, projectId, upload(webp, "image/webp", auto))).rejects.toThrow();
});

it("rejects automatic capture revoked during upload, and archived manual targets", async () => {
  const {ctx, projectId, fault, grant, upload, auto, cancel} = await prepare();
  const put = h.bucket.put.bind(h.bucket);
  vi.spyOn(h.bucket, "put").mockImplementationOnce(async (...args) => { await cancel(); return put(...args); });
  await expect(putCover(ctx, projectId, upload(webp, "image/webp", auto))).rejects.toThrow();
  h.db.sqlite.prepare("UPDATE studio_projects SET archived_at=?").run(ctx.now().toISOString());
  await expect(putCover(ctx, projectId, upload())).rejects.toThrow();
  await expect(saveRuntimeFault(ctx, projectId, fault)).rejects.toThrow();
  expect((await h.fetch(grant.url)).status).toBe(404);
});

it("does not return a diagnostic if the grant expires or is revoked while persisting evidence", async () => {
  const {ctx, projectId, fault, cancel} = await prepare();
  const put = h.bucket.put.bind(h.bucket);
  vi.spyOn(h.bucket, "put").mockImplementation(async (...args) => {
    const response = await put(...args);
    if (args[0].includes("/evidence/faults/")) await cancel();
    return response;
  });
  await expect(saveRuntimeFault(ctx, projectId, fault)).rejects.toThrow();
  expect(h.db.sqlite.prepare("SELECT * FROM studio_checks").all()).toHaveLength(0);
});

it("fences expired diagnostic reads and auto covers even when a build remains available", async () => {
  const {ctx, projectId, revision, fault, upload, auto} = await prepare();
  const {diagnosticId} = await saveRuntimeFault(ctx, projectId, fault);
  h.clock.advanceSeconds(301);
  await expect(readBoundDiagnostic(ctx, projectId, revision, diagnosticId)).rejects.toThrow();
  await expect(putCover(ctx, projectId, upload(webp, "image/webp", auto))).rejects.toThrow();
  expect(await putCover(ctx, projectId, upload())).toHaveProperty("coverId");
});

it("rejects a stale pointer or substituted candidate on a bound read", async () => {
  const {ctx, projectId, buildId, revision, upload, cover} = await prepare();
  const {coverId} = await putCover(ctx, projectId, upload());
  await readBoundCover(ctx, projectId, revision, buildId, coverId);
  h.db.sqlite.prepare("UPDATE studio_projects SET cover_blob_digest=?").run(coverId);
  const get = h.bucket.get.bind(h.bucket);
  vi.spyOn(h.bucket, "get").mockImplementationOnce(async key => {
    const result = await get(key);
    h.db.sqlite.exec("UPDATE studio_projects SET cover_blob_digest=NULL");
    return result;
  });
  await expect(serveCover(ctx, projectId, cover())).rejects.toThrow();
  await h.bucket.put(`tenant/${owner}/covers/${projectId}/${revision}/${buildId}/${coverId}`, png());
  await expect(readBoundCover(ctx, projectId, revision, buildId, coverId)).rejects.toThrow();
});
