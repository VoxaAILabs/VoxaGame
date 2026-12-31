import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_PROVIDER_DEFINITIONS, callVoxaMcpTool, discoverLocalProviderBridge, encodePngRgba,
  generateImageViaProtocol, generateMusicViaProtocol, generateSfxViaProtocol, generateSpeechViaProtocol,
  fetchVoxaRestTaskWithBeta, listVoxaMcpTools, pollModel3dJob, submitMeshyRefineTask, submitModel3dJob,
} from "@pressmake/agent";
import { AiSettingsSchema, Model3dGenerationRequestSchema } from "@pressmake/protocol";
import { startLocalProviderBridge } from "./server.js";

const secret = "mock-secret-only-for-provider-719284";
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.restoreAllMocks();
});

function mockMp3() {
  const mp3 = Buffer.alloc(417 * 40);
  for (let i = 0; i < mp3.length; i += 417) mp3.set([0xff, 0xfb, 0x90, 0], i);
  return mp3;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function setup(timeoutMs?: number) {
  const userData = mkdtempSync(path.join(tmpdir(), "provider-bridge-"));
  cleanup.push(() => rmSync(userData, { recursive: true, force: true }));
  const upstream = vi.fn<(req: IncomingMessage, res: ServerResponse, body: string) => void>(
    (_req, res) => res.writeHead(500).end(),
  );
  const url = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    upstream(req, res, Buffer.concat(chunks).toString("utf8"));
  });
  const settings = AiSettingsSchema.parse({
    providers: Object.fromEntries(BUILTIN_PROVIDER_DEFINITIONS.filter(p => p.baseUrl).map(p =>
      [p.id, { baseUrl: url + (p.id === "voxa3d" ? "/mcp" : "/v1") }])),
    customProviders: [
      { id: "custom-image", displayName: "Custom", baseUrl: url + "/custom", capabilities: ["image"] },
      { id: "disabled", displayName: "Disabled", baseUrl: url, enabled: false, capabilities: ["image"] },
      { id: "unsafe", displayName: "Unsafe", baseUrl: "http://192.168.1.2", capabilities: ["speech"] },
      { id: "keyless", displayName: "Keyless", baseUrl: url, capabilities: ["image"] },
    ],
  });
  const configured = [...BUILTIN_PROVIDER_DEFINITIONS.map(p => p.id), "disabled", "unsafe", "custom-image", "deploy:s3-r2"];
  const store = {
    listConfiguredProviders: vi.fn(async () => configured),
    getSecret: vi.fn(async (id: string): Promise<string | null> => configured.includes(id) ? secret : null),
  };
  const bridge = await startLocalProviderBridge({ userData, secretStore: store, getSettings: async () => settings,
    ...(timeoutMs ? { timeoutMs } : {}) });
  cleanup.push(bridge.close);
  const dir = path.join(userData, "local-provider-bridge");
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  const file = path.join(dir, files[0]!);
  const descriptor = readFileSync(file, "utf8");
  const { port, token } = JSON.parse(descriptor) as { port: number; token: string };

  function raw(body?: unknown, headers: Record<string, string> | null = {}, target = body ? "/execute" : "/health") {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, path: target, method: body ? "POST" : "GET",
        headers: headers ? { authorization: "Bearer " + token, "content-type": "application/json", ...headers } : {},
      }, async res => {
        let text = "";
        for await (const chunk of res) text += chunk.toString();
        const output = text + JSON.stringify(res.headers);
        if (output.includes(secret) || output.includes(token)) return reject(new Error("Credential in bridge output"));
        resolve({ status: res.statusCode!, text });
      });
      req.once("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  return { bridge, userData, store, upstream, raw, dir, file, descriptor, token, settings };
}

const call = { providerId: "voxa3d", operation: "mcp.call", input: { name: "get_task", arguments: { task_id: "task_1" } } };

describe.skipIf(process.platform === "win32")("desktop local provider bridge", () => {
  it("publishes a private descriptor and lists only ready external media operations, including custom providers", async () => {
    const { dir, file, descriptor, token, raw, store, userData, bridge } = await setup();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(descriptor)).toEqual({ pid: process.pid, port: expect.any(Number), token, version: 1 });
    const health = await raw();
    expect(health.status).toBe(200);
    const client = await discoverLocalProviderBridge(userData);
    expect(client?.providers).toEqual(JSON.parse(health.text).providers);
    expect(client?.providers.map(p => p.id).sort()).toEqual([
      "custom-image", "elevenlabs", "fal", "google", "meshy", "minimax", "openai", "openrouter", "tripo", "voxa3d",
    ]);
    expect(client?.providers.find(p => p.id === "elevenlabs")?.operations).toEqual(["speech", "sfx", "music"]);
    expect(store.getSecret).not.toHaveBeenCalled();
    expect(descriptor + health.text + JSON.stringify(client)).not.toContain(secret);
    expect(health.text + JSON.stringify(client)).not.toContain(token);
    expect(health.text).not.toContain("http");
    bridge.close();
    bridge.close();
    expect(readdirSync(dir)).toEqual([]);
    expect(await discoverLocalProviderBridge(userData)).toBeNull();
    await expect(client!.execute("voxa3d", "mcp.list", {})).rejects.toThrow("stopped");
  });

  it("rotates bearer credentials and revokes disabled routes even for an already discovered client", async () => {
    const { userData, settings, token, bridge, store, dir, upstream } = await setup();
    bridge.close();
    const next = await startLocalProviderBridge({ userData, getSettings: async () => settings, secretStore: store });
    cleanup.push(next.close);
    const rotated = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0]!), "utf8"));
    expect(rotated.token).not.toBe(token);
    const client = await discoverLocalProviderBridge(userData);
    settings.providers!.voxa3d!.enabled = false;
    await expect(client!.execute("voxa3d", "mcp.list", {})).rejects.toThrow("request failed");
    expect(store.getSecret).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects absent and incorrect authentication, cross-origin and rebound hosts before opening the store", async () => {
    const { token, raw, store, upstream } = await setup();
    const wrong = token.replace(/^./, c => c === "0" ? "1" : "0");
    for (const body of [undefined, call]) {
      expect((await raw(body, null)).status).toBe(401);
      expect((await raw(body, { authorization: "Bearer " + wrong })).status).toBe(401);
      expect((await raw(body, { origin: "https://evil.invalid" })).status).toBe(403);
      expect((await raw(body, { origin: "null" })).status).toBe(403);
      expect((await raw(body, { host: "127.0.0.1.evil.invalid" })).status).toBe(403);
    }
    expect((await raw(undefined, {}, "/credentials")).status).toBe(404);
    expect(store.listConfiguredProviders).not.toHaveBeenCalled();
    expect(store.getSecret).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses unknown, disabled, reserved and mismatched routes, arbitrary targets, tools and oversized messages", async () => {
    const { raw, upstream, store } = await setup();
    for (const providerId of ["unknown", "anthropic", "disabled", "elevenlabs", "s3-r2", "deploy:s3-r2", "constructor"]) {
      expect([400, 403]).toContain((await raw({ ...call, providerId })).status);
    }
    for (const providerId of ["disabled", "unsafe", "pressmake-procedural", "codex-cli"]) {
      expect((await raw({ providerId, operation: "speech", input: { text: "Hello" } })).status).toBe(403);
    }
    for (const body of [
      { ...call, url: "https://evil.invalid" },
      { ...call, input: { name: "delete_task", arguments: {} } },
      { ...call, input: { name: "get_task", arguments: { task_id: "task_1", target: "http://127.0.0.1/" } } },
      { providerId: "openai", operation: "image", input: { prompt: "test", baseUrl: "https://evil.invalid" } },
      { providerId: "openai", operation: "speech", input: { text: "test", headers: { authorization: "mine" } } },
    ]) expect((await raw(body)).status).toBe(400);
    expect((await raw({ providerId: "fal", operation: "sfx", input: { prompt: "sound", model: "other/application" } })).status).toBe(403);
    expect((await raw(call, { "content-length": String(17 * 1024 * 1024) })).status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
    expect(store.getSecret).not.toHaveBeenCalled();
  });

  it("uses existing agent MCP list and tool APIs, binds JSON-RPC IDs and keeps both credentials on their own hop", async () => {
    const { userData, upstream, token, store, raw } = await setup();
    upstream.mockImplementation((_req, res, body) => {
      const { id, method } = JSON.parse(body);
      const result = method === "tools/list" ? { tools: [{ name: "get_task" }, { name: "delete_task" }] } :
        { structuredContent: { status: "running", id: "task_1" } };
      res.setHeader("x-secret", secret);
      res.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
    });
    const cfg = { protocol: "voxa-3d-mcp" as const, localProviderBridge: await discoverLocalProviderBridge(userData) };
    expect(await listVoxaMcpTools(cfg)).toEqual(["get_task"]);
    const result = await callVoxaMcpTool(cfg, "get_task", { task_id: "task_1" });
    expect(result).toEqual({ status: "running", id: "task_1" });
    expect(JSON.stringify(result)).not.toContain(secret);
    const [req, , body] = upstream.mock.calls[1]!;
    expect(req.url).toBe("/mcp");
    expect(req.headers.authorization === "Bearer " + secret).toBe(true);
    expect(body + JSON.stringify(req.headers)).not.toContain(token);
    expect(JSON.parse(body)).toEqual({ id: expect.any(Number), jsonrpc: "2.0", method: "tools/call", params: call.input });
    expect((await raw(call)).status).toBe(200);
    store.getSecret.mockResolvedValue(null);
    await expect(callVoxaMcpTool(cfg, "get_task", { task_id: "task_1" })).rejects.toThrow("request failed");
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("executes custom image, external speech, sound, music, and non-MCP 3D submit and poll through existing dispatchers", async () => {
    const { userData, upstream } = await setup();
    const localProviderBridge = await discoverLocalProviderBridge(userData);
    const png = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(64).fill(128) });
    const mp3 = mockMp3();
    upstream.mockImplementation((req, res) => {
      if (req.url === "/custom/images/generations") return res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
      if (req.url === "/v1/generation/text-to-model") return res.end(JSON.stringify({ code: 0, data: { task_id: "job" } }));
      if (req.url === "/v1/tasks/job") return res.end(JSON.stringify({ code: 0, data: { status: "running" } }));
      res.writeHead(200, { "content-type": "audio/mpeg" }).end(mp3);
    });
    const image = await generateImageViaProtocol({ providerId: "custom-image", protocol: "openai-images", prompt: "tree", localProviderBridge });
    expect(image.bytes).toEqual(png);
    const cfg = { providerId: "elevenlabs", localProviderBridge };
    const speech = await generateSpeechViaProtocol({ ...cfg, protocol: "elevenlabs-tts", text: "hello" });
    const sfx = await generateSfxViaProtocol({ ...cfg, protocol: "elevenlabs-sfx", prompt: "water" });
    const music = await generateMusicViaProtocol({ ...cfg, protocol: "elevenlabs-music", prompt: "soft" });
    for (const asset of [speech, sfx, music]) expect(asset.bytesBase64).toEqual(mp3.toString("base64"));
    const model = { providerId: "tripo", protocol: "tripo-3d" as const, localProviderBridge };
    const submitted = await submitModel3dJob(model, Model3dGenerationRequestSchema.parse({ idempotencyKey: "once", prompt: "tree" }));
    expect(submitted.providerJobId).toBe("job");
    expect((await pollModel3dJob(model, submitted.providerJobId)).status).toBe("running");
    expect(upstream).toHaveBeenCalledTimes(6);
    for (const [index, [req]] of upstream.mock.calls.entries()) {
      const authed = index >= 1 && index <= 3 ? req.headers["xi-api-key"] === secret : req.headers.authorization === "Bearer " + secret;
      expect(authed).toBe(true);
    }
  });

  it("uses each remaining built-in adapter's own authentication scheme and response parser", async () => {
    const { userData, upstream } = await setup();
    const client = (await discoverLocalProviderBridge(userData))!;
    const data = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(64).fill(128) }).toString("base64");
    const mp3 = mockMp3();
    upstream.mockImplementation((req, res) => {
      if (req.url === "/v1/images/generations") return res.end(JSON.stringify({ data: [{ b64_json: data }] }));
      if (req.url === "/v1/chat/completions") {
        const images = [{ type: "image_url", image_url: { url: "data:image/png;base64," + data } }];
        return res.end(JSON.stringify({ choices: [{ message: { images } }] }));
      }
      if (req.url?.endsWith(":generateContent")) {
        const parts = [{ inlineData: { data, mimeType: "image/png" } }];
        return res.end(JSON.stringify({ candidates: [{ content: { parts } }] }));
      }
      res.writeHead(200, { "content-type": "audio/mpeg" }).end(mp3);
    });
    for (const provider of ["openai", "openrouter", "google"]) {
      const image = await client.execute(provider, "image", { prompt: "leaf" });
      expect(image.bytesBase64).toBe(data);
    }
    expect((await client.execute("minimax", "music", { prompt: "ambient" })).bytesBase64).toBe(mp3.toString("base64"));
    expect((await client.execute("fal", "sfx", { prompt: "chime" })).bytesBase64).toBe(mp3.toString("base64"));
    expect(upstream.mock.calls.map(([req]) => {
      if (req.headers["x-goog-api-key"] === secret) return "google";
      if (req.headers.authorization === "Bearer " + secret) return "bearer";
      if (req.headers.authorization === "Key " + secret) return "key";
      return "missing";
    })).toEqual(["bearer", "bearer", "google", "bearer", "key"]);
  });

  it("keeps refinement and task recovery on the same desktop credential path", async () => {
    const { userData, upstream } = await setup();
    const localProviderBridge = await discoverLocalProviderBridge(userData);
    upstream.mockImplementationOnce((_req, res) => res.end(JSON.stringify({ result: "final_1" })))
      .mockImplementationOnce((_req, res) => res.end(JSON.stringify({ data: { model_id: "model_1" } })));
    const refined = await submitMeshyRefineTask({ protocol: "meshy-3d", localProviderBridge },
      { previewTaskId: "preview:first", enablePbr: true });
    expect(refined.providerJobId).toBe("refine:final_1");
    const recovered = await fetchVoxaRestTaskWithBeta({ protocol: "voxa-3d-mcp", localProviderBridge }, "task_1");
    expect(recovered).toEqual({ model_id: "model_1" });
    expect(upstream.mock.calls.map(([req]) => req.url)).toEqual([
      "/v2/text-to-3d", "/openapi/v1/tasks/task_1?include_beta=true",
    ]);
    for (const [req] of upstream.mock.calls) expect(req.headers.authorization === "Bearer " + secret).toBe(true);
  });

  it("blocks secret reflection on upstream success, errors, binary media and exceptions without logging", async () => {
    const logs = (["error", "warn", "info", "debug", "log"] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    const { raw, upstream, token, store, userData } = await setup();
    upstream.mockImplementationOnce((_req, res, body) => {
      res.end(JSON.stringify({ id: JSON.parse(body).id, result: { structuredContent: { nested: [{ echoed: secret }] } } }));
    }).mockImplementationOnce((_req, res) => res.writeHead(500, { "X-Key": secret }).end(secret))
      .mockImplementationOnce((_req, res) => {
        const mp3 = mockMp3();
        mp3.write(secret, 100);
        res.writeHead(200, { "content-type": "audio/mpeg" }).end(mp3);
      });
    for (const body of [call, call, { providerId: "elevenlabs", operation: "speech", input: { text: "test" } }]) {
      const response = await raw(body);
      expect(response).toEqual({ status: 502, text: '{"error":"request_failed"}' });
    }
    store.getSecret.mockRejectedValue(new Error(secret));
    const client = await discoverLocalProviderBridge(userData);
    await expect(client!.execute("voxa3d", "mcp.list", {})).rejects.toThrow(/^Local provider request failed$/);
    const output = JSON.stringify(logs.map(log => log.mock.calls));
    expect(output).not.toContain(secret);
    expect(output).not.toContain(token);
  });

  it("does not follow redirects or upstream-provided image URLs to another origin, and never replays", async () => {
    const { upstream, raw } = await setup();
    const other = vi.fn((_req: IncomingMessage, res: ServerResponse) => res.end());
    const url = await listen(other);
    upstream.mockImplementationOnce((_req, res) => res.writeHead(307, { location: url }).end())
      .mockImplementationOnce((_req, res) => res.end(JSON.stringify({ data: [{ url }] })));
    expect((await raw(call)).status).toBe(502);
    expect((await raw({ providerId: "openai", operation: "image", input: { prompt: "tree" } })).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(other).not.toHaveBeenCalled();
  });

  it("bounds stalled provider calls and aborts the upstream socket", async () => {
    const { raw, upstream } = await setup(300);
    const closed = vi.fn();
    upstream.mockImplementation((_req, res) => { res.once("close", closed); });
    expect((await raw(call)).status).toBe(504);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  });
});
