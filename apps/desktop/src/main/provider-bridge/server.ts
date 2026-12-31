import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { localProviderBridgeDirectory, resolveMediaCapabilitiesStatus } from "@pressmake/agent";
import type { AiSettings } from "@pressmake/protocol";
import type { SecretStore } from "@pressmake/studio-host/main";
import { BridgeRequest, executeOperation, permits, providerRoute } from "./operations.js";

interface Options {
  userData: string;
  getSettings(): Promise<AiSettings>;
  secretStore: Pick<SecretStore, "listConfiguredProviders" | "getSecret">;
  timeoutMs?: number;
}

const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_OUTPUT = 48 * 1024 * 1024;

function send(res: ServerResponse, status: number, json = '{"error":"request_failed"}') {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(json);
}

async function readInput(req: IncomingMessage, res: ServerResponse) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      req.headers["content-encoding"] !== undefined) return send(res, 400);
  if (Number(req.headers["content-length"]) > MAX_REQUEST) return send(res, 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REQUEST) return send(res, 413);
    chunks.push(chunk);
  }
  try {
    const parsed = BridgeRequest.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (parsed.success) return parsed.data;
  } catch { /* Never echo parsing or validation errors. */ }
  return send(res, 400);
}

// Treat even a successful upstream result as untrusted. Reject the whole
// response on credential reflection, including binary media, instead of
// editing a signed URL or corrupting audio/image data.
function encodeResult(result: unknown, secret: string, bearer: string): string {
  const json = JSON.stringify({ result });
  const media = result && typeof result === "object" && "bytesBase64" in result ? result.bytesBase64 : undefined;
  if (Buffer.byteLength(json) > MAX_OUTPUT || json.includes(bearer) ||
      json.includes(JSON.stringify(secret).slice(1, -1)) || json.includes(encodeURIComponent(secret)) ||
      json.includes(Buffer.from(secret).toString("base64")) ||
      (typeof media === "string" && Buffer.from(media, "base64").includes(secret))) {
    throw new Error("Unsafe provider result");
  }
  return json;
}

async function handle(
  req: IncomingMessage, res: ServerResponse, options: Options, token: string, signal: AbortSignal,
) {
  const host = "127.0.0.1:" + req.socket.localPort;
  if (req.socket.remoteAddress !== "127.0.0.1" || req.headersDistinct.host?.length !== 1 ||
      req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== "http://" + host)) {
    return send(res, 403);
  }
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(req.headers.authorization ?? "");
  if (req.headersDistinct.authorization?.length !== 1 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return send(res, 401);
  }

  if (req.method === "GET" && req.url === "/health") {
    const providers = resolveMediaCapabilitiesStatus({
      settings: await options.getSettings(), configuredProviders: await options.secretStore.listConfiguredProviders(),
    }).providers.flatMap(provider => {
      const route = providerRoute(provider);
      return route ? [{ id: provider.id, operations: route.operations }] : [];
    });
    return send(res, 200, JSON.stringify({ version: 1, providers }));
  }
  if (req.method !== "POST" || req.url !== "/execute") return send(res, 404);
  const request = await readInput(req, res);
  if (!request) return;
  signal.throwIfAborted();
  // Resolve against current desktop settings on every request. Only open the
  // selected credential, and only after the operation and route are authorized.
  const provider = resolveMediaCapabilitiesStatus({
    settings: await options.getSettings(), configuredProviders: [request.providerId],
  }).providers.find(entry => entry.id === request.providerId);
  const route = provider && providerRoute(provider);
  if (!route || !permits(route, request)) return send(res, 403);
  signal.throwIfAborted();
  const key = (await options.secretStore.getSecret(provider.id))?.trim();
  if (!key) return send(res, 403);
  signal.throwIfAborted();
  const result = await executeOperation(route, request, key, signal);
  signal.throwIfAborted();
  return send(res, 200, encodeResult(result, key, token));
}

function remove(file: string) {
  try { unlinkSync(file); } catch { /* Already gone, or reaped after exit. */ }
}

/** Single-instance desktop only. Synchronous publication/removal also works
 * on Electron's final will-quit turn, when asynchronous cleanup may not run. */
export async function startLocalProviderBridge(options: Options) {
  const { dir } = localProviderBridgeDirectory(options.userData, true);
  const stem = path.join(dir, process.pid + "-" + randomBytes(16).toString("hex"));
  const token = randomBytes(32).toString("hex");
  const deadline = Math.min(180_000, Math.max(1, options.timeoutMs ?? 180_000));
  const shutdown = new AbortController();
  const server = createServer({ headersTimeout: 5000, requestTimeout: 15_000, maxHeaderSize: 8192 }, (req, res) => {
    const client = new AbortController();
    const signal = AbortSignal.any([client.signal, shutdown.signal]);
    const timer = setTimeout(() => {
      client.abort();
      send(res, 504);
    }, deadline);
    res.once("close", () => { clearTimeout(timer); client.abort(); });
    void handle(req, res, options, token, signal).catch(() => send(res, 502));
  });
  server.maxConnections = 8;
  server.setTimeout(deadline + 1000);
  const close = () => {
    if (shutdown.signal.aborted) return;
    remove(stem + ".json");
    shutdown.abort();
    server.close();
    server.closeAllConnections();
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    server.on("error", close);
    const descriptor = { version: 1, pid: process.pid, port: address.port, token };
    writeFileSync(stem + ".tmp", JSON.stringify(descriptor), { flag: "wx", mode: 0o600 });
    renameSync(stem + ".tmp", stem + ".json");
    return { close };
  } catch {
    remove(stem + ".tmp");
    close();
    throw new Error("Local provider bridge unavailable");
  }
}
