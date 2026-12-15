import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { createRuntimeSession, type RuntimeGameDocument } from "@pressmake/three-runtime/runtime-session";
import {
  DEFAULT_LAN_FEEDBACK_SHARE_TTL_MS,
  startLanFeedbackServer,
  type LanFeedbackServerHandle,
} from "./lan-feedback-server.js";
import { startHostLanFeedbackPreview } from "./host-lan-feedback-bridge.js";
import { StatefulShareFeedbackService } from "./stateful-share-feedback.js";

const tempDirs: string[] = [];
const handles: LanFeedbackServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.close().catch(() => {});
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("lan-feedback-server default share TTL (Y8)", () => {
  it("defaults LAN QR share expiry to 60 minutes (60 * 60_000 ms)", async () => {
    expect(DEFAULT_LAN_FEEDBACK_SHARE_TTL_MS).toBe(60 * 60_000);

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-lan-ttl-"));
    tempDirs.push(root);
    const stageDir = path.join(root, "stage");
    const casDir = path.join(root, "cas");
    const wsDir = path.join(root, "ws");
    const { mkdir } = await import("node:fs/promises");
    await Promise.all([mkdir(stageDir, { recursive: true }), mkdir(wsDir, { recursive: true })]);
    await writeFile(path.join(stageDir, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf8");

    const cas = new LocalCasStore(casDir);
    await cas.init();
    const artifact = await cas.sealBuiltOutput({
      rawOutDir: stageDir,
      engineId: "three-3d",
      entry: "index.html",
      servingProfile: "standard-static",
      durationMs: 1,
    });

    const doc: RuntimeGameDocument = {
      schemaVersion: 1,
      projectId: "proj-lan-ttl",
      seed: 1,
      artRecipeId: "kinetic-arcade-coastal",
      cameraEntityId: "cam",
      entities: [],
    };
    const session = createRuntimeSession({ projectSessionEpoch: 1 });
    session.load(doc, []);
    const bookmark = session.createBookmark("core_action", "start");
    const feedbackService = new StatefulShareFeedbackService({
      workspaceDir: wsDir,
      projectId: doc.projectId,
    });

    const fixedNow = Date.parse("2026-12-16T00:00:00.000Z");
    const handle = await startLanFeedbackServer({
      artifact,
      projectId: doc.projectId,
      projectTitle: "TTL Check",
      shareCheckpointId: "chk-1",
      documentRevision: session.getDocumentRevision(),
      trustedSession: session,
      baseBookmarkId: bookmark.bookmarkId,
      allowedSceneIds: ["main"],
      feedbackService,
      lanHost: "192.168.1.50",
      bindHost: "127.0.0.1",
      now: () => fixedNow,
    });
    handles.push(handle);

    expect(Date.parse(handle.expiresAt) - fixedNow).toBe(60 * 60_000);
    expect(handle.sharePayload.expiresAt).toBe(handle.expiresAt);
  });

  it("aligns startHostLanFeedbackPreview default TTL to 60 minutes (60 * 60_000 ms)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-lan-bridge-ttl-"));
    tempDirs.push(root);
    const stageDir = path.join(root, "stage");
    const casDir = path.join(root, "cas");
    const wsDir = path.join(root, "ws");
    const { mkdir } = await import("node:fs/promises");
    await Promise.all([mkdir(stageDir, { recursive: true }), mkdir(wsDir, { recursive: true })]);
    await writeFile(path.join(stageDir, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf8");

    const cas = new LocalCasStore(casDir);
    await cas.init();
    const artifact = await cas.sealBuiltOutput({
      rawOutDir: stageDir,
      engineId: "three-3d",
      entry: "index.html",
      servingProfile: "standard-static",
      durationMs: 1,
    });

    const ctx = {
      project: { projectId: "proj-bridge-ttl", name: "Bridge TTL Check" },
      projectSessionId: "sess-bridge-ttl",
      ledger: { getRevision: () => ({ sourceRev: "sealed", artifactDigestHex: artifact.artifactDigestHex }) },
      store: { readSourceFile: async () => null },
    } as unknown as Parameters<typeof startHostLanFeedbackPreview>[0]["ctx"];

    const before = Date.now();
    const preview = await startHostLanFeedbackPreview({
      ctx,
      artifact,
      targetRevNum: 1,
      seed: 1,
      sceneId: "main",
      defaultProfileSceneId: "main",
      lanIps: ["192.168.1.51"],
      creatorSession: null,
      feedbackService: new StatefulShareFeedbackService({ workspaceDir: wsDir, projectId: "proj-bridge-ttl" }),
    });
    const after = Date.now();
    handles.push(preview.handle);

    expect(preview.info.expiresAt).toBe(preview.handle.expiresAt);
    const expiresMs = Date.parse(preview.handle.expiresAt);
    expect(expiresMs - before).toBeGreaterThanOrEqual(60 * 60_000 - 2_000);
    expect(expiresMs - after).toBeLessThanOrEqual(60 * 60_000 + 2_000);
  });
});
