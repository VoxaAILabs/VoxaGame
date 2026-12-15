import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_RIG_WORKER_TIMEOUT_MS,
  MAX_LOCAL_RIG_WORKER_TIMEOUT_MS,
  MIN_LOCAL_RIG_WORKER_TIMEOUT_MS,
  resolveLocalRigWorkerTimeoutMs,
} from "./worker-runner.js";

describe("local humanoid rig worker timeout bounds (Y7)", () => {
  it("defaults to 60_000 ms and clamps between 1_000 ms and 180_000 ms", () => {
    expect(DEFAULT_LOCAL_RIG_WORKER_TIMEOUT_MS).toBe(60_000);
    expect(MAX_LOCAL_RIG_WORKER_TIMEOUT_MS).toBe(180_000);
    expect(MIN_LOCAL_RIG_WORKER_TIMEOUT_MS).toBe(1_000);

    expect(resolveLocalRigWorkerTimeoutMs(undefined)).toBe(60_000);
    expect(resolveLocalRigWorkerTimeoutMs(Number.NaN)).toBe(60_000);
    expect(resolveLocalRigWorkerTimeoutMs(Number.POSITIVE_INFINITY)).toBe(60_000);
    expect(resolveLocalRigWorkerTimeoutMs(500)).toBe(1_000);
    expect(resolveLocalRigWorkerTimeoutMs(90_000)).toBe(90_000);
    expect(resolveLocalRigWorkerTimeoutMs(180_000)).toBe(180_000);
    expect(resolveLocalRigWorkerTimeoutMs(300_000)).toBe(180_000);
  });
});
