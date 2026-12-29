import { expect, it } from "vitest";
import type { Summary, Workspace } from "@pressmake/cloud-contract";
import { createCloudStudioTransport, createStudioRuntime, mergeProjects, type StudioTransport } from "../src/runtime/index.js";

const timestamp = "2026-12-01T00:00:00.000Z";
const project: Summary = {
  projectId: "project", title: "B", metadataVersion: 2, updatedAt: timestamp, engine: "phaser-2d",
  currentRevision: 1, bestRevision: null, activeJobStatus: null, coverUrl: null,
};

function workspace(revision: number): Workspace {
  const buildId = `b${revision}`;
  return {
    project: { ...project, currentRevision: revision, revisionCount: revision, lastOpenedAt: null },
    messages: { items: [], nextCursor: null }, revisions: { items: [], nextCursor: null },
    best: null, activeJob: null, published: null,
    preview: {
      revision, buildId, artifactDigest: revision.toString(16).padStart(64, "0"),
      jobId: "job", kind: "preview", status: "sealed", issuePath: `/api/v1/studio/builds/${buildId}/preview`,
    },
  };
}

type Grant = Awaited<ReturnType<StudioTransport["preview"]>>;
function grant(revision: number, generation: number): Grant {
  const { buildId, artifactDigest } = workspace(revision).preview!;
  const mountId = `mount_${generation}`;
  return {
    build: {
      buildId, revision, artifactDigest, projectId: project.projectId, kind: "preview", status: "sealed",
      sourceManifestDigest: artifactDigest, compilerDigest: artifactDigest, dependencyLock: artifactDigest,
      runtimeVersion: "1.0.0", overlayDigest: artifactDigest, publishConfigDigest: artifactDigest, policyVersion: "1",
    },
    mount: {
      identity: { buildId, artifactDigest, mountId, generation },
      challenge: "e".repeat(43), muted: true, inputOwner: false, contractVersion: 1,
    },
    expiresAt: "2099-01-01T00:00:00Z",
    url: `https://d-${"a".repeat(32)}.preview.example/${mountId}/${generation}/${"c".repeat(43)}/index.html`,
  };
}

async function mountedRuntime() {
  const transport = createCloudStudioTransport();
  let page = workspace(1);
  const revoked: [string, number][] = [];
  transport.loadWorkspace = async () => page;
  transport.revoke = async (id, generation) => { revoked.push([id, generation]); };
  transport.preview = async () => grant(1, 1);
  const runtime = createStudioRuntime({ transport, workspace: true, now: () => Date.parse(timestamp), userInputGraceMs: 0 });
  await runtime.hydrate(project.projectId);
  expect(runtime.getSnapshot().activePreviewBuildId).toBe("b1");

  // Return as soon as the operation has queued or requested a grant. The transport
  // deliberately ignores aborts so even an invalidated request can return a grant.
  let generation = 1;
  async function begin(revision: number, forceSwap = false) {
    page = forceSwap ? page : workspace(revision);
    let release!: (value: Grant) => void;
    let started!: (id: string) => void;
    const requested = new Promise<string>((resolve) => { started = resolve; });
    transport.preview = (id) => {
      started(id);
      return new Promise((resolve) => { release = resolve; });
    };
    const operation = forceSwap
      ? runtime.mountOrQueuePreview(`b${revision}`, revision, undefined, { forceSwap: true })
      : runtime.hydrate(project.projectId);
    const id = await Promise.race([requested, operation.then(() => null)]);
    if (id === null) return null;
    expect(id).toBe(`b${revision}`);
    const response = grant(revision, ++generation);
    return {
      generation, revision, forceSwap,
      async finish(value = response) {
        release(value);
        await operation;
      },
    };
  }
  return { runtime, begin, revoked };
}

it.each([true, false])("keeps b1 playing when b2 returns late (b3 queued: %s)", async (queueNewer) => {
  const { runtime, begin, revoked } = await mountedRuntime();
  try {
    const delayed = await begin(2);
    runtime.notifyUserInput();
    if (queueNewer) expect(await begin(3)).toBeNull();
    await delayed!.finish();
    expect(runtime.getSnapshot()).toMatchObject({
      stageInteraction: "playing", activePreviewBuildId: "b1",
      activePreview: { mount: { identity: { mountId: "mount_1", generation: 1 } } },
      pendingPreview: { buildId: queueNewer ? "b3" : "b2" },
    });
    expect(revoked).toEqual([["mount_2", 2]]);
  } finally {
    runtime.dispose();
  }
});

it("keeps B(v2) when the next page has A(v1) at the same millisecond", () => {
  const stale = { ...project, title: "A", metadataVersion: 1, currentRevision: 3, activeJobStatus: "running" as const };
  expect(mergeProjects([project], { items: [stale], nextCursor: "next" })).toEqual({
    items: [{ ...stale, title: "B", metadataVersion: 2 }], nextCursor: "next",
  });
});
