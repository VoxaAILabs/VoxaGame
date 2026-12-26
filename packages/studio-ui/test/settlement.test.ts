import { expect, it, vi } from "vitest";
import { createCloudStudioTransport, createStudioRuntime } from "../src/runtime/index.js";
import type { Workspace } from "@pressmake/cloud-contract";

function page(stage: string): Workspace {
  return {
    project: { projectId: "project", title: "Draft", engine: "phaser-2d", currentRevision: 1,
      revisionCount: 1, bestRevision: null, updatedAt: new Date().toISOString(), lastOpenedAt:null,
      metadataVersion: 1, coverUrl: null, activeJobStatus: null },
    activeJob: stage === "done" ? null : { jobId:"job", baseRevision:1, stage,
      kind:"author", status:stage === "editing" ? "running" : "waiting", lastSeq:1 },
    messages:{ items:[],nextCursor:null }, revisions:{ items:[],nextCursor:null },
    best:null, preview:null, published:null,
  };
}
it("polls only a visible reconciliation, caps backoff, stops at a decision and reattaches just once", async () => {
  vi.useFakeTimers();
  const transport = createCloudStudioTransport();
  const read = vi.fn().mockResolvedValue(page("pending_reconciliation"));
  transport.loadWorkspace = read;
  transport.progress = vi.fn(async function* (_id, _after, signal) {
    await new Promise<void>(done => signal.addEventListener("abort", () => done(), {once:true}));
  });
  const start = vi.spyOn(transport, "start"), edit = vi.spyOn(transport, "edit"), cancel = vi.spyOn(transport, "cancel");
  const runtime = createStudioRuntime({transport, workspace:true});
  try {
    await runtime.hydrate("project");
    for (const interval of [2000,4000,8000,16000,30000,30000]) {
      const count = read.mock.calls.length;
      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(read).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(count+1);
    }
    runtime.setDocumentVisible(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(7);
    read.mockResolvedValue(page("waiting_decision"));
    runtime.setDocumentVisible(true);
    await vi.advanceTimersByTimeAsync(65000);
    expect(read).toHaveBeenCalledTimes(8);
    expect(runtime.getSnapshot().activeJob?.stage).toBe("waiting_decision");
    expect(transport.progress).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(page("pending_reconciliation")).mockResolvedValue(page("editing"));
    await runtime.refreshWorkspace();
    await vi.advanceTimersByTimeAsync(65000);
    expect(transport.progress).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().activeJob?.stage).toBe("editing");
    read.mockResolvedValue(page("done"));
    await runtime.refreshWorkspace();
    expect(runtime.getSnapshot().activeJob).toBeNull();
    for (const write of [start,edit,cancel]) expect(write).not.toHaveBeenCalled();
  } finally {runtime.dispose(); vi.useRealTimers();}
});

it("aborts pending reads on hide and ignores late results after teardown", async () => {
  vi.useFakeTimers();
  const transport = createCloudStudioTransport();
  const runtime = createStudioRuntime({transport, workspace:true});
  let finish!: (value: Workspace) => void;
  const read = vi.fn().mockResolvedValueOnce(page("pending_reconciliation"))
    .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  transport.loadWorkspace = read;
  try {
    await runtime.hydrate("project");
    await vi.advanceTimersByTimeAsync(2000);
    runtime.setDocumentVisible(false);
    expect(read.mock.calls[1]![1].aborted).toBe(true);
    finish(page("done"));
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.getSnapshot().activeJob?.stage).toBe("pending_reconciliation");
    runtime.setDocumentVisible(true);
    await vi.advanceTimersByTimeAsync(2000);
    runtime.dispose();
    expect(read.mock.calls[2]![1].aborted).toBe(true);
    finish(page("editing"));
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {runtime.dispose(); vi.useRealTimers();}
});

it("only accepts command results from the bound owner and opts into rule metadata on workspace reads", async () => {
  const ack = {userId:"alice", commandId:"cmd",jobId:"job",projectId:"project"};
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ok:true,data:ack}))
    .mockResolvedValueOnce(Response.json({ok:true,data:{...ack,userId:"bob"}}))
    .mockResolvedValueOnce(Response.json({ok:true,data:page("done")}));
  const transport = createCloudStudioTransport({fetchImpl});
  transport.bindOwner!("alice");
  const signal = new AbortController().signal;
  expect(await transport.findCommand!("cmd", signal)).toEqual(ack);
  await expect(transport.findCommand!("cmd", signal)).rejects.toThrow("identity mismatch");
  await transport.loadWorkspace("project",signal);
  expect(fetchImpl.mock.calls[2]![1]?.headers).toMatchObject({"x-studio-owner":"alice","x-studio-rule-checks":"1"});
});
