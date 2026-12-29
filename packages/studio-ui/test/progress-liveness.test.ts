import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Workspace } from "@pressmake/cloud-contract";
import { createCloudStudioTransport, createStudioRuntime } from "../src/runtime/index.js";

const at = "2026-12-01T00:00:00.000Z";
const digest = "a".repeat(64);
const writer = {
  jobId: "job", kind: "author", baseRevision: 1, stage: "editing", status: "running", lastSeq: 1,
} as const;

function page(activeJob: Workspace["activeJob"] = writer): Workspace {
  return {
    project: {
      projectId: "project", title: "Draft", engine: "phaser-2d", currentRevision: 1,
      revisionCount: 1, bestRevision: null, updatedAt: at, lastOpenedAt: null,
      metadataVersion: 1, coverUrl: null, activeJobStatus: activeJob?.status ?? null,
    },
    activeJob, best: null, preview: null, published: null,
    messages: { items: [], nextCursor: null }, revisions: { items: [], nextCursor: null },
  };
}

function completed() {
  const result = page(null);
  result.preview = {
    revision: 1, jobId: "job", buildId: "build", artifactDigest: digest, kind: "preview", status: "sealed",
    issuePath: "/api/v1/studio/builds/build/preview",
  };
  return result;
}

function event(seq: number) {
  const data = {
    jobId: "job", at, seq, stage: "editing", status: "running", kind: "usage",
    operationId: "op", usage: { unit: "credits", amount: 2 },
  };
  return "data: " + JSON.stringify({ type: "event", data }) + "\n\n";
}

function stalledBody(prefix = "retry: 5000\n\n") {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode(prefix));
    },
    cancel,
  });
  return {
    response: new Response(body), cancel,
    send: (bytes: string) => source.enqueue(new TextEncoder().encode(bytes)),
    close: () => source.close(),
  };
}

function studio() {
  const workspace = vi.fn(async (_signal: AbortSignal) => Response.json(page()));
  const events = vi.fn(async (_signal: AbortSignal) => new Response("retry: 5000\n\n"));
  const snapshot = vi.fn(async (_signal: AbortSignal) => Response.json({}));
  const writes: string[] = [];
  const cursors: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "https://studio.example");
    const path = url.pathname;
    if (init?.method !== "GET") {
      writes.push(path);
      if (path.endsWith("/cancel")) throw new Error("Lost cancel response");
      if (path.endsWith("/preview")) {
        return Response.json({
          build: {
            buildId: "build", revision: 1, artifactDigest: digest, projectId: "project", kind: "preview", status: "sealed",
            sourceManifestDigest: digest, compilerDigest: digest, dependencyLock: digest,
            runtimeVersion: "1.0.0", overlayDigest: digest, publishConfigDigest: digest, policyVersion: "1",
          },
          mount: {
            identity: { buildId: "build", artifactDigest: digest, mountId: "mount_test", generation: 1 },
            challenge: "e".repeat(43), muted: true, inputOwner: false, contractVersion: 1,
          },
          expiresAt: "2099-01-01T00:00:00Z",
          url: `https://d-${digest.slice(0, 32)}.preview.example/mount_test/1/${"c".repeat(43)}/index.html`,
        });
      }
      throw new Error("Unexpected write " + path);
    }
    if (path.endsWith("/events")) {
      cursors.push(url.searchParams.get("afterSeq") + "/" + new Headers(init.headers).get("last-event-id"));
      return events(init.signal!);
    }
    if (path.endsWith("/snapshot")) return snapshot(init.signal!);
    if (path.endsWith("/projects/project")) return workspace(init.signal!);
    throw new Error("Unexpected read " + path);
  });
  const transport = createCloudStudioTransport({ fetchImpl });
  transport.bindOwner!("alice");
  const progress = transport.progress;
  let active = 0, peak = 0;
  transport.progress = async function* (...args) {
    peak = Math.max(peak, ++active);
    try {
      yield* progress(...args);
    } finally {
      active--;
    }
  };
  const runtime = createStudioRuntime({ transport, workspace: true });
  onTestFinished(() => runtime.dispose());
  return { runtime, transport, events, snapshot, workspace, writes, cursors, readers: () => ({ active, peak }) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["headers", "body"])("recovers a 120s silent %s stall at 15s and mounts just once", async (stall) => {
  const { runtime, events, workspace, writes, readers } = studio();
  const body = stalledBody(stall === "headers" ? event(2) : "retry: 5000\n\n");
  if (stall === "headers") {
    // Deliberately ignore the abort. An obsolete response must never reach the runtime.
    events.mockImplementationOnce(() => new Promise(resolve =>
      setTimeout(() => resolve(body.response), 120_000)));
  } else {
    events.mockResolvedValueOnce(body.response);
  }
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(1000);
  workspace.mockImplementation(async () => Response.json(completed()));
  const recoveredAt = Date.now();
  await vi.advanceTimersByTimeAsync(13_999);
  expect(runtime.getSnapshot().activeJob?.status).toBe("running");
  expect(readers()).toEqual({ active: 1, peak: 1 });
  expect(workspace).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(Date.now() - recoveredAt).toBeLessThanOrEqual(20_000);
  expect(runtime.getSnapshot()).toMatchObject({
    activeJob: null, activePreviewBuildId: "build", usageByUnit: {}, notice: null,
  });
  expect(events.mock.calls[0]![0].aborted).toBe(true);
  expect(runtime.session!.signal.aborted).toBe(false);
  if (stall === "body") expect(body.cancel).toHaveBeenCalledOnce();
  const settled = runtime.getSnapshot();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runtime.getSnapshot()).toBe(settled);
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(readers()).toEqual({ active: 0, peak: 1 });
  expect(events).toHaveBeenCalledOnce();
  expect(workspace).toHaveBeenCalledTimes(2);
  expect(writes).toEqual(["/api/v1/studio/builds/build/preview"]);
});

it("keeps the cursor and counts replayed usage once when the writer is still running", async () => {
  const { runtime, events, workspace, cursors, readers, writes } = studio();
  const body = stalledBody(event(2));
  events.mockResolvedValueOnce(body.response).mockResolvedValueOnce(new Response(event(2) + event(3) + "retry: 5000\n\n"));
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(workspace).toHaveBeenCalledTimes(2);
  expect(cursors).toEqual(["1/1", "2/2"]);
  expect(readers().peak).toBe(1);
  expect(runtime.getSnapshot()).toMatchObject({ activeJob: { lastSeq: 3 }, usageByUnit: { credits: 4 } });
  expect(writes).toEqual([]);
});

it("renews on partial bytes for over 45s, including a slow first response", async () => {
  const { runtime, workspace, events } = studio();
  const body = stalledBody("ret");
  events.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(body.response), 14_000)));
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(14_000);
  for (const bytes of ["ry:", " 5", "000\n", "\n" + event(2)]) {
    await vi.advanceTimersByTimeAsync(14_000);
    body.send(bytes);
  }
  body.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toHaveBeenCalledOnce();
  expect(events.mock.calls[0]![0].aborted).toBe(false);
  expect(workspace).toHaveBeenCalledOnce();
  expect(runtime.getSnapshot()).toMatchObject({ activeJob: { lastSeq: 2 }, usageByUnit: { credits: 2 } });
  expect(runtime.getSnapshot().technicalLogs.map(log => log.type)).toEqual(["event"]);
});

it("bounds a stalled workspace read and backs off without starting another event reader", async () => {
  const { runtime, workspace, events, writes } = studio();
  events.mockResolvedValueOnce(stalledBody().response);
  await runtime.hydrate("project");
  const body = stalledBody("{");
  workspace.mockResolvedValueOnce(body.response).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json(page(null)));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(body.cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(body.cancel).toHaveBeenCalledOnce();
  expect(workspace.mock.calls[1]![0].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(2999);
  expect(workspace).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  expect(events).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});

it("confirms an unknown cancellation by GET alone, capping repeated offline retries", async () => {
  const { runtime, workspace, events, writes } = studio();
  await runtime.hydrate("project");
  workspace.mockRejectedValue(new Error("offline"));
  await expect(runtime.cancelActiveJob()).rejects.toThrow("Lost cancel response");
  expect(workspace).toHaveBeenCalledTimes(2);
  for (const ms of [1000, 2000, 4000, 4000]) {
    const before = workspace.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(workspace).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(workspace).toHaveBeenCalledTimes(before + 1);
  }
  workspace.mockResolvedValueOnce(Response.json(page(null)));
  await vi.advanceTimersByTimeAsync(4000);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(workspace).toHaveBeenCalledTimes(7);
  expect(events).toHaveBeenCalledOnce();
  expect(writes).toEqual(["/api/v1/studio/jobs/job/cancel"]);
});

it.each([true, false])("pauses hidden polls and shares one foreground read with the workbench (initially hidden %s)", async hidden => {
  const doc = Object.assign(new EventTarget(), { visibilityState: hidden ? "hidden" : "visible" });
  vi.stubGlobal("document", doc);
  const { runtime, events, workspace, writes } = studio();
  doc.addEventListener("visibilitychange", () => {
    runtime.setDocumentVisible(doc.visibilityState === "visible");
    if (doc.visibilityState === "visible") void runtime.refreshWorkspace();
  });
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(1000);
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(events).toHaveBeenCalledTimes(hidden ? 0 : 1);
  expect(workspace).toHaveBeenCalledOnce();
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(workspace).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(4999);
  expect(events).toHaveBeenCalledTimes(hidden ? 1 : 2);
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toHaveBeenCalledTimes(hidden ? 2 : 3);
  expect(writes).toEqual([]);
});

it("honors the full-page retry, 410 snapshot and authoritative waiting decision", async () => {
  const { runtime, events, snapshot, workspace, cursors, writes } = studio();
  const full = Array.from({ length: 128 }, (_, i) => event(i + 2)).join("");
  events.mockResolvedValueOnce(new Response("retry: 100\n\n" + full))
    .mockResolvedValueOnce(new Response(null, { status: 410 }));
  snapshot.mockResolvedValueOnce(Response.json({
    type: "snapshot", data: { jobId: "job", at, seq: 130, status: "waiting", stage: "waiting_decision" },
  }));
  await runtime.hydrate("project");
  workspace.mockResolvedValueOnce(Response.json(page({
    ...writer, lastSeq: 130, status: "waiting", stage: "waiting_decision", question: "Continue?",
  })));
  await vi.advanceTimersByTimeAsync(99);
  expect(cursors).toEqual(["1/1"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(cursors).toEqual(["1/1", "129/129"]);
  expect(snapshot).toHaveBeenCalledOnce();
  expect(runtime.getSnapshot()).toMatchObject({
    activeJob: { lastSeq: 130, streamMode: "idle" }, workspace: { activeJob: { question: "Continue?" } },
    usageByUnit: { credits: 256 },
  });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(workspace).toHaveBeenCalledTimes(2);
  expect(events).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([]);
});

it("bounds the HTTP snapshot after a pruned cursor and still checks the workspace", async () => {
  const { runtime, events, snapshot, workspace } = studio();
  events.mockResolvedValueOnce(new Response(null, { status: 410 }));
  snapshot.mockImplementationOnce(() => new Promise(() => {}));
  await runtime.hydrate("project");
  workspace.mockResolvedValueOnce(Response.json(page(null)));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(snapshot.mock.calls[0]![0].aborted).toBe(true);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  expect(events).toHaveBeenCalledOnce();
});

it.each([401, 403])("stops on %i from the event page or a reconciliation read", async status => {
  for (const where of ["events", "reconciliation"]) {
    const { runtime, events, workspace, writes } = studio();
    events.mockResolvedValueOnce(where === "events" ? new Response(null, { status }) : stalledBody().response);
    await runtime.hydrate("project");
    workspace.mockResolvedValueOnce(new Response(null, { status }));
    await vi.advanceTimersByTimeAsync(15_000);
    const stopped = runtime.getSnapshot();
    expect(stopped.notice?.code).toBe("ACCESS_LOST");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runtime.getSnapshot()).toBe(stopped);
    expect(workspace).toHaveBeenCalledTimes(where === "events" ? 1 : 2);
    expect(events).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
  }
});

it.each(["account", "project", "disconnect", "dispose"])("ignores late reconciliation after %s", async action => {
  const { runtime, transport, events, writes } = studio();
  events.mockResolvedValueOnce(stalledBody().response);
  await runtime.hydrate("project");
  let release!: (page: Workspace) => void;
  const read = vi.spyOn(transport, "loadWorkspace").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(15_000);
  const guard = read.mock.calls[0]![1];
  if (action === "account") transport.bindOwner!("bob");
  if (action === "project") {
    const other = page(null);
    other.project.projectId = "other";
    read.mockResolvedValueOnce(other);
    await runtime.session!.navigate("other");
  }
  if (action === "disconnect") runtime.disconnectProgressStream();
  if (action === "dispose") runtime.dispose();
  expect(guard.aborted).toBe(true);
  const before = runtime.getSnapshot();
  const listener = vi.fn();
  runtime.subscribe(listener);
  release(completed());
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runtime.getSnapshot()).toBe(before);
  expect(listener).not.toHaveBeenCalled();
  expect(events).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});

it("survives a 120s outage with silent reconciliation requests and no additional writes", async () => {
  const { runtime, events, workspace, readers, writes } = studio();
  events.mockImplementationOnce(() => new Promise(() => {}));
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(1000);
  workspace.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(119_000);
  expect(runtime.getSnapshot().activeJob?.status).toBe("running");
  expect(workspace.mock.calls.length).toBeLessThanOrEqual(8);
  workspace.mockImplementation(async () => Response.json(page(null)));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  expect(readers()).toEqual({ active: 0, peak: 1 });
  expect(writes).toEqual([]);
});

it("resumes the same writer after a lost cancel and a failed read without repeating the cancel", async () => {
  const { runtime, events, workspace, writes, cursors } = studio();
  events.mockResolvedValueOnce(stalledBody(event(2)).response);
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(1);
  workspace.mockRejectedValueOnce(new Error("offline"));
  await expect(runtime.cancelActiveJob()).rejects.toThrow("Lost cancel response");
  await vi.advanceTimersByTimeAsync(1000);
  expect(cursors).toEqual(["1/1", "2/2"]);
  expect(runtime.getSnapshot()).toMatchObject({
    activeJob: { status: "running", streamMode: "sse", lastSeq: 2 }, usageByUnit: { credits: 2 },
  });
  expect(writes).toEqual(["/api/v1/studio/jobs/job/cancel"]);
});

it("cancels a hidden reader immediately and adopts completion without reopening events", async () => {
  const { runtime, events, workspace, writes } = studio();
  const body = stalledBody();
  events.mockResolvedValueOnce(body.response);
  await runtime.hydrate("project");
  await vi.advanceTimersByTimeAsync(1);
  runtime.setDocumentVisible(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(body.cancel).toHaveBeenCalledOnce();
  workspace.mockResolvedValueOnce(Response.json(page(null)));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(workspace).toHaveBeenCalledOnce();
  runtime.setDocumentVisible(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  expect(events).toHaveBeenCalledOnce();
  expect(workspace).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([]);
});

it("fences a late preview grant even after reconciliation ended its own progress generation", async () => {
  const { runtime, transport, events, workspace } = studio();
  events.mockResolvedValueOnce(stalledBody().response);
  await runtime.hydrate("project");
  workspace.mockResolvedValueOnce(Response.json(completed()));
  const preview = transport.preview;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const grant = vi.spyOn(transport, "preview").mockImplementationOnce(async (...args) => {
    const result = await preview(...args);
    await pending;
    return result;
  });
  const revoke = vi.spyOn(transport, "revoke").mockResolvedValue();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(runtime.getSnapshot().activeJob).toBeNull();
  expect(grant).toHaveBeenCalledOnce();
  transport.bindOwner!("bob");
  const before = runtime.getSnapshot();
  release();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runtime.getSnapshot()).toBe(before);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("mount_test", 1);
});

it("does not replay a failed preview POST as part of the workspace retry", async () => {
  const { runtime, transport, events, workspace } = studio();
  events.mockResolvedValueOnce(stalledBody().response);
  await runtime.hydrate("project");
  workspace.mockImplementation(async () => Response.json({ ...completed(), activeJob: writer }));
  const grant = vi.spyOn(transport, "preview").mockRejectedValue(new Error("lost grant"));
  await vi.advanceTimersByTimeAsync(35_000);
  expect(grant).toHaveBeenCalledOnce();
  expect(workspace).toHaveBeenCalledTimes(2);
  expect(runtime.getSnapshot().activeJob?.streamMode).toBe("sse");
});

it("does not put a wall clock limit on a cloud edit", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    await new Promise(resolve => setTimeout(resolve, 120_000));
    return Response.json({
      ...writer, userId: "alice", projectId: "project", commandId: "edit", payloadDigest: digest,
      leaseOwner: null, leaseExpiresAt: null, generation: 1, checkpointDigest: null, cancelledAt: null, claimableAt: at,
    });
  });
  const transport = createCloudStudioTransport({ fetchImpl });
  const { signal } = new AbortController();
  const command = transport.edit({
    projectId: "project", commandId: "edit", baseRevision: 1, change: { kind: "prompt", prompt: "Add a tree" },
  }, signal);
  await vi.advanceTimersByTimeAsync(120_000);
  await expect(command).resolves.toMatchObject(writer);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls[0]![1]?.signal).toBe(signal);
  expect(signal.aborted).toBe(false);
});
