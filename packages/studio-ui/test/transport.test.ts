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
        type: "snapshot",
        data: { jobId, seq: afterSeq + 1, status: "running", stage: "build", at: "2026-12-20T12:00:00Z" },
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

import { createCloudStudioTransport } from "../src/runtime/cloud-transport.js";
import { STUDIO_V2_ACCEPT } from "@pressmake/cloud-contract";

it("isolates workspace negotiation, returns conflicts and never JSON encodes cover bytes", async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, data: { items: [], nextCursor: null } }))
    .mockResolvedValueOnce(
      Response.json(
        { ok: false, error: { code: "METADATA_CONFLICT", message: "Changed", retryable: false } },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, data: { coverId: "a".repeat(64) } }));
  const api = createCloudStudioTransport({ fetchImpl });
  const { signal } = new AbortController();
  await api.listProjects(signal, "next");
  expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({ accept: STUDIO_V2_ACCEPT });
  await expect(api.renameProject("p", "Title", 3, signal)).rejects.toMatchObject({
    status: 409,
    code: "METADATA_CONFLICT",
  });
  expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
    op: "rename",
    title: "Title",
    ifMetadataVersion: 3,
  });
  const blob = new Blob(["image"], { type: "image/webp" });
  await api.uploadCover("p", { revision: 1, buildId: "b" }, blob, signal);
  expect(fetchImpl.mock.calls[2]?.[1]?.body).toBe(blob);
  await expect(
    api.uploadCover(
      "p",
      { revision: 1, buildId: "b" },
      new Blob([new Uint8Array(2097153)], { type: "image/png" }),
      signal,
    ),
  ).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});
