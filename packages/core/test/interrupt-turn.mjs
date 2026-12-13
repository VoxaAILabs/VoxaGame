import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { LocalCasStore, LocalLedger, TurnOrchestrator } from "../dist/index.js";
import { makeFakeEngine, makeFakeSession, makeEvidence } from "../dist/turn-recovery.fixture.js";

const [root, boundary, change] = process.argv.slice(2);
const workspaceDir = path.join(root, "workspace");
const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
const project = ledger.getProject("recovery");
const store = new LocalCasStore(path.join(root, "cas"));
const engine = makeFakeEngine();
const session = makeFakeSession();

function stopAt(phase) {
  if (phase !== boundary) return;
  writeFileSync(path.join(root, "boundary"), phase);
  process.kill(process.pid, "SIGKILL");
}
session.nextMutator = async (dir) => {
  stopAt("before-write");
  if (change === "unchanged") return;
  await writeFile(path.join(dir, "src/main.ts"), "export const version = 2;\n");
};
const orch = new TurnOrchestrator({
  workspaceDir, project, ledger, store, engine, session,
  playtest: { suiteVersion: "1.0.0", async run({ artifact }) {
    stopAt("bound-playtest");
    return makeEvidence(artifact.artifactDigestHex, true);
  } },
  onPhaseHook: stopAt,
});
await orch.execute({
  commandId: "interrupted", projectId: "recovery", kind: "create", prompt: "Add a recovery marker",
  workerEpoch: 1, expectedRevision: 0, expectedCasVersion: 0,
  createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
}, (event) => {
  if (event.type === "build_finished" && event.ok) stopAt("sealed-unbound");
});
throw new Error("Did not reach " + boundary);
