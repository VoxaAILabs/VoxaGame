import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCloudWorker } from "../../src/index.js";
import { resolveCloudConfig } from "../../src/env.js";
import { provisionRuntime } from "../../src/play/runtime.js";
import { releaseFileKey } from "../../src/storage/r2-store.js";
import type { TestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import { createHarness, portal, seed } from "./seed.js";

let h: TestCloudHarness;
beforeEach(() => { h = createHarness(); });
afterEach(() => { vi.restoreAllMocks(); h.close(); });

it("answers HEAD and conditional reads with metadata alone, including after object loss", async () => {
  const { origin, id } = await seed(h, 1, { bytes: 556888 });
  const url = origin + "/assets/mesh.glb";
  const get = vi.spyOn(h.bucket, "get");
  const head = await h.fetch(url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.body).toBeNull();
  expect(head.headers.get("content-length")).toBe("556888");
  const etag = head.headers.get("etag")!;
  const cached = await h.fetch(url, { headers: { "if-none-match": '"other", W/' + etag, range: "bytes=0-63" } });
  expect(cached.status).toBe(304);
  expect(cached.body).toBeNull();
  await h.bucket.delete(releaseFileKey(id, "assets/mesh.glb"));
  expect((await h.fetch(url, { method: "HEAD" })).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
  expect(h.cache.store.size).toBe(0);
});

it.each([
  { range: { offset: 0, length: 256 }, status: 200 },
  { range: { offset: 0, length: 255 }, status: 404 },
  { range: { offset: 1, length: 256 }, status: 404 },
  { range: { suffix: 256 }, status: 404 },
])("validates R2 range $range on full GET and HEAD requests", async ({ range, status }) => {
  const { origin, id, bytes } = await seed(h, 6);
  const url = origin + "/assets/mesh.glb";
  const key = releaseFileKey(id, "assets/mesh.glb");
  const metadata = (await h.bucket.head(key))!;
  const object = (await h.bucket.get(key))!;
  vi.spyOn(h.bucket, "head").mockResolvedValueOnce({ ...metadata, range });
  vi.spyOn(h.bucket, "get").mockResolvedValueOnce({ ...object, range });

  const head = await h.fetch(url, { method: "HEAD" });
  expect(head.status).toBe(status);
  expect(head.body).toBeNull();
  const get = await h.fetch(url);
  expect(get.status).toBe(status);
  expect(get.headers.has("content-range")).toBe(false);
  if (status === 200) {
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
  } else {
    expect(h.cache.store.size).toBe(0);
  }
});

it("rejects a full R2 span for a partial read and preserves range status codes", async () => {
  const { origin, id, bytes } = await seed(h, 7);
  const url = origin + "/assets/mesh.glb";
  const object = (await h.bucket.get(releaseFileKey(id, "assets/mesh.glb")))!;
  vi.spyOn(h.bucket, "get").mockResolvedValueOnce({ ...object, range: { offset: 0, length: bytes.length } });
  const request = (range: string) => h.fetch(url, { headers: { range } });
  expect((await request("bytes=0-63")).status).toBe(404);
  const partial = await request("bytes=0-63");
  expect(partial.status).toBe(206);
  expect(new Uint8Array(await partial.arrayBuffer())).toEqual(bytes.slice(0, 64));
  expect((await request("bytes=256-")).status).toBe(416);
  expect(h.cache.store.size).toBe(0);
});

it("streams only the requested R2 slice, checks If-Range, and isolates full responses", async () => {
  const { origin, bytes, id } = await seed(h, 2);
  const url = origin + "/assets/mesh.glb";
  const get = vi.spyOn(h.bucket, "get");
  const request = (range: string, validator?: string) => h.fetch(url, {
    headers: { range, ...(validator ? { "if-range": validator } : {}) },
  });
  const first = await request("bytes=0-63");
  expect(first.status).toBe(206);
  expect(first.headers.get("content-range")).toBe("bytes 0-63/256");
  expect(first.headers.get("content-length")).toBe("64");
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(new Uint8Array(await first.arrayBuffer())).toEqual(bytes.slice(0, 64));
  expect(get).toHaveBeenLastCalledWith(releaseFileKey(id, "assets/mesh.glb"), { range: { offset: 0, length: 64 } });
  for (const range of ["bytes=256-", "bytes=-0", "bytes=3-2"]) {
    const error = await request(range);
    expect(error.status).toBe(416);
    expect(error.headers.get("content-range")).toBe("bytes */256");
  }
  expect(get).toHaveBeenCalledTimes(1);
  expect(h.cache.store.size).toBe(0);
  const etag = first.headers.get("etag")!;
  const full = await request("bytes=0-63", "W/" + etag);
  expect(full.status).toBe(200);
  expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);
  for (const range of ["bytes=-8", "bytes=248-", "bytes=248-99999"]) {
    const tail = await request(range, etag);
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 248-255/256");
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.slice(-8));
  }
  const hot = await request("bytes=1-2,4-5");
  expect(hot.status).toBe(200);
  expect(hot.headers.get("x-pm-cache")).toBe("HIT");
  expect(new Uint8Array(await hot.arrayBuffer())).toEqual(bytes);
  expect(h.cache.store.size).toBe(1);
});

it("does not wait for slow cache writes or tee large streams", async () => {
  const { origin } = await seed(h, 3, { bytes: 1048577 });
  const read = h.bucket.get.bind(h.bucket);
  const buffer = vi.fn(async () => { throw new Error("Unexpected buffering"); });
  vi.spyOn(h.bucket, "get").mockImplementation(async (...args) => {
    const value = await read(...args);
    return value && { ...value, arrayBuffer: buffer };
  });
  const tasks: Promise<unknown>[] = [];
  const worker = createCloudWorker({ cache: h.cache });
  const request = (path: string) => worker.fetch(new Request(origin + path), h.env, {
    waitUntil(task) { tasks.push(task); }, passThroughOnException() {},
  });
  const large = await request("/assets/mesh.glb");
  expect((await large.arrayBuffer()).byteLength).toBe(1048577);
  expect(tasks).toHaveLength(0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const put = h.cache.put.bind(h.cache);
  vi.spyOn(h.cache, "put").mockImplementation(async (...args) => { await gate; await put(...args); });
  const small = await request("/index.html");
  expect(await small.text()).toContain("<title>Play");
  expect(buffer).not.toHaveBeenCalled();
  expect(tasks).toHaveLength(1);
  expect(h.cache.store.size).toBe(0);
  release();
  await Promise.all(tasks);
  expect(h.cache.store.size).toBe(1);
});

it("checks authority before any cache access and rebuilds headers on a canonical hit", async () => {
  const { origin, bytes } = await seed(h, 4, { bytes: 556888 });
  const url = origin + "/assets/mesh.glb";
  const response = await h.fetch(url + "?ignored=1");
  const key = [...h.cache.store.keys()][0]!;
  expect(key).toContain(url + "?digest=" + response.headers.get("etag")!.slice(8, -1) + "&encoding=identity");
  const cached = (await h.cache.match(key))!;
  cached.headers.set("content-type", "text/html");
  cached.headers.set("content-security-policy", "default-src *");
  cached.headers.set("set-cookie", "bad=1");
  await h.cache.put(key, cached);
  h.db.sqlite.exec("UPDATE releases SET requires_wasm_eval=1");
  const hit = await h.fetch(url);
  expect(hit.headers.get("x-pm-cache")).toBe("HIT");
  expect(hit.headers.get("cache-control")).toBe("no-store");
  expect(hit.headers.get("content-type")).toBe("model/gltf-binary");
  expect(hit.headers.get("content-security-policy")).toContain("wasm-unsafe-eval");
  expect(hit.headers.get("set-cookie")).toBeNull();
  const partial = await h.fetch(url, { headers: { range: "bytes=0-63" } });
  expect(partial.status).toBe(206);
  expect(new Uint8Array(await partial.arrayBuffer())).toEqual(bytes.slice(0, 64));
  expect((await (await h.fetch(url)).arrayBuffer()).byteLength).toBe(556888);
  const lookups = vi.spyOn(h.cache, "match");
  h.db.sqlite.exec("UPDATE releases SET status='taken_down'");
  expect((await h.fetch(url)).status).toBe(451);
  expect((await h.fetch(url, { headers: { range: "bytes=1-4" } })).status).toBe(451);
  expect((await h.fetch(url, { method: "HEAD" })).status).toBe(451);
  expect(lookups).not.toHaveBeenCalled();
});

it("never serves orphaned legacy bytes or a partial entry under the full cache key", async () => {
  const { origin } = await seed(h, 5);
  const url = origin + "/index.html";
  await h.fetch(url);
  const key = [...h.cache.store.keys()][0]!;
  await h.cache.put(key, new Response("partial", {
    status: 206, headers: { "content-range": "bytes 0-6/34" },
  }));
  const response = await h.fetch(origin + "/");
  expect(response.status).toBe(200);
  expect(response.headers.get("x-pm-cache")).toBe("MISS");
  expect(await response.text()).toContain("<title>Play");
  await h.cache.put(origin + "/", new Response("unverified game"));
  h.db.sqlite.exec("DELETE FROM release_files WHERE rel_path='index.html'");
  const stale = await h.fetch(origin + "/");
  expect(stale.status).toBe(404);
  expect(await stale.text()).not.toContain("unverified");
  expect(await h.cache.match(origin + "/")).toBeUndefined();
});

it("only permits immutable browser caching for platform-signed, checksum-bound runtime objects", async () => {
  const path = await provisionRuntime({ config: resolveCloudConfig(h.env), objects: h.bucket },
    "runtime.js", new TextEncoder().encode("export default 1"));
  const response = await h.fetch(portal + path, { headers: { cookie: "private=1" } });
  expect(response.headers.get("cache-control")).toContain("immutable");
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.text()).toBe("export default 1");
  const key = "platform/runtime/" + path.slice("/_runtime/".length);
  const signature = (await h.bucket.head(key))!.customMetadata!.signature!;
  await h.bucket.put(key, "export default 2", { customMetadata: { signature } });
  expect((await h.fetch(portal + path)).status).toBe(404);
  await h.bucket.put(key, "export default 1", { sha256: path.split("/")[2]!, customMetadata: { signature: "forged" } });
  expect((await h.fetch(portal + path, { method: "HEAD" })).status).toBe(404);
});
