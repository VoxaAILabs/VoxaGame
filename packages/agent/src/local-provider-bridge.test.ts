import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverLocalProviderBridge, localProviderBridgeDirectory } from "./local-provider-bridge.js";
import { callVoxaMcpTool } from "./voxa-mcp.js";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-bridge-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const token = "b".repeat(64);
const descriptor = (port: number, pid = process.pid) => JSON.stringify({ version: 1, port, pid, token });
const name = (pid = process.pid) => pid + "-" + "a".repeat(32) + ".json";

describe.skipIf(process.platform === "win32")("local provider discovery", () => {
  it("does not create a directory or run OS commands on absence and leaves direct adapters usable", async () => {
    const dir = root();
    vi.stubEnv("PRESSMAKE_USER_DATA_DIR", dir);
    const localProviderBridge = await discoverLocalProviderBridge();
    expect(localProviderBridge).toBeNull();
    expect(existsSync(path.join(dir, "local-provider-bridge"))).toBe(false);
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ id, result: { structuredContent: { status: "pending" } } });
    });
    expect(await callVoxaMcpTool({
      protocol: "voxa-3d-mcp", baseUrl: "http://127.0.0.1:1234/mcp", localProviderBridge, fetchImpl,
    }, "get_task", { task_id: "job" })).toEqual({ status: "pending" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("atomically reaps a crashed PID and unfinished publication without removing a replacement or unrelated files", async () => {
    const userData = root();
    const { dir } = localProviderBridgeDirectory(userData, true);
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    expect(dead.status).toBe(0);
    const stale = path.join(dir, name(dead.pid));
    const pending = stale.replace(/json$/, "tmp");
    const active = path.join(dir, name());
    const other = path.join(dir, "unrelated.json");
    for (const file of [stale, pending, active, other]) {
      writeFileSync(file, descriptor(1234, file === active ? process.pid : dead.pid), { mode: 0o600 });
    }
    expect(localProviderBridgeDirectory(userData).launches).toEqual([{ file: active, pid: process.pid }]);
    expect([stale, pending, active, other].map(file => existsSync(file))).toEqual([false, false, true, true]);
  });

  it("rejects symlinks, unprivate directories/files, hard links, malformed descriptors and PID substitutions before probing", async () => {
    const userData = root();
    const { dir } = localProviderBridgeDirectory(userData, true);
    const file = path.join(dir, name());
    const other = path.join(userData, "original");
    const hit = vi.fn();
    const server = createServer((_req, res) => { hit(); res.writeHead(401).end(); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const port = (server.address() as AddressInfo).port;
      writeFileSync(other, descriptor(port), { mode: 0o600 });
      for (const link of [symlinkSync, linkSync]) {
        link(other, file);
        expect(await discoverLocalProviderBridge(userData)).toBeNull();
        rmSync(file);
      }
      writeFileSync(file, descriptor(port), { mode: 0o600 });
      chmodSync(file, 0o644);
      expect(await discoverLocalProviderBridge(userData)).toBeNull();
      chmodSync(file, 0o600);
      chmodSync(dir, 0o755);
      expect(await discoverLocalProviderBridge(userData)).toBeNull();
      chmodSync(dir, 0o700);
      for (const invalid of ["{", descriptor(port, process.pid + 1), descriptor(port).replace(token, "short"), descriptor(65536)]) {
        writeFileSync(file, invalid);
        expect(await discoverLocalProviderBridge(userData)).toBeNull();
      }
      const alternate = root();
      symlinkSync(dir, path.join(alternate, "local-provider-bridge"));
      expect(await discoverLocalProviderBridge(alternate)).toBeNull();
      expect(hit).not.toHaveBeenCalled();
      writeFileSync(file, descriptor(port));
      expect(await discoverLocalProviderBridge(userData)).toBeNull();
      expect(hit).toHaveBeenCalledOnce();
    } finally { server.close(); }
  });

  it("authenticates the health request and refuses redirects and malformed responses", async () => {
    const userData = root();
    const dir = path.join(userData, "local-provider-bridge");
    mkdirSync(dir, { mode: 0o700 });
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
      if (paths.length === 1) return res.writeHead(307, { location: "/trap" }).end();
      res.end(JSON.stringify({ version: 2, providers: [] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      writeFileSync(path.join(dir, name()), descriptor((server.address() as AddressInfo).port), { mode: 0o600 });
      expect(await discoverLocalProviderBridge(userData)).toBeNull();
      expect(await discoverLocalProviderBridge(userData)).toBeNull();
      expect(paths).toEqual(["/health", "/health"]);
    } finally { server.close(); }
  });
});
