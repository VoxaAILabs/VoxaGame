import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { expect, it, vi } from "vitest";
import { CompilationReceiptCache } from "./compilation-receipt-cache.js";

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

it.each(["first", "second", "both"] as const)("shares the engine only with eligible waiters (expired: %s)", async expired => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-waiters-"));
  const source = path.join(dir, "workspace");
  const engine = new Phaser2DEngineAdapter();
  const cache = new CompilationReceiptCache();
  const copying = latch();
  const proceed = latch();
  try {
    await engine.scaffold(source, "blank", "Waiters");
    const build = vi.spyOn(engine, "validateAndBuild");
    const fingerprint = engine.getCompilationFingerprint.bind(engine);
    let measured = 0;
    vi.spyOn(engine, "getCompilationFingerprint").mockImplementation(async () => {
      // First consumer is inspecting the copied source. Let a second one join.
      if (++measured === 2) { copying.open(); await proceed.promise; }
      return fingerprint();
    });
    let revoked = false;
    const start = (name: string) => cache.validateAndBuildWithReceipt(engine, source, path.join(dir, name), {
      timeoutMs: 30_000,
      assertCurrent() {
        if (revoked && (expired === "both" || name === expired)) throw new Error("Released");
      },
    });
    const first = start("first");
    await copying.promise;
    const both = Promise.allSettled([first, start("second")]);
    await vi.waitFor(() => expect(cache.getStats().io.inputDigest.count).toBe(2), { timeout: 10_000 });
    revoked = true;
    proceed.open();
    const results = await both;
    for (const [i, name] of ["first", "second"].entries()) {
      if (name === expired || expired === "both") {
        expect(results[i]?.status).toBe("rejected");
        await expect(access(path.join(dir, name))).rejects.toThrow();
      } else {
        expect(results[i]).toMatchObject({ status: "fulfilled", value: { validation: { ok: true }, artifact: { outDir: path.join(dir, name) } } });
      }
    }
    const expected = expired === "both" ? 0 : 1;
    expect(build).toHaveBeenCalledTimes(expected);
    expect(cache.getStats().cachedReceiptCount).toBe(expected);
  } finally {
    proceed.open();
    await cache.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
