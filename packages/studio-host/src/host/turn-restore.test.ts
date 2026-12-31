import { DatabaseSync } from "node:sqlite";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { StudioHost } from "../host.js";
import type { LocalLedger } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import type { StudioProjectSnapshot } from "./types.js";

const hosts: StudioHost[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function scope(state: StudioProjectSnapshot) {
  return {
    projectId: state.project.projectId, projectSessionId: state.projectSessionId,
    expectedRevision: state.pointers.previewRev!, expectedCasVersion: state.pointers.casVersion,
  };
}

function review(state: StudioProjectSnapshot, revision = 2) {
  const find = (id: number) => state.revisions.find(r => r.revision === id)!;
  return { ...scope(state), revision, sourceRev: find(revision).sourceRev,
    expectedSourceRev: find(state.pointers.previewRev!).sourceRev };
}

async function setup() {
  const targetDir = await mkdtemp(path.join(os.tmpdir(), "turn-restore-"));
  dirs.push(targetDir);
  const playtest = makePassingPlaytest();
  const play = vi.spyOn(playtest, "run");
  let edit: (root: string) => Promise<void>;
  const factory = vi.fn(() => {
    const session = createDeterministicStudioSession();
    const run = session.run.bind(session);
    session.run = async (req, emit) => {
      await edit(req.workspaceDir);
      return { ...await run(req, emit), finalText: "Author edit", inputTokens: 20, outputTokens: 10, costUsd: 0.012 };
    };
    return session;
  });
  const host = new StudioHost({ playtest, codingSessionFactory: factory });
  hosts.push(host);
  const created = await host.createProject({
    targetDir, engineId: "phaser-2d", skeletonId: "pixel-dash", name: "Test", autoBootstrapV1: false,
  });
  const initial = await host.ensureV1Bootstrapped({ projectId: created.project.projectId, projectSessionId: created.projectSessionId });
  expect(initial?.committed, initial?.errorMessage).toBe(true);
  const author = async (fn: typeof edit) => {
    edit = fn;
    const result = await host.submitAgentTurn({
      ...scope(await host.getProjectState()), prompt: "Change the game", effortMode: "auto",
      depthMode: "fast-prototype", maxAiRepairRounds: 0,
    });
    expect(result.committed, result.errorMessage).toBe(true);
    return host.getProjectState();
  };
  const costs = () => {
    const db = new DatabaseSync(path.join(targetDir, ".pressmake", "ledger.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT * FROM cost_ledger ORDER BY rowid").all(); } finally { db.close(); }
  };
  const file = (name: string) => readFile(path.join(targetDir, name), "utf8");
  return { host, author, play, factory, costs, file, targetDir };
}

const change = (name: string, text: string) => (dir: string) => appendFile(path.join(dir, name), text);

it("requires a complete winning refinement chain and never selects its prefix as a separate turn", async () => {
  const { host, author } = await setup();
  await author(change("src/main.ts", "\n// original"));
  await author(change("src/lighting.ts", "export const light = 1;"));
  const later = await author(change("src/style.css", "\n/* later */"));
  // SQLite attempts and snapshots are real. Project a simulated winning
  // review onto v3 without running the critic or changing persisted evidence.
  const ledger = (host as unknown as { activeProject: { ledger: LocalLedger } }).activeProject.ledger;
  const ref = later.revisions.find(r => r.revision === 3)!;
  const id = "studio-refine-r1-from-v2-12345678";
  const original = ledger.getRevision.bind(ledger);
  const attempt = ledger.getAttemptByCommandId(ref.commandId)!;
  const proof = ledger.getEvidence(ref.evidenceId)!;
  const attempts = ledger.getAttemptByCommandId.bind(ledger);
  const evidence = ledger.getEvidence.bind(ledger);
  const versionSpy = vi.spyOn(ledger, "getRevision").mockImplementation((project, n) =>
    n === 3 ? { ...ref, commandId: id } : original(project, n));
  const attemptSpy = vi.spyOn(ledger, "getAttemptByCommandId").mockImplementation(cmd =>
    cmd === id ? { ...attempt, commandId: id } : attempts(cmd));
  const proofSpy = vi.spyOn(ledger, "getEvidence").mockImplementation(key => key === ref.evidenceId ? {
    ...proof, visualCriticVerdict: {
      decision: "visual_passed", artifactDigestHex: ref.artifactDigestHex, blindIsolationVerified: true,
      pairwise: { candidateAId: "rev-2", candidateBId: "round-1", winner: "B", scoreDelta: 1 },
    } as NonNullable<typeof proof.visualCriticVerdict>,
  } : evidence(key));
  try {
    expect(await host.previewTurnRestore(review(later, 2))).toMatchObject({ status: "blocked", reason: "lineage" });
    const req = review(later, 3);
    const plan = await host.previewTurnRestore(req);
    expect(plan).toMatchObject({ status: "ready", baseRevision: 1, files: [
      { path: "src/lighting.ts", action: "remove" }, { path: "src/main.ts", action: "replace" },
    ] });
    if (plan.status !== "ready") throw new Error(plan.reason);
    proofSpy.mockRestore();
    expect(await host.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "lost-proof" }))
      .toMatchObject({ status: "blocked", reason: "lineage" });
    expect((await host.getProjectState()).pointers.previewRev).toBe(4);
  } finally {
    proofSpy.mockRestore();
    attemptSpy.mockRestore();
    versionSpy.mockRestore();
  }
}, 120_000);

it("commits an inverse from the live head, then redoes the exact prior source after reopening without model usage", async () => {
  const { host, author, file, costs, factory, targetDir } = await setup();
  const baseline = await host.getProjectState();
  const main = await file("src/main.ts");
  await author(change("src/main.ts", "\n// first turn\n"));
  const later = await author(change("src/style.css", "\n/* keep later edit */\n"));
  expect(later.costSummary!.llmTurns).toBe(baseline.costSummary!.llmTurns + 2);
  const charges = costs();
  const calls = factory.mock.calls.length;
  const req = review(later);
  const plan = await host.previewTurnRestore(req);
  expect(plan).toMatchObject({ status: "ready", direction: "undo", files: [{ path: "src/main.ts", action: "replace" }] });
  if (plan.status !== "ready") throw new Error(plan.reason);
  const result = await host.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "undo" });
  expect(result).toMatchObject({ status: "executed", result: { committed: true, verificationTrack: "full_gate",
    revision: { revision: 4, parentRevision: 3 } } });
  expect(await file("src/main.ts")).toBe(main);
  expect(await file("src/style.css")).toContain("keep later edit");
  const undone = await host.getProjectState();
  expect(undone.costSummary).toEqual(later.costSummary);
  expect(costs()).toEqual(charges);
  const oldRedo = await host.previewTurnRestore(review(undone, 4));
  if (oldRedo.status !== "ready") throw new Error(oldRedo.reason);
  await host.closeProject();
  const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
  expect(reopened.projectSessionId).not.toBe(later.projectSessionId);
  const redo = review(reopened, 4);
  expect(await host.submitTurnRestore({ ...redo, reviewDigest: oldRedo.reviewDigest, turnToken: "other-session" }))
    .toMatchObject({ status: "blocked", reason: "stale" });
  const again = await host.previewTurnRestore(redo);
  expect(again).toMatchObject({ status: "ready", direction: "redo", turnRevision: 2 });
  if (again.status !== "ready") throw new Error(again.reason);
  expect(await host.submitTurnRestore({ ...redo, reviewDigest: again.reviewDigest, turnToken: "redo" }))
    .toMatchObject({ status: "executed", result: { committed: true, revision: {
      revision: 5, parentRevision: 4, sourceRev: req.expectedSourceRev,
    } } });
  const final = await host.getProjectState();
  expect(final.revisions).toHaveLength(5);
  expect(final.costSummary).toEqual(later.costSummary);
  expect(costs()).toEqual(charges);
  expect(factory).toHaveBeenCalledTimes(calls);
  expect(await file("src/main.ts")).toContain("first turn");
  expect(await file("src/style.css")).toContain("keep later edit");
}, 120_000);

it("keeps rewrites blocked even after the later change is reverted, rejects siblings and stale or forged reviews", async () => {
  const { host, author, file, costs, targetDir } = await setup();
  await author(change("src/main.ts", "\n// v2"));
  const tipText = await file("src/main.ts");
  const initial = await author(change("src/style.css", "\n/* v3 */"));
  const req = review(initial);
  const plan = await host.previewTurnRestore(req);
  if (plan.status !== "ready") throw new Error(plan.reason);
  const charges = costs();
  await expect(host.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "forged",
    ...{ paths: ["src/main.ts"], restoreTurn: true } })).rejects.toThrow();
  expect(await host.submitTurnRestore({ ...req, reviewDigest: "0".repeat(64), turnToken: "digest" }))
    .toMatchObject({ status: "blocked", reason: "stale" });
  await expect(host.previewTurnRestore({ ...req, projectId: "other" })).rejects.toThrow();
  expect(costs()).toEqual(charges);
  await author(change("src/main.ts", "\n// later rewrite"));
  expect(await host.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "stale" }))
    .toMatchObject({ status: "blocked", reason: "stale" });
  const after = await author(dir => writeFile(path.join(dir, "src/main.ts"), tipText));
  expect(await host.previewTurnRestore(review(after))).toMatchObject({
    status: "blocked", reason: "overlap", paths: ["src/main.ts"],
  });
  expect((await host.submitRollback({ ...scope(after), targetRevision: 1 })).committed).toBe(true);
  const sibling = await author(change("src/style.css", "\n/* fork */"));
  expect(await host.previewTurnRestore(review(sibling))).toMatchObject({ status: "blocked", reason: "lineage" });
  expect(await readFile(path.join(targetDir, "src/style.css"), "utf8")).toContain("fork");
}, 120_000);

it("restores additions, removals, settings and an adopted binary from sealed bytes while retaining an independent file", async () => {
  const { host, author, file, targetDir } = await setup();
  await author(change("src/old.txt", "old"));
  const original = await readFile(path.join(targetDir, "assets/hero-fox.png"));
  const originalConfig = await file("src/config.json");
  await author(async dir => {
    await rm(path.join(dir, "src/old.txt"));
    await writeFile(path.join(dir, "src/new.txt"), "new");
    const cfg = JSON.parse(originalConfig);
    cfg.values.runSpeed += 10;
    await writeFile(path.join(dir, "src/config.json"), JSON.stringify(cfg));
    const manifest = JSON.parse(await readFile(path.join(dir, "src/assets.manifest.json"), "utf8"));
    const replacement = await readFile(path.join(dir, manifest.slots[1].adoptedPath));
    expect(replacement.equals(original)).toBe(false);
    manifest.slots[0].adoptedHash = sha256Hex(replacement);
    await writeFile(path.join(dir, manifest.slots[0].adoptedPath), replacement);
    await writeFile(path.join(dir, "src/assets.manifest.json"), JSON.stringify(manifest));
  });
  const later = await author(change("src/style.css", "\n/* Later work */"));
  const req = review(later, 3);
  const plan = await host.previewTurnRestore(req);
  expect(plan).toMatchObject({ status: "ready", files: [
    { action: "replace", path: "assets/hero-fox.png" }, { action: "replace", path: "src/assets.manifest.json" },
    { action: "replace", path: "src/config.json" }, { action: "remove", path: "src/new.txt" },
    { action: "add", path: "src/old.txt" },
  ] });
  if (plan.status !== "ready") throw new Error(plan.reason);
  expect(await host.submitTurnRestore({ ...req, reviewDigest: plan.reviewDigest, turnToken: "whole-turn" }))
    .toMatchObject({ status: "executed", result: { committed: true } });
  expect(await file("src/old.txt")).toBe("old");
  await expect(file("src/new.txt")).rejects.toThrow();
  expect(await file("src/style.css")).toContain("Later work");
  expect(await file("src/config.json")).toBe(originalConfig);
  expect(await readFile(path.join(targetDir, "assets/hero-fox.png"))).toEqual(original);
  expect(JSON.parse(await file("src/assets.manifest.json")).slots[0].adoptedHash).toBe(sha256Hex(original));
  const reverted = await host.getProjectState();
  const redo = review(reverted, reverted.pointers.previewRev!);
  const approved = await host.previewTurnRestore(redo);
  if (approved.status !== "ready") throw new Error(approved.reason);
  const changed = await author(change("src/style.css", "\n/* new edit */"));
  expect(await host.submitTurnRestore({ ...redo, reviewDigest: approved.reviewDigest, turnToken: "stale" }))
    .toMatchObject({ status: "blocked", reason: "stale" });
  expect(await host.previewTurnRestore(review(changed, 3))).toMatchObject({ status: "blocked", reason: "overlap" });
  expect(await file("src/style.css")).toContain("new edit");
}, 120_000);

it("refuses later dependencies, missing historical data and changed live work without touching any files", async () => {
  const { host, author, file, costs, targetDir } = await setup();
  const v2 = await author(async dir => {
    await writeFile(path.join(dir, "assets/theme.wav"), Buffer.from("RIFF\0\0\0\0WAVE"));
    await writeFile(path.join(dir, "src/theme.ts"), "export const theme = 'night';");
  });
  const v3 = await author(change("src/main.ts", "\nconst song = 'assets/theme.wav';"));
  const usage = costs();
  expect(await host.previewTurnRestore(review(v3))).toMatchObject({
    status: "blocked", reason: "dependency", paths: ["src/main.ts"],
  });
  const source = review(v2).sourceRev;
  const metadata = JSON.parse(await file(".pressmake/cas/sources/" + source + "/source-manifest.json"));
  const blob = metadata.files.find((f: { path: string }) => f.path === "src/theme.ts").sha256Hex;
  await rm(path.join(targetDir, ".pressmake/cas/blobs", blob.slice(0, 2), blob));
  expect(await host.previewTurnRestore(review(v3))).toMatchObject({ status: "blocked", reason: "snapshot", revisions: [2] });
  expect((await host.getProjectState()).pointers).toEqual(v3.pointers);
  expect(await file("src/main.ts")).toContain("assets/theme.wav");
  expect(await file("src/theme.ts")).toContain("night");
  expect(costs()).toEqual(usage);
}, 120_000);

it("keeps the live workspace, mounted version and SQLite history intact across verification failure, cancellation and external edits", async () => {
  const { host, author, costs, file, play, factory, targetDir } = await setup();
  await author(change("src/main.ts", "\n// turn two"));
  const latest = await author(change("src/style.css", "\n/* later */"));
  const req = review(latest);
  const mounted = await host.startPreview({ projectId: req.projectId, projectSessionId: req.projectSessionId,
    revision: 3, frameAncestorsOrigin: "app://workbench" });
  const plan = await host.previewTurnRestore(req);
  if (plan.status !== "ready") throw new Error(plan.reason);
  const run = (token: string) => host.submitTurnRestore({ ...req, turnToken: token, reviewDigest: plan.reviewDigest });
  const charges = costs();
  const count = factory.mock.calls.length;
  const unchanged = async () => {
    const live = await host.getProjectState();
    expect(live.pointers.previewRev).toBe(3);
    expect(live.pointers.casVersion).toBe(req.expectedCasVersion);
    expect(live.revisions).toEqual(latest.revisions);
    expect(live.preview?.artifactDigestHex).toBe(mounted.artifactDigestHex);
    expect(await file("src/main.ts")).toContain("turn two");
    expect(await file("src/style.css")).toContain("later");
    expect(live.costSummary).toEqual(latest.costSummary);
    expect(costs()).toEqual(charges);
    expect(factory).toHaveBeenCalledTimes(count);
  };
  play.mockImplementationOnce(async p => ({ ...await makePassingPlaytest().run(p),
    promotable: false, verificationLevel: "failed" }));
  expect(await run("reject")).toMatchObject({ status: "executed", result: { committed: false } });
  await unchanged();
  let started!: () => void;
  const gate = new Promise<void>(resolve => { started = resolve; });
  play.mockImplementationOnce(async p => {
    started();
    return new Promise((_, reject) => p.signal!.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true }));
  });
  const applying = run("cancel");
  await gate;
  expect(await host.previewTurnRestore(req)).toMatchObject({ status: "blocked", reason: "busy" });
  await host.cancelActiveTurn({ projectId: req.projectId, projectSessionId: req.projectSessionId, turnToken: "cancel" });
  expect(await applying).toMatchObject({ status: "executed", result: { committed: false } });
  await unchanged();
  play.mockImplementationOnce(async p => {
    await appendFile(path.join(targetDir, "src/main.ts"), "\n// external editor");
    return makePassingPlaytest().run(p);
  });
  expect(await run("external")).toMatchObject({ status: "executed", result: { committed: false } });
  await unchanged();
  expect(await file("src/main.ts")).toContain("external editor");
  expect(await run("external-again")).toMatchObject({ status: "blocked", reason: "workspace", paths: ["src/main.ts"] });
}, 120_000);
