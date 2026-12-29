import { expect, it, vi } from "vitest";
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
  async function begin(revision: number, action: "hydrate" | "history" | "accept" = "hydrate") {
    if (action === "hydrate") page = workspace(revision);
    let release!: (value: Grant) => void;
    let started!: (id: string) => void;
    const requested = new Promise<string>((resolve) => { started = resolve; });
    transport.preview = (id) => {
      started(id);
      return new Promise((resolve) => { release = resolve; });
    };
    const operation = action === "hydrate"
      ? runtime.hydrate(project.projectId)
      : action === "accept"
        ? runtime.applyPendingPreview()
        : runtime.mountOrQueuePreview(`b${revision}`, revision, new AbortController().signal, { forceSwap: true });
    const id = await Promise.race([requested, operation.then(() => null)]);
    if (id === null) return null;
    expect(id).toBe(`b${revision}`);
    const response = grant(revision, ++generation);
    return {
      generation, revision, forced: action !== "hydrate",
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

it("invalidates a pending grant on queue even if play stops before it returns", async () => {
  const { runtime, begin, revoked } = await mountedRuntime();
  try {
    const delayed = await begin(2);
    runtime.notifyUserInput();
    expect(await runtime.mountOrQueuePreview("b3", 3)).toBe("queued");
    runtime.setStageInteraction("paused");
    await delayed!.finish();
    expect(runtime.getSnapshot()).toMatchObject({ activePreviewBuildId: "b1", pendingPreview: { buildId: "b3" } });
    expect(revoked).toEqual([["mount_2", 2]]);
  } finally {
    runtime.dispose();
  }
});

it("mounts the settled preview when accepting the workspace ends its own polling loop", async () => {
  vi.useFakeTimers();
  const transport = createCloudStudioTransport();
  let page = workspace(1);
  page.activeJob = {
    jobId: "job", baseRevision: 1, stage: "pending_reconciliation", status: "waiting",
    kind: "author", lastSeq: 1,
  };
  transport.loadWorkspace = async () => page;
  transport.preview = async (id) => grant(Number(id.slice(1)), Number(id.slice(1)));
  transport.revoke = async () => {};
  const runtime = createStudioRuntime({ transport, workspace: true });
  try {
    await runtime.hydrate(project.projectId);
    page = workspace(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(runtime.getSnapshot()).toMatchObject({ activeJob: null, activePreviewBuildId: "b2" });
  } finally {
    runtime.dispose();
    vi.useRealTimers();
  }
});

it("discards a late history grant from a disposed session even with an independent request signal", async () => {
  const { runtime, begin, revoked } = await mountedRuntime();
  try {
    const request = await begin(2, "history");
    runtime.session!.dispose();
    await request!.finish();
    expect(runtime.getSnapshot().activePreviewBuildId).toBe("b1");
    expect(revoked).toEqual([["mount_2", 2]]);
  } finally {
    runtime.dispose();
  }
});

it("does not revoke the active identity if a stale response repeats its grant", async () => {
  const { runtime, begin, revoked } = await mountedRuntime();
  try {
    const request = await begin(1, "history");
    runtime.invalidatePreviewRequest();
    await request!.finish(grant(1, 1));
    expect(revoked).toEqual([]);
  } finally {
    runtime.dispose();
  }
});

const actions = ["hydrate", "hydrate", "play", "pause", "accept", "history", "reselect", "first", "last"] as const;
type Step = typeof actions[number] | { version: number };

function schedule(seed: number): Step[] {
  const draw = (range: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % range;
  };
  return Array.from({ length: 20 }, (_, i) =>
    i % 5 === 4 ? { version: 1 + draw(6) } : actions[draw(actions.length)]!);
}

async function replay(steps: Step[]) {
  const { runtime, begin, revoked } = await mountedRuntime();
  type Request = NonNullable<Awaited<ReturnType<typeof begin>>>;
  const inflight: Request[] = [];
  const released: [string, number][] = [];
  let displayed = { revision: 1, generation: 1 };
  let selected: Request | null = null;
  let pending: number | null = null;
  let playing = false;
  let server = 1;
  let summary = project;
  let newestVersion = project.metadataVersion;
  let title = project.title;
  try {
    // Drain outstanding grants in reverse order, including after shrinking the schedule.
    const remaining = [...steps];
    while (remaining.length || inflight.length) {
      const step = remaining.shift() ?? "last";
      if (typeof step === "object") {
        const page = { ...project, title: `v${step.version}`, metadataVersion: step.version, currentRevision: server };
        if (step.version >= newestVersion) {
          title = page.title;
          newestVersion = step.version;
        }
        summary = mergeProjects([summary], { items: [page], nextCursor: null }).items[0]!;
        expect(summary).toEqual({ ...page, title, metadataVersion: newestVersion });
      } else if (step === "play") {
        runtime.notifyUserInput();
        playing = true;
      } else if (step === "pause") {
        runtime.setStageInteraction("paused");
        playing = false;
      } else if (step === "reselect") {
        runtime.invalidatePreviewRequest();
        selected = null;
      } else if (step === "first" || step === "last") {
        const response = step === "first" ? inflight.shift() : inflight.pop();
        if (!response) continue;
        await response.finish();
        const accepted = response === selected && (response.forced || !playing);
        const discarded = accepted ? displayed : response;
        released.push([`mount_${discarded.generation}`, discarded.generation]);
        if (accepted) {
          displayed = response;
          if (pending === response.revision) pending = null;
        } else if (response === selected) {
          pending = response.revision;
        }
      } else {
        if (step === "accept" && pending === null) continue;
        if (step === "accept") playing = false;
        const revision = step === "hydrate" ? ++server : step === "history" ? Math.max(1, server - 1) : pending!;
        if (step === "hydrate") pending = playing ? revision : null;
        selected = await begin(revision, step);
        expect(selected === null).toBe(step === "hydrate" && playing);
        if (selected) inflight.push(selected);
      }

      const state = runtime.getSnapshot();
      expect(state.workspace?.preview?.revision).toBe(server);
      expect(state.stageInteraction === "playing").toBe(playing);
      expect(state.activePreviewBuildId).toBe(`b${displayed.revision}`);
      expect(state.activePreview?.mount.identity).toEqual(grant(displayed.revision, displayed.generation).mount.identity);
      expect(state.pendingPreview?.revision ?? null).toBe(pending);
      expect(revoked).toEqual(released);
    }
  } finally {
    runtime.dispose();
  }
}

const seeds = Array.from({ length: 128 }, (_, i) => (0xf0400000 ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0);
it.each(seeds)("F04 preview selection and same-ms titles, seed %i", async (seed) => {
  let steps = schedule(seed);
  try {
    await replay(steps);
  } catch (error) {
    // Restart deletion after each reduction until no single step can be removed.
    for (let i = 0; i < steps.length;) {
      const candidate = steps.filter((_, index) => index !== i);
      try {
        await replay(candidate);
        i++;
      } catch (failure) {
        steps = candidate;
        error = failure;
        i = 0;
      }
    }
    throw new Error(`F04 seed=${seed} minimal=${JSON.stringify(steps)}`, { cause: error });
  }
});
