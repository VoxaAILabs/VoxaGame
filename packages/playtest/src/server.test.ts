import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

describe("SealedArtifactServer preferred preview port", () => {
  const servers: SealedArtifactServer[] = [];
  let artifact: BuiltArtifact;

  beforeEach(async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-preview-port-"));
    const html = Buffer.from("<!doctype html><body>Preview</body>");
    await writeFile(path.join(outDir, "index.html"), html);
    const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [{
        path: "index.html", bytes: html.length, sha256Hex: sha256Hex(html), contentType: "text/html; charset=utf-8",
      }],
      totalBytes: html.length,
    });
    artifact = { outDir, manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, durationMs: 1, warnings: [] };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map((server) => server.close()));
    await rm(artifact.outDir, { recursive: true, force: true });
  });

  async function start(preferredPort = 0, signal?: AbortSignal) {
    const server = await startSealedArtifactServer(artifact, {
      mode: "desktop-preview", frameAncestorsOrigin: "pressmake://workbench", preferredPort,
      ...(signal ? { signal } : {}),
    });
    servers.push(server);
    return server;
  }

  it.each([
    { code: "EADDRINUSE", failures: 1 },
    { code: "EACCES", failures: 2 },
  ])("recovers the preferred origin after transient $code", async ({ code, failures }) => {
    const original = await start();
    await original.close();
    const listen = vi.spyOn(Server.prototype, "listen");
    for (let i = 0; i < failures; i++) {
      listen.mockImplementationOnce(function (this: Server) {
        queueMicrotask(() => this.emit("error", Object.assign(new Error(code), { code })));
        return this;
      });
    }

    const restored = await start(original.port);
    expect(listen.mock.calls.map(([port]) => port)).toEqual(Array(failures + 1).fill(original.port));
    expect(restored.baseUrl).toBe(original.baseUrl);
  });

  it("falls back once to port zero when another server keeps the preferred port", async () => {
    const owner = await start();
    const listen = vi.spyOn(Server.prototype, "listen");
    const fallback = await start(owner.port);
    expect(listen.mock.calls.map(([port]) => port)).toEqual([owner.port, owner.port, owner.port, owner.port, 0]);
    expect(fallback.port).not.toBe(owner.port);
    expect(await (await fetch(fallback.baseUrl)).text()).toContain("Preview");
  });

  it("cancels backoff without another bind or an ephemeral fallback", async () => {
    const owner = await start();
    const controller = new AbortController();
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server) {
      queueMicrotask(() => {
        this.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
        queueMicrotask(() => controller.abort());
      });
      return this;
    });
    await expect(start(owner.port, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it("rebinds the same origin immediately after closing keep-alive fetch connections ten times", async () => {
    let server = await start();
    const { baseUrl, port } = server;
    for (let i = 0; i < 10; i++) {
      const response = await fetch(baseUrl);
      expect(response.headers.get("connection")).toBe("keep-alive");
      expect(await response.text()).toContain("Preview");
      await server.close();
      server = await start(port);
      expect(server.port).toBe(port);
      expect(server.baseUrl).toBe(baseUrl);
    }
  });

  it("closes a keep-alive socket even with the next HTTP request still in progress", async () => {
    const server = await start();
    const socket = createConnection(server.port, "127.0.0.1");
    try {
      // Pipeline an incomplete second request so idle-connection cleanup alone cannot drain it.
      socket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nGET / HTTP/1.1\r\n");
      await once(socket, "data");
      // A forced shutdown can reset the peer. Still wait for its actual close event.
      const closed = new Promise<void>((resolve, reject) => {
        socket.once("close", () => resolve());
        socket.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code !== "ECONNRESET") reject(err);
        });
      });
      await Promise.all([server.close(), closed]);
      expect((await start(server.port)).baseUrl).toBe(server.baseUrl);
    } finally {
      socket.destroy();
    }
  });
});
