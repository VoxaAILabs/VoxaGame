import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRestrictedWorkspaceOps, LocalCasStore } from "@pressmake/core";
import { expect, it } from "vitest";
import { editProjectContext } from "./project-map.js";

it("reopens verified snapshots, follows the actual parent across a branch and discards foreign or stale state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pm-project-pointers-"));
  try {
    const dir = join(root, "game");
    const store = new LocalCasStore(join(root, "cas"));
    await store.init();
    const ops = createRestrictedWorkspaceOps(root);
    const config = (speed: number) => JSON.stringify({ specs: [{ key: "speed" }], values: { speed } });
    await ops.writeText("game/src/config.json", config(4));
    await ops.writeText("game/start.ts", "import './before'");
    await ops.writeText("game/before.ts", "state.speed");
    const first = await store.snapshotSource(dir);
    await ops.deleteFile("game/before.ts");
    await ops.writeText("game/src/config.json", config(5));
    await ops.writeText("game/start.ts", "import './now'");
    await ops.writeText("game/now.ts", 'export function step(p) { p.speed *= 2 }\nconst item = {objectId:"a", tuningKeys:["speed"]}');
    const latest = await store.snapshotSource(dir);
    await ops.writeText("game/start.ts", "import './uncommitted'");
    const base = { revision: 7, sourceRev: latest.sourceRev, casVersion: 9 };
    const sync = { previewRev: 7, casVersion: 9 };
    const revisions = new Map([
      [3, { projectId: "p", revision: 3, sourceRev: first.sourceRev, parentRevision: null }],
      [7, { projectId: "p", revision: 7, sourceRev: latest.sourceRev, parentRevision: 3 }],
    ]);
    const ctx = {
      project: { projectId: "p" }, store: new LocalCasStore(join(root, "cas")),
      ledger: {
        getRevision: (id: string, revision: number) => id === "p" ? revisions.get(revision) : null,
        getProjectSyncState: () => sync,
      },
    } as unknown as Parameters<typeof editProjectContext>[0];
    const controller = new AbortController();
    const read = () => editProjectContext(ctx, base, undefined, controller.signal);
    const block = await read();
    expect(block).toContain("Base v7");
    expect(block).not.toMatch(/uncommitted|function step|\\.speed \\*=/);
    const result = JSON.parse(block!.split("\n")[1]!);
    expect(result.parent).toBe(3);
    expect(result.changedKeys).toEqual(["speed"]);
    expect(result.changes).toContainEqual({ path: "before.ts", status: "absent" });
    expect(result.possible).toContainEqual(["speed", "now.ts", 1, "member write"]);
    const pick = await editProjectContext(ctx, base, { objectId: "a", sceneId: "main" }, controller.signal);
    expect(pick).toContain('"matchesId":true');
    expect(await read()).not.toContain("matchesId");
    sync.casVersion++;
    expect(await read()).toBeUndefined();
    sync.casVersion--;
    revisions.get(3)!.projectId = "other";
    expect(await read()).not.toContain("before.ts");
    revisions.get(7)!.projectId = "other";
    expect(await read()).toBeUndefined();
    controller.abort();
    await expect(read()).rejects.toMatchObject({ name: "AbortError" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
