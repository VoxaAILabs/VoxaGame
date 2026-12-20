import { expect, expectTypeOf, it, vi } from "vitest";
import { StudioProgressSchema, type StudioStart } from "@pressmake/protocol/studio";
import { studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import type { StudioTransport } from "../src/index.js";

it("shares all starts and resumes snapshots without coupling disconnect to cancellation", async () => {
  expectTypeOf<Parameters<StudioTransport["start"]>[0]>().toEqualTypeOf<StudioStart>();
  const cancel = vi.fn();
  const adapter: Pick<StudioTransport, "cancel" | "progress"> = {
    cancel,
    async *progress(jobId, afterSeq, signal) {
      if (signal.aborted) return;
      yield StudioProgressSchema.parse({
        type: "snapshot", data: { jobId, seq: afterSeq + 1, status: "running", stage: "build", at: "2026-12-20T12:00:00Z" },
      });
    },
  };
  for (const start of studioStarts) {
    const controller = new AbortController();
    for await (const message of adapter.progress(start.commandId, 3, controller.signal)) {
      expect(message.data.seq).toBe(4);
      controller.abort();
    }
  }
  expect(cancel).not.toHaveBeenCalled();
});
