import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { getCreatorSessionStateOp, type HostCreatorSessionBridge } from "./host-session-ops.js";
import { DraftJournalStorage } from "./draft-journal-storage.js";
import { editSpeed, initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";

it("exposes only confirmed edits to the host, direct snapshot and listeners while a write later fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-confirmed-draft-"));
  let release!: () => void;
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  try {
    await initializeDraftWorkspace(dir);
    const session = await openDraft(dir);
    const bridge = { requireProject: () => ({}), requireCreatorSession: () => session, assertNotClosing() {}, assertMatchingProjectId() {} } as unknown as HostCreatorSessionBridge;
    const hostRead = () => getCreatorSessionStateOp(bridge, { projectId: "draft" });
    const events: number[] = [];
    session.subscribe((snapshot) => events.push(Number(snapshot.documentView.values.speed)));
    const blockedFile = path.join(session.getSessionDir(), "entity-patches.json");
    await mkdir(blockedFile, { recursive: true });
    let notify!: () => void;
    const entered = new Promise<void>((resolve) => { notify = resolve; });
    const assertCurrent = DraftJournalStorage.prototype.assertCurrent;
    vi.spyOn(DraftJournalStorage.prototype, "assertCurrent").mockImplementationOnce(async function (this: DraftJournalStorage, ...args) {
      const checked = await assertCurrent.apply(this, args);
      notify();
      await proceed;
      return checked;
    });
    const rejected = expect(editSpeed(session, 7)).rejects.toThrow();
    await entered;
    const observed = await hostRead();
    const direct = session.getSnapshot();
    const revision = session.getDocumentRevision();
    const config = session.getConfigDraft();
    release();
    await rejected;
    expect(observed).toMatchObject({ documentRevision: 0, dirty: false, undoCount: 0, documentView: { values: { speed: 0 } } });
    expect(direct).toEqual(observed);
    expect(revision).toBe(0);
    expect(config.values.speed).toBe(0);
    expect(events).toEqual([]);
    expect((await openDraft(dir)).getSnapshot().documentView.values.speed).toBe(0);
    await rm(blockedFile, { recursive: true });
    expect((await editSpeed(session, 7)).result.status).toBe("accepted");
    expect((await hostRead()).documentView.values.speed).toBe(7);
    expect(events).toEqual([7]);
    // A real checkpoint callback already owns the session queue.
    expect((await session.createCheckpoint({ persistToCas: async () => {
      expect((await hostRead()).documentView.values.speed).toBe(7);
      return { committedRevision: null };
    } })).ok).toBe(true);
  } finally {
    release();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
