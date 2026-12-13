import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CreatorSession } from "./creator-session.js";

export async function initializeDraftWorkspace(workspaceDir: string) {
  await mkdir(path.join(workspaceDir, "src"));
  const bytes = JSON.stringify({ schemaVersion: 1, specs: [
    { key: "speed", label: "Speed", type: "number", defaultValue: 0, min: 0, max: 20, step: 1, category: "feel" },
  ], values: { speed: 0 } });
  await writeFile(path.join(workspaceDir, "src/config.json"), bytes);
  return bytes;
}
export function openDraft(workspaceDir: string, mirror = false) {
  return CreatorSession.open({ workspaceDir, projectId: "draft", projectSessionId: "session",
    projectSessionEpoch: 1, engineId: "phaser-2d", syncWorkspaceConfig: mirror });
}
export function editSpeed(session: CreatorSession, value: number) {
  return session.dispatchEditCommand({ operationId: "speed-" + value,
    projectSessionEpoch: session.getEpoch(), expectedDocumentRevision: session.getDocumentRevision(),
    source: "slider", target: { kind: "param", key: "speed" }, patch: { speed: value } });
}
