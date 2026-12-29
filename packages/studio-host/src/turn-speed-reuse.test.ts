import { briefRequirements } from "./verification/visual-critic.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  evaluatePromotionGate,
  type CodingRunRequest,
  type CodingSession,
  type PlaytestEvidence,
  type PlaytestProfile,
  type SessionSnapshot,
  type TurnEffortMode,
  type UiCraftFinding,
  type UiCraftFrame,
  type UiCraftMeasurement,
  type UiCraftReport,
  type ViewportId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { LocalLedger, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { loadCreationJobReceipt } from "./director/creation-job.js";
import { StudioHost } from "./host.js";
import { createInTurnEvidenceCache } from "./host/turn-helpers/director-and-media.js";
import {
  canonicalProfileFingerprint,
  extractCandidatePlaytestUiCraftHints,
  relocateVerifiedPlaytestEvidence,
} from "./host/turn-helpers/playtest-evidence.js";
import { createDeterministicStudioSession } from "./project-lifecycle.js";
import { computeVisualReviewEvidenceManifestHash } from "./verification/visual-critic.js";
import type { CachedVerifiedCandidatePlaytest } from "./host/types.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-speed",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeCountingPlaytest(): {
  executor: PlaytestExecutor;
  calls: Array<{ artifactDigestHex: string; viewports: string[] }>;
} {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 240, 255]) });
  const calls: Array<{ artifactDigestHex: string; viewports: string[] }> = [];
  const executor: PlaytestExecutor = {
    suiteVersion: "2.0.0",
    async run(params) {
      calls.push({
        artifactDigestHex: params.artifact.artifactDigestHex,
        viewports: params.profile.viewports.map((vp) => vp.id),
      });
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const formatRel = (absPath: string) =>
        params.evidenceBaseDir
          ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
          : absPath;

      const framePaths = new Map<string, string>();
      for (const vp of params.profile.viewports) {
        const abs = path.join(params.evidenceOutputDir, `${vp.id}-frame.png`);
        await writeFile(abs, png1x1);
        framePaths.set(vp.id, formatRel(abs));
      }
      const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(traceAbs, JSON.stringify({ ok: true }));

      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-speed-${calls.length}-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: framePaths.get(vp.id)!,
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => framePaths.get(vp.id)!),
        tracePath: formatRel(traceAbs),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 25,
        createdAt: new Date().toISOString(),
      });
    },
  };
  return { executor, calls };
}

async function tweakConfig(workspaceDir: string, stepIndex: number): Promise<void> {
  const cfgPath = path.join(workspaceDir, "src", "config.json");
  const parsed = JSON.parse(await readFile(cfgPath, "utf8")) as {
    specs?: Array<{ key: string; type: string; min?: number; max?: number; step?: number }>;
    values: Record<string, unknown>;
  };
  const numSpec = parsed.specs?.find((s) => s.key === "cruiseSpeed") ?? parsed.specs?.find((s) => s.type === "number");
  if (!numSpec) throw new Error("Expected numeric config spec");
  const step = numSpec.step ?? 1;
  const base = Number(parsed.values[numSpec.key] ?? numSpec.min ?? 0);
  const nextVal = Math.min(numSpec.max ?? base + step * 10, base + step * stepIndex);
  parsed.values[numSpec.key] = Math.round(nextVal * 1000) / 1000;
  await writeFile(cfgPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("StudioHost in-turn verified playtest reuse & effortMode forwarding", () => {
  it.each(["cancel evidence", "revoke source", "different source"] as const)(
    "discards a completed self-check on %s and blocks stale grants", async scenario => {
      const dir = await makeTempDir("pm-reuse-grant-");
      const pt = makeCountingPlaytest();
      const source = new AbortController();
      const evidence = new AbortController();
      let requestAfterTurn!: () => Promise<unknown>;
      let artifact = "";
      const host = new StudioHost({ playtest: pt.executor, codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const session = createDeterministicStudioSession(initialSnapshot);
        return { ...session, async run(req) {
          const result = await session.run(req);
          await tweakConfig(req.workspaceDir, 1);
          const request = { candidateWorkspaceDir: req.workspaceDir, sourceRevocationSignal: source.signal,
            evidenceCancelSignal: evidence.signal };
          requestAfterTurn = () => playtestCandidate!(request);
          await expect(playtestCandidate!({ ...request, expectedCandidateSourceRev: "f".repeat(64) }))
            .resolves.toMatchObject({ ok: false, promotable: false, screenshotDataUrls: [], summary: expect.stringMatching(/source/i) });
          const checked = await playtestCandidate!(request);
          artifact = checked.artifactDigestHex!;
          if (scenario === "cancel evidence") evidence.abort();
          if (scenario === "revoke source") source.abort();
          if (scenario === "different source") {
            // Tracked but not imported by the entry point. The artifact stays identical.
            await writeFile(path.join(req.workspaceDir, "src", "private-note.txt"), Buffer.from([0, 128, 255]));
          }
          return result;
        } };
      } });
      hosts.push(host);
      const created = await host.createProject({ targetDir: dir, name: "Grants", engineId: "phaser-2d",
        skeletonId: "pixel-dash", autoBootstrapV1: false });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      await host.ensureV1Bootstrapped(ids);
      const { pointers } = await host.getProjectState();
      const before = pt.calls.length;
      const result = await host.submitAgentTurn({ ...ids, prompt: "Change movement", expectedRevision: pointers.previewRev!,
        expectedCasVersion: pointers.casVersion, maxAiRepairRounds: 0 });
      expect(result.committed, result.errorMessage).toBe(true);
      expect(result.artifact?.artifactDigestHex).toBe(artifact);
      expect(result.reusedCandidatePlaytest).toBeFalsy();
      expect(pt.calls.length - before).toBe(2);
      await expect(requestAfterTurn()).rejects.toThrow();
    });

  it("reuses hash-matched full-viewport candidate playtest evidence, relocates files into CAS, and skips duplicate playtest", async () => {
    const projectDir = await makeTempDir("pm-reuse-hit-");
    const pt = makeCountingPlaytest();
    const seenEffortModes: Array<TurnEffortMode | undefined> = [];

    const host = new StudioHost({
      playtest: pt.executor,
      codingSessionFactory: ({ playtestCandidate }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req: CodingRunRequest) {
            seenEffortModes.push(req.effortMode);
            await tweakConfig(req.workspaceDir, 1);
            // Agent runs full dual-viewport candidate playtest on the final candidate
            const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
            expect(candRes?.ok).toBe(true);
            expect(candRes?.promotable).toBe(true);
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Adjusted config and verified both viewports.",
              inputTokens: 1200,
              contextInputTokens: 205_000,
              outputTokens: 320,
              costUsd: 0.01,
              provider: "openai",
              modelId: "gpt-6.2-sol",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
        return session;
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse Hit Game",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap1 = await host.getProjectState();
    const baselinePlaytestCalls = pt.calls.length;

    const turn = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Make the boat slightly faster",
      expectedRevision: snap1!.pointers.previewRev ?? 1,
      expectedCasVersion: snap1!.pointers.casVersion,
      effortMode: "auto",
    });

    expect(turn.committed).toBe(true);
    expect(turn.reusedCandidatePlaytest).toBe(true);
    expect(turn.usage?.contextInputTokens).toBe(205_000);
    expect(seenEffortModes).toEqual(["auto"]);
    // Underlying playtest ran ONLY ONCE (during pressmake_playtest_candidate) and was NOT repeated at commit!
    expect(pt.calls.length).toBe(baselinePlaytestCalls + 1);
    expect(turn.evidence?.contactSheetPaths.length).toBeGreaterThanOrEqual(2);
    // Verify relocated frames & evidence bundle are readable via StudioHost.getRevisionEvidence
    const revEv = await host.getRevisionEvidence({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      revision: turn.revision!.revision,
    });
    expect(revEv.evidence.artifactDigestHex).toBe(turn.artifact!.artifactDigestHex);
    expect(revEv.resolvedFramePaths.length).toBeGreaterThanOrEqual(2);
    for (const absPath of revEv.resolvedFramePaths) {
      expect(existsSync(absPath)).toBe(true);
    }
  });

  it("forces a fresh final playtest when code changes after candidate playtest OR when candidate playtest only ran desktop viewport", async () => {
    const projectDir = await makeTempDir("pm-reuse-miss-");
    const pt = makeCountingPlaytest();
    let mode: "edit-after-playtest" | "desktop-only" = "edit-after-playtest";

    const host = new StudioHost({
      playtest: pt.executor,
      codingSessionFactory: ({ playtestCandidate }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req: CodingRunRequest) {
            await tweakConfig(req.workspaceDir, 1);
            if (mode === "edit-after-playtest") {
              const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
              expect(candRes?.promotable).toBe(true);
              // Mutate config AFTER candidate playtest -> artifactDigestHex changes!
              await tweakConfig(req.workspaceDir, 2);
            } else {
              // Run desktop-only debug playtest -> clearly labeled partial, non-promotable, and MUST NOT satisfy full promotion gate!
              await tweakConfig(req.workspaceDir, 3);
              const candRes = await playtestCandidate?.({
                candidateWorkspaceDir: req.workspaceDir,
                viewports: ["desktop"],
              });
              expect(candRes?.ok).toBe(true);
              expect(candRes?.promotable).toBe(false);
              expect(candRes?.partial).toBe(true);
              expect(candRes?.evaluatedViewports).toEqual(["desktop"]);
              expect(candRes?.requiredViewports).toEqual(["desktop", "mobile"]);
              expect(candRes?.summary).toContain("局部诊断");
              expect(candRes?.gateReasons?.some((r) => r.includes("Partial diagnostic playtest"))).toBe(true);
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Updated config.",
              inputTokens: 800,
              outputTokens: 180,
              costUsd: 0.004,
              provider: "openai",
              modelId: "gpt-6.2-sol",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
        return session;
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse Miss Game",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snapA = await host.getProjectState();

    // Case A: code mutated after candidate playtest -> MUST re-run playtest
    const beforeA = pt.calls.length;
    const turnA = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Tweak twice",
      expectedRevision: snapA!.pointers.previewRev ?? 1,
      expectedCasVersion: snapA!.pointers.casVersion,
      effortMode: "fast",
    });
    expect(turnA.committed, turnA.errorMessage).toBe(true);
    expect(turnA.reusedCandidatePlaytest).toBeUndefined();
    expect(pt.calls.length).toBe(beforeA + 2);

    // Case B: candidate playtest only ran desktop -> MUST run full playtest at commit
    mode = "desktop-only";
    const snapB = await host.getProjectState();
    const beforeB = pt.calls.length;
    const turnB = await host.submitAgentTurn({
      projectId: snapB!.project.projectId,
      projectSessionId: snapB!.projectSessionId,
      prompt: "Desktop debug only",
      expectedRevision: snapB!.pointers.previewRev ?? 2,
      expectedCasVersion: snapB!.pointers.casVersion,
      effortMode: "deep",
    });
    expect(turnB.committed, turnB.errorMessage).toBe(true);
    expect(turnB.reusedCandidatePlaytest).toBeUndefined();
    expect(pt.calls.length).toBe(beforeB + 2);
    expect(pt.calls[beforeB]?.viewports).toEqual(["desktop"]);
    expect(pt.calls[beforeB + 1]?.viewports).toEqual(["desktop", "mobile"]);
  });

  it("forces a fresh formal playtest when cached candidate uiCraft evidence fails relocation integrity checks", async () => {
    const projectDir = await makeTempDir("pm-reuse-failclosed-");
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([90, 140, 220, 255]) });
    const calls: Array<{ artifactDigestHex: string; viewports: string[] }> = [];
    const executor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        calls.push({
          artifactDigestHex: params.artifact.artifactDigestHex,
          viewports: params.profile.viewports.map((vp) => vp.id),
        });
        await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
        const formatRel = (absPath: string) =>
          params.evidenceBaseDir
            ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
            : absPath;

        const framePaths = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(params.evidenceOutputDir, `${vp.id}-frame.png`);
          await writeFile(abs, png1x1);
          framePaths.set(vp.id, formatRel(abs));
        }
        const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
        await writeFile(traceAbs, JSON.stringify({ ok: true }));

        // On the candidate playtest call (call #2, right after v1 bootstrap call #1),
        // attach an advisory uiCraft frame whose recorded SHA-256 does NOT match the bytes on disk!
        // Relocation MUST fail closed and force a fresh formal playtest (call #3).
        const isCandidateCall = calls.length === 2;
        const craftAbs = path.join(params.evidenceOutputDir, "frames", "ui-craft-desktop-title.png");
        await writeFile(craftAbs, png1x1);
        const uiCraft: UiCraftReport = {
          policyVersion: "ui-craft-v1",
          profile: "advisory",
          status: "measured",
          verdict: "advisory",
          artifactDigestHex: params.artifact.artifactDigestHex,
          viewports: [
            {
              viewportId: "desktop",
              phase: "menu",
              status: "measured",
              findings: [],
              frames: [
                {
                  role: "title",
                  path: formatRel(craftAbs),
                  sha256Hex: isCandidateCall ? "f".repeat(64) : sha256Hex(png1x1),
                  tick: 5,
                  seed: params.seed,
                  sceneId: params.startSceneId,
                },
              ],
            },
          ],
          findings: [],
        };

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-fc-${calls.length}-${Math.random().toString(36).slice(2, 8)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "2.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePaths.get(vp.id)!,
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => framePaths.get(vp.id)!),
          tracePath: formatRel(traceAbs),
          uiCraft,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({
      playtest: executor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, 1);
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          expect(candRes?.ok).toBe(true);
          expect(candRes?.promotable).toBe(true);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Adjusted config.",
            inputTokens: 600,
            outputTokens: 120,
            costUsd: 0.002,
            provider: "openai",
            modelId: "gpt-6.2-sol",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Reuse FailClosed Game",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    const beforeCalls = calls.length;

    const turn = await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Adjust speed",
      expectedRevision: snap!.pointers.previewRev ?? 1,
      expectedCasVersion: snap!.pointers.casVersion,
    });

    expect(turn.committed, turn.errorMessage).toBe(true);
    expect(turn.reusedCandidatePlaytest).toBeUndefined();
    expect(calls.length).toBe(beforeCalls + 2);
  });
});

function makeDistinctPng(seedByte: number): Buffer {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array([
      (seedByte * 17) & 255, (seedByte * 31) & 255, (seedByte * 47) & 255, 255,
      (seedByte * 53) & 255, (seedByte * 71) & 255, (seedByte * 89) & 255, 255,
      (seedByte * 97) & 255, (seedByte * 113) & 255, (seedByte * 131) & 255, 255,
      (seedByte * 149) & 255, (seedByte * 167) & 255, (seedByte * 191) & 255, 255,
    ]),
  });
}

async function createFighting3ViewportCandidateFixture(opts?: {
  uiCraftPlacement?: "both" | "visualAssessment-only" | "top-level-only";
}): Promise<{
  tempBaseDir: string;
  tempEvDir: string;
  profile: PlaytestProfile;
  cached: CachedVerifiedCandidatePlaytest;
  expectedHashesByRelPath: Map<string, { sha256: string; bytes: Buffer }>;
}> {
  const tempBaseDir = await makeTempDir("pm-fighting-cand-");
  const tempEvDir = path.join(tempBaseDir, "evidence");
  const framesDir = path.join(tempEvDir, "frames");
  await mkdir(framesDir, { recursive: true });

  const artifactDigestHex = "d".repeat(64);
  const seed = 77;
  const startSceneId = "dojo-arena";
  const testSuiteVersion = "2.0.0";
  const viewports: ReadonlyArray<{ id: ViewportId; width: number; height: number; isMobile: boolean; hasTouch: boolean }> = [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
    { id: "mobile-landscape", width: 844, height: 390, isMobile: true, hasTouch: true },
  ];
  const profile: PlaytestProfile = {
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    lookPreset: "stylized-cel",
    uiCraftProfile: "fighting-ui-v1",
    viewports: [...viewports],
    bootTimeoutMs: 10_000,
    requiresWebGL: true,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot_no_errors"],
    defaultSeed: seed,
    defaultSceneId: startSceneId,
  };

  let pngSeq = 1;
  const expectedHashesByRelPath = new Map<string, { sha256: string; bytes: Buffer }>();
  const writeTrackedPng = async (relInsideEvDir: string): Promise<{ storedRel: string; absPath: string; sha256: string }> => {
    const bytes = makeDistinctPng(pngSeq++);
    const absPath = path.join(tempEvDir, relInsideEvDir);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, bytes);
    const storedRel = path.relative(tempBaseDir, absPath).split(path.sep).join("/");
    const sha256 = sha256Hex(bytes);
    expectedHashesByRelPath.set(relInsideEvDir.split(path.sep).join("/"), { sha256, bytes });
    return { storedRel, absPath, sha256 };
  };

  const contactSheetPaths: string[] = [];
  const assertions: PlaytestEvidence["assertions"] = [];
  const viewportEvidence: NonNullable<NonNullable<PlaytestEvidence["visualAssessment"]>["viewportEvidence"]> = [];
  const uiCraftViewports: UiCraftReport["viewports"] = [];
  const uiLayoutAudit: NonNullable<PlaytestEvidence["uiLayoutAudit"]> = [];

  for (const vp of viewports) {
    const sheet = await writeTrackedPng(`${vp.id}-contact.png`);
    contactSheetPaths.push(sheet.storedRel);
    assertions.push({
      id: "boot_no_errors",
      viewportId: vp.id,
      name: "boot_no_errors",
      mandatory: true,
      passed: true,
      screenshotPath: sheet.storedRel,
      screenshotSha256Hex: sheet.sha256,
    });

    const playing = await writeTrackedPng(`frames/quality-${vp.id}-playing.png`);
    const action = await writeTrackedPng(`frames/quality-${vp.id}-action.png`);
    viewportEvidence.push({
      viewportId: vp.id,
      telemetry: {
        lookPreset: "stylized-cel",
        postProcessActive: true,
        iblLoaded: true,
        heroAssetKind: "glb",
        foregroundBoxCityRatio: 0.08,
        renderCapabilityTier: vp.id === "desktop" ? "high-desktop" : vp.id === "mobile" ? "mobile-portrait" : "mobile-landscape",
        degraded: false,
      },
      playing: { path: playing.storedRel, sha256Hex: playing.sha256, tick: 12 },
      action: { path: action.storedRel, sha256Hex: action.sha256, tick: 36 },
    });

    const titleFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-title.png`);
    const titleWorldFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-title-world.png`);
    const beforeHitFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-before-hit.png`);
    const noTimerFrame = vp.id === "desktop" ? await writeTrackedPng(`frames/ui-craft-${vp.id}-before-hit-no-timer.png`) : undefined;
    const holdFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-hold.png`);
    const settledFrame = await writeTrackedPng(`frames/ui-craft-${vp.id}-settled.png`);

    const menuFrames: UiCraftFrame[] = [
      { role: "title", path: titleFrame.storedRel, sha256Hex: titleFrame.sha256, tick: 18, seed, sceneId: startSceneId },
      { role: "title-world", path: titleWorldFrame.storedRel, sha256Hex: titleWorldFrame.sha256, tick: 18, seed, sceneId: startSceneId },
    ];
    const playingFrames: UiCraftFrame[] = [
      { role: "before-hit", path: beforeHitFrame.storedRel, sha256Hex: beforeHitFrame.sha256, tick: 18, seed, sceneId: startSceneId },
      ...(noTimerFrame ? [{ role: "before-hit-no-timer" as const, path: noTimerFrame.storedRel, sha256Hex: noTimerFrame.sha256, tick: 18, seed, sceneId: startSceneId }] : []),
      { role: "hold", path: holdFrame.storedRel, sha256Hex: holdFrame.sha256, tick: 27, seed, sceneId: startSceneId },
      { role: "settled", path: settledFrame.storedRel, sha256Hex: settledFrame.sha256, tick: 44, seed, sceneId: startSceneId },
    ];

    const layoutAuditFrame = await writeTrackedPng(`frames/layout-${vp.id}-playing.png`);
    uiLayoutAudit.push({
      viewportId: vp.id,
      tick: 36,
      phase: "playing",
      safeRectCss: [0, 0, vp.width, vp.height],
      safeAreaSource: "zero-emulated",
      screenshotRef: layoutAuditFrame.storedRel,
      dimensions: {
        geometryAndClipping: "passed",
        hitOcclusion: "passed",
        touchErgonomics: "passed",
        safeArea: "passed",
        canvasCredibility: "passed",
        contractDeclaration: "passed",
      },
    });

    const playingMeasurements: UiCraftMeasurement[] =
      vp.id === "desktop"
        ? [
            {
              id: "desktop_round_timer_center",
              status: "pass",
              measuredValue: 0.4,
              threshold: 19.2,
              contentWidthCss: 1280,
              tick: 18,
              screenshotRef: beforeHitFrame.storedRel,
              screenshotSha256Hex: beforeHitFrame.sha256,
              detail: "Round timer centered at 50.0%.",
            },
          ]
        : vp.id === "mobile"
          ? [
              {
                id: "mobile_portrait_fighter_height",
                status: "pass",
                actorId: "hero",
                measuredValue: 0.25,
                threshold: 0.2,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "Visible portrait body height: hero=25.0%, rival=24.2%.",
              },
              {
                id: "first_action_hint_non_overlap",
                status: "pass",
                measuredValue: 0,
                threshold: 0,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "First-action hint clears all active fighter bounds.",
              },
            ]
          : [
              {
                id: "first_action_hint_non_overlap",
                status: "pass",
                measuredValue: 0,
                threshold: 0,
                tick: 18,
                screenshotRef: beforeHitFrame.storedRel,
                screenshotSha256Hex: beforeHitFrame.sha256,
                detail: "First-action hint clears all active fighter bounds.",
              },
            ];

    uiCraftViewports.push(
      { viewportId: vp.id, phase: "menu", status: "measured", findings: [], frames: menuFrames },
      { viewportId: vp.id, phase: "playing", status: "measured", findings: [], frames: playingFrames, measurements: playingMeasurements },
    );
  }

  const advisoryFindingFrame = await writeTrackedPng("frames/ui-craft-advisory-note.png");
  const advisoryFinding: UiCraftFinding = {
    code: "GENERIC_PRIMARY_CHROME",
    severity: "advisory",
    confidence: "probable",
    viewportId: "mobile-landscape",
    phase: "playing",
    target: "secondary-pause-btn",
    message: "Consider giving pause button a beveled fighting-game frame",
    tick: 27,
    screenshotRef: advisoryFindingFrame.storedRel,
    screenshotSha256Hex: advisoryFindingFrame.sha256,
  };
  uiCraftViewports[5]!.findings.push(advisoryFinding);

  const layoutHintFrame = await writeTrackedPng("frames/layout-hint-mobile-landscape.png");

  const traceBytes = Buffer.from(JSON.stringify({ seed, sceneId: startSceneId, ok: true }));
  const traceAbs = path.join(tempEvDir, "trace.json");
  await writeFile(traceAbs, traceBytes);
  expectedHashesByRelPath.set("trace.json", { sha256: sha256Hex(traceBytes), bytes: traceBytes });

  const uiCraftReport: UiCraftReport = {
    policyVersion: "ui-craft-v2",
    profile: "fighting-ui-v1",
    status: "measured",
    verdict: "pass",
    artifactDigestHex,
    viewports: uiCraftViewports,
    findings: [advisoryFinding],
  };

  const placement = opts?.uiCraftPlacement ?? "both";
  const evidence = PlaytestEvidenceSchema.parse({
    evidenceId: "ev-cand-fighting-1",
    artifactDigestHex,
    testSuiteVersion,
    seed,
    startSceneId,
    gameplayMode: "action",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: viewports.map((vp) => ({
      browserName: "chromium",
      browserVersion: "136.0.0.0",
      gpuBackend: "angle-metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })),
    assertions,
    contactSheetPaths,
    tracePath: "evidence/trace.json",
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 420,
    qualityAssessment: {
      schemaVersion: 1,
      artifactDigestHex,
      suiteVersion: testSuiteVersion,
      archetypeId: "custom-3d-runtime",
      renderBackend: "webgl2",
      tier: "deliverable",
      score0to10: 9.2,
      checks: [
        { id: "visual_non_graybox_variance", name: "Variance", passed: true, required: true, score: 1, detail: "ok" },
        { id: "visual_craft_pipeline", name: "Pipeline", passed: true, required: true, score: 1, detail: "ok" },
      ],
      rejectionReasons: [],
      uiLayoutFixHints: [
        {
          code: "TOUCH_TARGET_SPACING_TOO_TIGHT",
          severity: "warning",
          confidence: "probable",
          viewport: "mobile-landscape",
          phase: "playing",
          tick: 36,
          artifactDigestHex,
          target: "special-btn",
          rectCss: [680, 260, 56, 56],
          safeRectCss: [0, 0, 844, 390],
          screenshotRef: layoutHintFrame.storedRel,
          hint: "Increase gap between kick and special buttons by 4px",
        },
      ],
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    visualAssessment: {
      schemaVersion: 1,
      artifactDigestHex,
      rubricVersion: "visual-craft-v1",
      score0to100: 90,
      threshold0to100: 75,
      verdict: "ship",
      subscores: {
        heroSilhouette: 90,
        worldComposition: 90,
        lightingMaterials: 90,
        artCohesion: 90,
        motionEffects: 90,
        gameplayReadability: 90,
      },
      blockingIssues: [],
      viewportEvidence,
      ...(placement === "both" || placement === "visualAssessment-only" ? { uiCraft: structuredClone(uiCraftReport) } : {}),
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    uiLayoutAudit,
    ...(placement === "both" || placement === "top-level-only" ? { uiCraft: structuredClone(uiCraftReport) } : {}),
    createdAt: "2026-12-09T00:00:00.000Z",
  });

  const cached: CachedVerifiedCandidatePlaytest = {
    artifactDigestHex,
    seed,
    startSceneId,
    testSuiteVersion,
    profileFingerprint: canonicalProfileFingerprint(profile),
    evidenceDir: tempEvDir,
    evidenceBaseDir: tempBaseDir,
    origEvidenceDir: tempEvDir,
    evidence,
  };

  return { tempBaseDir, tempEvDir, profile, cached, expectedHashesByRelPath };
}

describe("relocateVerifiedPlaytestEvidence uiCraft & layout full relocation + fail-closed invariants", () => {
  it("preserves the restart replay across relocation and rejects missing proof or a tampered frame", async () => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const evidence = fixture.cached.evidence;
    const writeTerminalPng = async (phase: string, index: number) => {
      const file = `terminal-${phase}.png`;
      const bytes = makeDistinctPng(index);
      await writeFile(path.join(fixture.tempEvDir, file), bytes);
      const relative = path.relative(fixture.tempBaseDir, path.join(fixture.tempEvDir, file)).split(path.sep).join("/");
      return { relative, sha: sha256Hex(bytes) };
    };
    evidence.terminalPlaytest = { kind: "finite", requireRestartAfterOutcome: true, outcomes: [{
      outcome: "cleared", action: "Finish", expected: "Round won", metric: { name: "wins", equals: 1 },
      desktop: [{ type: "key", code: "KeyW" }], mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
    }] };
    const profile = { ...fixture.profile, terminalPlaytest: evidence.terminalPlaytest };
    evidence.terminalEvidence = [];
    for (const [index, vp] of profile.viewports.entries()) {
      const [before, outcome, restart] = await Promise.all([
        writeTerminalPng(vp.id + "-before", 100 + index * 3), writeTerminalPng(vp.id + "-outcome", 101 + index * 3),
        writeTerminalPng(vp.id + "-restart", 102 + index * 3),
      ]);
      evidence.contactSheetPaths.push(before.relative, outcome.relative, restart.relative);
      evidence.assertions.push({
        id: "terminal_outcome_reachable", name: "Finish", viewportId: vp.id, mandatory: true, passed: true,
        screenshotPath: outcome.relative, screenshotSha256Hex: outcome.sha,
      });
      evidence.terminalEvidence.push({
        viewportId: vp.id, outcome: "cleared", seed: evidence.seed, sceneId: evidence.startSceneId,
        baselineTick: 1, transitionTick: 10, reachedPhase: "cleared", idleComparedTicks: 12,
        visibleOutcomeDialogCount: 1, outcomeOwner: "shell", outcomeRestartClickable: true,
        restartedCleanly: true, postRestartSeed: evidence.seed, postRestartTickAfterReset: 1,
        postRestartAdvancedTick: 4, consoleErrorCount: 0, pageErrorCount: 0, passed: true,
        postRestartReplay: {
          startTick: 4, inputTick: 5, endTick: 12, seed: evidence.seed, sceneId: evidence.startSceneId, phase: "cleared",
          inputs: [vp.hasTouch ? { tick: 5, action: "pointer_tap", xRatio: 0.5, yRatio: 0.5 }
            : { tick: 5, action: "key_down", key: "KeyW" }],
          metric: { name: "wins", before: 0, after: 1 }, newEvents: [],
        },
        beforeScreenshotPath: before.relative, beforeScreenshotSha256Hex: before.sha,
        outcomeScreenshotPath: outcome.relative, outcomeScreenshotSha256Hex: outcome.sha,
        postRestartScreenshotPath: restart.relative, postRestartScreenshotSha256Hex: restart.sha,
      });
    }
    const cached = { ...fixture.cached, profileFingerprint: canonicalProfileFingerprint(profile) };
    const target = await makeTempDir("pm-cas-terminal-");
    const relocated = await relocateVerifiedPlaytestEvidence(cached, path.join(target, "evidence", "verified"), target);
    const run = relocated?.terminalEvidence?.[0];
    expect(run).toMatchObject({
      beforeScreenshotPath: "evidence/verified/terminal-desktop-before.png",
      outcomeScreenshotPath: "evidence/verified/terminal-desktop-outcome.png",
      postRestartScreenshotPath: "evidence/verified/terminal-desktop-restart.png",
      postRestartReplay: evidence.terminalEvidence[0]!.postRestartReplay,
    });
    expect(evaluatePromotionGate(relocated!, profile, cached)).toEqual({ promotable: true, reasons: [] });
    const legacy = PlaytestEvidenceSchema.parse(relocated);
    delete legacy.terminalEvidence![1]!.postRestartReplay;
    expect(evaluatePromotionGate(legacy, profile, cached).reasons).toContain(
      'Missing or invalid terminal outcome replay after restart for "cleared" on "mobile"');
    expect(sha256Hex(await readFile(path.join(target, run!.postRestartScreenshotPath!))))
      .toBe(evidence.terminalEvidence[0]!.postRestartScreenshotSha256Hex);
    await writeFile(path.join(fixture.tempEvDir, "terminal-desktop-restart.png"), makeDistinctPng(200));
    const rejectedDir = path.join(target, "evidence", "rejected");
    expect(await relocateVerifiedPlaytestEvidence(cached, rejectedDir, target)).toBeNull();
    expect(existsSync(rejectedDir)).toBe(false);
  });

  it("relocates visualReviewEvidence manifest frames & shortClipRef to persistent CAS dir, rebinds relPaths, survives candidate temp-dir deletion, and fails closed on SHA-256 tamper", async () => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const evidence = fixture.cached.evidence;
    const framesDir = path.join(fixture.tempEvDir, "frames");
    await mkdir(framesDir, { recursive: true });

    const frame1Bytes = makeDistinctPng(141);
    const frame2Bytes = makeDistinctPng(142);
    const clipBytes = Buffer.from("fake-webm-clip-payload-v2", "utf8");
    const frame1Abs = path.join(framesDir, "visual-review-desktop-01-clean.png");
    const frame2Abs = path.join(framesDir, "visual-review-desktop-02-hud.png");
    const clipAbs = path.join(framesDir, "visual-review-desktop-clip.webm");
    await Promise.all([
      writeFile(frame1Abs, frame1Bytes),
      writeFile(frame2Abs, frame2Bytes),
      writeFile(clipAbs, clipBytes),
    ]);
    const relFromTempBase = (absPath: string) =>
      path.relative(fixture.tempBaseDir, absPath).split(path.sep).join("/");

    const manifest = {
      schemaVersion: 2 as const,
      artifactDigestHex: evidence.artifactDigestHex,
      seed: evidence.seed,
      backend: "webgl2" as const,
      viewport: { id: "desktop" as const, width: 1280, height: 720, dpr: 1 },
      exposure: 1,
      qualityTier: "default",
      inputTraceDigest: sha256Hex("trace-v2"),
      frames: [
        {
          id: "desktop-clean-action",
          kind: "clean_frame" as const,
          tick: 18,
          timestampMs: 520,
          relPath: relFromTempBase(frame1Abs),
          sha256Hex: sha256Hex(frame1Bytes),
        },
        {
          id: "desktop-hud-playing",
          kind: "hud_frame" as const,
          tick: 24,
          timestampMs: 780,
          relPath: relFromTempBase(frame2Abs),
          sha256Hex: sha256Hex(frame2Bytes),
        },
      ],
      shortClipRef: relFromTempBase(clipAbs),
      shortClipSha256Hex: sha256Hex(clipBytes),
      createdAt: new Date().toISOString(),
    };
    evidence.visualGateMode = "visual-review-v2";
    evidence.visualDeliveryStatus = "pending_visual_review";
    evidence.visualReviewEvidence = manifest;
    if (evidence.visualAssessment) {
      evidence.visualAssessment.visualGateMode = "visual-review-v2";
      evidence.visualAssessment.visualDeliveryStatus = "pending_visual_review";
      evidence.visualAssessment.visualReviewEvidence = structuredClone(manifest);
    }

    const persistentBaseDir = await makeTempDir("pm-cas-visual-review-");
    const persistentOutDir = path.join(persistentBaseDir, "evidence", "attempt-v2-relocated");
    const relocated = await relocateVerifiedPlaytestEvidence(
      fixture.cached,
      persistentOutDir,
      persistentBaseDir,
    );
    expect(relocated).not.toBeNull();
    expect(relocated?.visualReviewEvidence?.frames).toHaveLength(2);

    // Delete the entire ephemeral candidate temp dir to prove zero ENOENT after cleanup!
    await rm(fixture.tempBaseDir, { recursive: true, force: true });
    expect(existsSync(fixture.tempBaseDir)).toBe(false);

    const relocatedManifest = relocated!.visualReviewEvidence!;
    expect(relocatedManifest.frames[0]?.relPath).toBe(
      "evidence/attempt-v2-relocated/frames/visual-review-desktop-01-clean.png",
    );
    expect(relocatedManifest.frames[1]?.relPath).toBe(
      "evidence/attempt-v2-relocated/frames/visual-review-desktop-02-hud.png",
    );
    expect(relocatedManifest.shortClipRef).toBe(
      "evidence/attempt-v2-relocated/frames/visual-review-desktop-clip.webm",
    );

    // Every relocated frame and clip MUST exist in persistent CAS dir with exact SHA-256 parity
    for (const frame of relocatedManifest.frames) {
      const bytes = await readFile(path.join(persistentBaseDir, frame.relPath));
      expect(sha256Hex(bytes)).toBe(frame.sha256Hex);
    }
    const persistedClip = await readFile(path.join(persistentBaseDir, relocatedManifest.shortClipRef!));
    expect(sha256Hex(persistedClip)).toBe(relocatedManifest.shortClipSha256Hex);
    expect(relocated?.visualAssessment?.visualReviewEvidence).toEqual(relocatedManifest);

    // Sidecar visual-review-manifest.json in persistent output dir also reflects rebound paths
    const sidecarManifest = JSON.parse(
      await readFile(path.join(persistentOutDir, "visual-review-manifest.json"), "utf8"),
    );
    expect(sidecarManifest).toEqual(relocatedManifest);

    // Tampering a visualReviewEvidence frame fails closed without creating destination dir
    const tamperFixture = await createFighting3ViewportCandidateFixture();
    const tamperFramesDir = path.join(tamperFixture.tempEvDir, "frames");
    await mkdir(tamperFramesDir, { recursive: true });
    const tamperFrameAbs = path.join(tamperFramesDir, "visual-review-desktop-01-clean.png");
    await writeFile(tamperFrameAbs, frame1Bytes);
    tamperFixture.cached.evidence.visualReviewEvidence = {
      ...manifest,
      artifactDigestHex: tamperFixture.cached.evidence.artifactDigestHex,
      frames: [
        {
          ...manifest.frames[0]!,
          relPath: path.relative(tamperFixture.tempBaseDir, tamperFrameAbs).split(path.sep).join("/"),
          sha256Hex: sha256Hex(frame1Bytes),
        },
      ],
      shortClipRef: undefined,
      shortClipSha256Hex: undefined,
    };
    // Overwrite bytes after recording hash
    await writeFile(tamperFrameAbs, makeDistinctPng(250));
    const tamperTargetDir = path.join(persistentBaseDir, "evidence", "attempt-v2-tampered");
    expect(
      await relocateVerifiedPlaytestEvidence(tamperFixture.cached, tamperTargetDir, persistentBaseDir),
    ).toBeNull();
    expect(existsSync(tamperTargetDir)).toBe(false);
  });

  it("relocates all 3-viewport fighting-ui-v1 ui-craft-*.png frames, finding refs, and layout refs, survives temp-dir deletion with exact SHA-256 parity, and harmonizes top-level & visualAssessment.uiCraft", async () => {
    for (const placement of ["both", "visualAssessment-only", "top-level-only"] as const) {
      const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: placement });
      const finalBaseDir = await makeTempDir(`pm-cas-final-${placement}-`);
      const finalOutDir = path.join(finalBaseDir, "evidence", "attempt-fight-1");

      if (placement === "top-level-only") {
        const legacyFrame = fixture.cached.evidence.uiCraft!.viewports[0]!.frames![0]!;
        legacyFrame.path = path.resolve(fixture.tempBaseDir, legacyFrame.path);
      }

      const cache = createInTurnEvidenceCache();
      let relocated: PlaytestEvidence | null;
      try {
        const preparedSourceDigest = "a".repeat(64);
        await cache.recordVerifiedEvidence({ ...fixture.cached, preparedSourceDigest, order: 1, profile: fixture.profile });
        await rm(fixture.tempBaseDir, { recursive: true, force: true });
        relocated = await cache.tryReuseVerifiedEvidence({
          ...fixture.cached,
          preparedSourceDigest,
          profile: fixture.profile,
          evidenceOutDir: finalOutDir,
          evidenceBaseDir: finalBaseDir,
        });
      } finally {
        await cache.cleanup();
      }
      expect(relocated, `placement=${placement}`).not.toBeNull();
      expect(existsSync(fixture.tempBaseDir)).toBe(false);

      // Both top-level uiCraft and nested visualAssessment.uiCraft MUST be harmonized and identical!
      expect(relocated!.uiCraft).toBeDefined();
      expect(relocated!.visualAssessment?.uiCraft).toEqual(relocated!.uiCraft);

      // Collect EVERY single frame / file path recorded anywhere in the returned JSON
      const allRecordedRefs: Array<{ label: string; storedPath: string; expectedSha?: string }> = [];
      for (const p of relocated!.contactSheetPaths) {
        allRecordedRefs.push({ label: "contactSheet", storedPath: p });
      }
      for (const a of relocated!.assertions) {
        if (a.screenshotPath) {
          allRecordedRefs.push({
            label: `assertion:${a.viewportId}:${a.id}`,
            storedPath: a.screenshotPath,
            ...(a.screenshotSha256Hex ? { expectedSha: a.screenshotSha256Hex } : {}),
          });
        }
      }
      if (relocated!.tracePath) {
        allRecordedRefs.push({ label: "tracePath", storedPath: relocated!.tracePath });
      }
      for (const vp of relocated!.visualAssessment?.viewportEvidence ?? []) {
        if (vp.playing) allRecordedRefs.push({ label: `va:${vp.viewportId}:playing`, storedPath: vp.playing.path, expectedSha: vp.playing.sha256Hex });
        if (vp.action) allRecordedRefs.push({ label: `va:${vp.viewportId}:action`, storedPath: vp.action.path, expectedSha: vp.action.sha256Hex });
      }
      for (const hint of relocated!.qualityAssessment?.uiLayoutFixHints ?? []) {
        if (hint.screenshotRef) allRecordedRefs.push({ label: `layoutHint:${hint.viewport}:${hint.code}`, storedPath: hint.screenshotRef });
      }
      for (const audit of relocated!.uiLayoutAudit ?? []) {
        if (audit.screenshotRef) allRecordedRefs.push({ label: `uiLayoutAudit:${audit.viewportId}`, storedPath: audit.screenshotRef });
      }
      for (const [slotName, report] of [
        ["top.uiCraft", relocated!.uiCraft],
        ["va.uiCraft", relocated!.visualAssessment?.uiCraft],
      ] as const) {
        for (const vp of report?.viewports ?? []) {
          for (const frame of vp.frames ?? []) {
            allRecordedRefs.push({
              label: `${slotName}:${vp.viewportId}:${vp.phase}:${frame.role}`,
              storedPath: frame.path,
              expectedSha: frame.sha256Hex,
            });
          }
          for (const measurement of vp.measurements ?? []) {
            if (measurement.screenshotRef) {
              allRecordedRefs.push({
                label: `${slotName}:measurement:${vp.viewportId}:${measurement.id}`,
                storedPath: measurement.screenshotRef,
                ...(measurement.screenshotSha256Hex ? { expectedSha: measurement.screenshotSha256Hex } : {}),
              });
            }
          }
          for (const finding of vp.findings) {
            if (finding.screenshotRef) {
              allRecordedRefs.push({
                label: `${slotName}:vpFinding:${finding.code}`,
                storedPath: finding.screenshotRef,
                ...(finding.screenshotSha256Hex ? { expectedSha: finding.screenshotSha256Hex } : {}),
              });
            }
          }
        }
        for (const finding of report?.findings ?? []) {
          if (finding.screenshotRef) {
            allRecordedRefs.push({
              label: `${slotName}:finding:${finding.code}`,
              storedPath: finding.screenshotRef,
              ...(finding.screenshotSha256Hex ? { expectedSha: finding.screenshotSha256Hex } : {}),
            });
          }
        }
      }

      // Five standard frames per viewport plus the desktop timer paint comparison.
      const uiCraftFrameCount = relocated!.uiCraft!.viewports.reduce((n, vp) => n + (vp.frames?.length ?? 0), 0);
      expect(uiCraftFrameCount).toBe(16);
      expect(allRecordedRefs).toHaveLength(61);

      const verifiedPaths = new Set<string>();
      for (const ref of allRecordedRefs) {
        expect(ref.storedPath.startsWith("evidence/attempt-fight-1/"), ref.label).toBe(true);
        expect(ref.storedPath, ref.label).not.toContain(fixture.tempBaseDir);
        const absOnDisk = path.resolve(finalBaseDir, ref.storedPath);
        expect(existsSync(absOnDisk), `${ref.label} -> ${absOnDisk}`).toBe(true);
        const actualBytes = await readFile(absOnDisk);
        const actualSha = sha256Hex(actualBytes);
        if (ref.expectedSha) {
          expect(actualSha, ref.label).toBe(ref.expectedSha);
        }
        const relInAttempt = path.relative(finalOutDir, absOnDisk).split(path.sep).join("/");
        const orig = fixture.expectedHashesByRelPath.get(relInAttempt);
        expect(orig, `orig lookup for ${relInAttempt}`).toBeDefined();
        expect(actualSha, ref.label).toBe(orig!.sha256);
        expect(actualBytes.equals(orig!.bytes), ref.label).toBe(true);
        verifiedPaths.add(relInAttempt);
      }
      expect(verifiedPaths).toEqual(new Set(fixture.expectedHashesByRelPath.keys()));

      // Relocated evidence preserves exact digest/suite/seed/scene and passes promotion gate cleanly!
      expect(relocated!.artifactDigestHex).toBe(fixture.cached.artifactDigestHex);
      expect(relocated!.testSuiteVersion).toBe(fixture.cached.testSuiteVersion);
      expect(relocated!.seed).toBe(fixture.cached.seed);
      expect(relocated!.startSceneId).toBe(fixture.cached.startSceneId);
      const gate = evaluatePromotionGate(relocated!, fixture.profile, {
        artifactDigestHex: fixture.cached.artifactDigestHex,
        testSuiteVersion: fixture.cached.testSuiteVersion,
        seed: fixture.cached.seed,
        startSceneId: fixture.cached.startSceneId,
      });
      expect(gate).toEqual({ promotable: true, reasons: [] });
    }
  });

  it("refuses reuse (fail-closed) when a required ui-craft-*.png is missing on disk or omitted from metadata", async () => {
    // Case 1: required ui-craft-mobile-landscape-settled.png deleted from candidate temp dir
    const fixtureMissingFile = await createFighting3ViewportCandidateFixture();
    await rm(path.join(fixtureMissingFile.tempEvDir, "frames", "ui-craft-mobile-landscape-settled.png"));
    const target1 = await makeTempDir("pm-cas-missing-file-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureMissingFile.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: required ui-craft frame omitted from uiCraft.viewports metadata for fighting-ui-v1
    const fixtureMissingMeta = await createFighting3ViewportCandidateFixture();
    const landscapePlaying = fixtureMissingMeta.cached.evidence.uiCraft!.viewports.find(
      (vp) => vp.viewportId === "mobile-landscape" && vp.phase === "playing",
    )!;
    landscapePlaying.frames = landscapePlaying.frames!.filter((f) => f.role !== "settled");
    fixtureMissingMeta.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureMissingMeta.cached.evidence.uiCraft!,
    );
    const target2 = await makeTempDir("pm-cas-missing-meta-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureMissingMeta.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);
  });

  it("rejects a required frame path that is a directory", async () => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const frame = path.join(fixture.tempEvDir, "frames", "ui-craft-mobile-landscape-settled.png");
    await rm(frame);
    await mkdir(frame);
    const target = await makeTempDir("pm-cas-non-file-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it("rejects two required frame roles that resolve to the same file", async () => {
    const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: "top-level-only" });
    const [title, world] = fixture.cached.evidence.uiCraft!.viewports[0]!.frames!;
    await rm(path.resolve(fixture.tempBaseDir, world!.path));
    world!.path = path.resolve(fixture.tempBaseDir, title!.path);
    world!.sha256Hex = title!.sha256Hex;
    const target = await makeTempDir("pm-cas-repeated-frame-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it("refuses reuse (fail-closed) on SHA-256 mismatch in ui-craft frames or finding screenshotRef", async () => {
    // Case 1: corrupted bytes on ui-craft-mobile-hold.png -> SHA-256 mismatch
    const fixtureBadFrameHash = await createFighting3ViewportCandidateFixture();
    await writeFile(
      path.join(fixtureBadFrameHash.tempEvDir, "frames", "ui-craft-mobile-hold.png"),
      Buffer.from("corrupted-png-bytes"),
    );
    const target1 = await makeTempDir("pm-cas-bad-frame-hash-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureBadFrameHash.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: corrupted SHA-256 recorded on uiCraft finding screenshotRef
    const fixtureBadFindingHash = await createFighting3ViewportCandidateFixture();
    fixtureBadFindingHash.cached.evidence.uiCraft!.findings[0]!.screenshotSha256Hex = "0".repeat(64);
    fixtureBadFindingHash.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureBadFindingHash.cached.evidence.uiCraft!,
    );
    const target2 = await makeTempDir("pm-cas-bad-finding-hash-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureBadFindingHash.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);
  });

  it("refuses reuse (fail-closed) on path-traversal or symlink escape attempts in uiCraft and layout refs", async () => {
    const outsideDir = await makeTempDir("pm-outside-secret-");
    const secretBytes = makeDistinctPng(250);
    const secretFile = path.join(outsideDir, "secret.png");
    await writeFile(secretFile, secretBytes);
    const secretSha = sha256Hex(secretBytes);

    // Case 1: relative traversal `../../...` in uiCraft.frames[].path
    const fixtureRelTraversal = await createFighting3ViewportCandidateFixture();
    const relEscape = path.relative(fixtureRelTraversal.tempBaseDir, secretFile).split(path.sep).join("/");
    fixtureRelTraversal.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.path = relEscape;
    fixtureRelTraversal.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.sha256Hex = secretSha;
    fixtureRelTraversal.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureRelTraversal.cached.evidence.uiCraft!,
    );
    const target1 = await makeTempDir("pm-cas-rel-trav-");
    const out1 = path.join(target1, "evidence", "attempt-1");
    expect(await relocateVerifiedPlaytestEvidence(fixtureRelTraversal.cached, out1, target1)).toBeNull();
    expect(existsSync(out1)).toBe(false);

    // Case 2: absolute path outside candidate temp root in layout hint screenshotRef
    const fixtureAbsTraversal = await createFighting3ViewportCandidateFixture();
    fixtureAbsTraversal.cached.evidence.qualityAssessment!.uiLayoutFixHints![0]!.screenshotRef = secretFile;
    const target2 = await makeTempDir("pm-cas-abs-trav-");
    const out2 = path.join(target2, "evidence", "attempt-2");
    expect(await relocateVerifiedPlaytestEvidence(fixtureAbsTraversal.cached, out2, target2)).toBeNull();
    expect(existsSync(out2)).toBe(false);

    // Case 3: symlink inside candidate temp dir escaping to outsideDir
    const fixtureSymlink = await createFighting3ViewportCandidateFixture();
    const targetFrameAbs = path.join(fixtureSymlink.tempEvDir, "frames", "ui-craft-desktop-title.png");
    await rm(targetFrameAbs);
    await symlink(secretFile, targetFrameAbs);
    fixtureSymlink.cached.evidence.uiCraft!.viewports[0]!.frames![0]!.sha256Hex = secretSha;
    fixtureSymlink.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      fixtureSymlink.cached.evidence.uiCraft!,
    );
    const target3 = await makeTempDir("pm-cas-symlink-");
    const out3 = path.join(target3, "evidence", "attempt-3");
    expect(await relocateVerifiedPlaytestEvidence(fixtureSymlink.cached, out3, target3)).toBeNull();
    expect(existsSync(out3)).toBe(false);
  });

  const screenshotReferences: ReadonlyArray<[
    string,
    (evidence: PlaytestEvidence) => { screenshotRef?: string | undefined },
  ]> = [
    ["UI Craft report finding", (ev) => ev.uiCraft!.findings[0]!],
    ["UI Craft viewport finding", (ev) => ev.uiCraft!.viewports[5]!.findings[0]!],
    ["layout audit", (ev) => ev.uiLayoutAudit![0]!],
    ["layout hint", (ev) => ev.qualityAssessment!.uiLayoutFixHints![0]!],
  ];
  it.each(screenshotReferences)("rejects a symlinked parent for a %s screenshot", async (_label, getReference) => {
    const fixture = await createFighting3ViewportCandidateFixture({ uiCraftPlacement: "top-level-only" });
    const outside = await makeTempDir("pm-cas-reference-outside-");
    const reference = getReference(fixture.cached.evidence);
    const bytes = await readFile(path.resolve(fixture.tempBaseDir, reference.screenshotRef!));
    await writeFile(path.join(outside, "frame.png"), bytes);
    await symlink(outside, path.join(fixture.tempEvDir, "linked-frames"), "junction");
    reference.screenshotRef = "evidence/linked-frames/frame.png";
    const target = await makeTempDir("pm-cas-reference-target-");
    const out = path.join(target, "evidence", "attempt-1");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(existsSync(out)).toBe(false);
  });

  it.each(["attempt parent", "frames directory"] as const)("leaves a destination with a symlinked %s untouched", async (location) => {
    const fixture = await createFighting3ViewportCandidateFixture();
    const target = await makeTempDir("pm-cas-symlink-target-");
    const outside = await makeTempDir("pm-cas-symlink-outside-");
    const parent = path.join(target, "evidence");
    const out = path.join(parent, "attempt-1");
    const link = location === "attempt parent" ? parent : path.join(out, "frames");
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(outside, link, "junction");

    expect(await relocateVerifiedPlaytestEvidence(fixture.cached, out, target)).toBeNull();
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(parent)).toEqual(location === "attempt parent" ? [] : ["attempt-1"]);
    if (location === "frames directory") expect(await readdir(out)).toEqual(["frames"]);
  });

  it("projects concise actionable failing uiCraft findings for repair rounds from both top-level and nested visualAssessment.uiCraft", () => {
    const digest = "e".repeat(64);
    const failingReport: UiCraftReport = {
      policyVersion: "ui-craft-v1",
      profile: "fighting-ui-v1",
      status: "measured",
      verdict: "fix_first",
      artifactDigestHex: digest,
      noticeZh: "游戏界面待调整",
      viewports: [
        {
          viewportId: "mobile-landscape",
          phase: "playing",
          status: "measured",
          findings: [
            {
              code: "FIGHTER_HUD_RESPONSE_MISSING",
              severity: "blocking",
              confidence: "confirmed",
              viewportId: "mobile-landscape",
              phase: "playing",
              target: "p2-hp-bar",
              message: "Defender HP bar did not show delayed white damage trail after strike",
              screenshotRef: "evidence/frames/ui-craft-mobile-landscape-hold.png",
            },
          ],
        },
        {
          viewportId: "desktop",
          phase: "menu",
          status: "missing",
          findings: [],
        },
      ],
      findings: [
        {
          code: "GAME_CONTROL_EMOJI",
          severity: "blocking",
          confidence: "confirmed",
          viewportId: "mobile",
          phase: "playing",
          target: "btn-kick",
          message: "Control renders emoji glyph [🦵]; replace with inline SVG path icon",
        },
      ],
    };

    // Nested visualAssessment.uiCraft only (harmonized canonical read path)
    const nestedEvidence = {
      artifactDigestHex: digest,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-craft-v1",
        score0to100: 85,
        threshold0to100: 75,
        verdict: "fix_first",
        subscores: {
          heroSilhouette: 85,
          worldComposition: 85,
          lightingMaterials: 85,
          artCohesion: 85,
          motionEffects: 85,
          gameplayReadability: 85,
        },
        blockingIssues: [],
        uiCraft: failingReport,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    } satisfies Pick<PlaytestEvidence, "artifactDigestHex" | "visualAssessment">;
    const nestedHints = extractCandidatePlaytestUiCraftHints(nestedEvidence);
    expect(nestedHints.failingFindings).toHaveLength(2);
    expect(nestedHints.checklistLines.join("\n")).toContain("[mobile/playing/GAME_CONTROL_EMOJI/blocking]");
    expect(nestedHints.checklistLines.join("\n")).toContain('target="btn-kick"');
    expect(nestedHints.checklistLines.join("\n")).toContain("[mobile-landscape/playing/FIGHTER_HUD_RESPONSE_MISSING/blocking]");
    expect(nestedHints.checklistLines.join("\n")).toContain('target="p2-hp-bar"');
    expect(nestedHints.checklistLines.join("\n")).toContain("desktop/menu(missing)");
    expect(nestedHints.summaryNote).toContain("fighting-ui-v1/fix_first");

    const conflictingHints = extractCandidatePlaytestUiCraftHints({
      ...nestedEvidence,
      uiCraft: { ...failingReport, verdict: "pass" },
    });
    expect(conflictingHints.failingFindings).toEqual([]);
    expect(conflictingHints.checklistLines.join("\n")).toContain("Rerun Playtest");

    // Passing uiCraft produces zero checklist noise
    const passingHints = extractCandidatePlaytestUiCraftHints({
      artifactDigestHex: digest,
      uiCraft: {
        policyVersion: "ui-craft-v1",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [],
        findings: [],
      },
    });
    expect(passingHints.checklistLines).toEqual([]);
    expect(passingHints.summaryNote).toBeUndefined();
  });

  it("surfaces failing uiCraft findings in playtestCandidate reviewContext.briefFidelityChecklist during a StudioHost turn", async () => {
    const projectDir = await makeTempDir("pm-uicraft-review-");
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 120, 210, 255]) });
    let capturedChecklist: string[] | undefined;
    let capturedSummary = "";
    let callCount = 0;

    const executor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        callCount += 1;
        await mkdir(params.evidenceOutputDir, { recursive: true });
        const formatRel = (absPath: string) =>
          params.evidenceBaseDir
            ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
            : absPath;
        const framePaths = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(params.evidenceOutputDir, `${vp.id}-frame.png`);
          await writeFile(abs, png1x1);
          framePaths.set(vp.id, formatRel(abs));
        }
        const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
        await writeFile(traceAbs, JSON.stringify({ ok: true }));

        const isCandidateCall = callCount === 2;
        const failingUiCraft: UiCraftReport = {
          policyVersion: "ui-craft-v1",
          profile: "fighting-ui-v1",
          status: "measured",
          verdict: "fix_first",
          artifactDigestHex: params.artifact.artifactDigestHex,
          noticeZh: "游戏界面待调整",
          viewports: [
            {
              viewportId: "desktop",
              phase: "menu",
              status: "measured",
              findings: [
                {
                  code: "TITLE_FIGHTER_OCCLUSION",
                  severity: "blocking",
                  confidence: "confirmed",
                  viewportId: "desktop",
                  phase: "menu",
                  target: "title-modal",
                  message: "Opaque title modal covers 48% of fighter silhouette",
                  screenshotRef: framePaths.get("desktop")!,
                },
              ],
            },
          ],
          findings: [],
        };

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-uic-${callCount}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "2.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePaths.get(vp.id)!,
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => framePaths.get(vp.id)!),
          tracePath: formatRel(traceAbs),
          ...(isCandidateCall ? { uiCraft: failingUiCraft } : {}),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({
      playtest: executor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, 1);
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          capturedChecklist = candRes?.reviewContext?.briefFidelityChecklist;
          capturedSummary = candRes?.summary ?? "";
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Checked UI craft.",
            inputTokens: 500,
            outputTokens: 100,
            costUsd: 0.002,
            provider: "openai",
            modelId: "gpt-6.2-sol",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "UiCraft Review Game",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      prompt: "Check fighting title overlay",
      expectedRevision: snap!.pointers.previewRev ?? 1,
      expectedCasVersion: snap!.pointers.casVersion,
    });

    expect(capturedChecklist?.join("\n")).toContain("UI Craft Fix (fighting-ui-v1)");
    expect(capturedChecklist?.join("\n")).toContain("[desktop/menu/TITLE_FIGHTER_OCCLUSION/blocking]");
    expect(capturedChecklist?.join("\n")).toContain('target="title-modal"');
    expect(capturedSummary).toContain("UI craft (fighting-ui-v1/fix_first)");
  });

  it("Round 3 Lane C: refuses reuse of older ui-craft-v1 or missing/tampered v2 measurements, enforces full-viewport validation, and completes a trusted 3-viewport fighting commit (1 pass) + landscape failure preserving playable rev", async () => {
    // 1. Older ui-craft-v1 cached fixture fails closed on relocation (forces fresh rerun)
    const legacyFixture = await createFighting3ViewportCandidateFixture();
    legacyFixture.cached.evidence.uiCraft!.policyVersion = "ui-craft-v1";
    legacyFixture.cached.evidence.visualAssessment!.uiCraft!.policyVersion = "ui-craft-v1";
    const targetOld = await makeTempDir("pm-cas-v1-reject-");
    expect(await relocateVerifiedPlaytestEvidence(legacyFixture.cached, path.join(targetOld, "evidence", "att-1"), targetOld)).toBeNull();

    // 2. Missing v2 measurement fails closed on relocation
    const missingMeasureFixture = await createFighting3ViewportCandidateFixture();
    const landscapePlaying = missingMeasureFixture.cached.evidence.uiCraft!.viewports.find(
      (vp) => vp.viewportId === "mobile-landscape" && vp.phase === "playing",
    )!;
    landscapePlaying.measurements = [];
    missingMeasureFixture.cached.evidence.visualAssessment!.uiCraft = structuredClone(
      missingMeasureFixture.cached.evidence.uiCraft!,
    );
    const targetMissingM = await makeTempDir("pm-cas-missing-m-");
    expect(await relocateVerifiedPlaytestEvidence(missingMeasureFixture.cached, path.join(targetMissingM, "evidence", "att-1"), targetMissingM)).toBeNull();

    // 3. Trusted 3-viewport fighting commit (single pass reuse) + mobile-landscape failure preserving playable revision
    const projectDir = await makeTempDir("pm-r3c-fighting-e2e-");
    let failLandscape = false;
    const calls: Array<{ viewports: ViewportId[]; fastSmoke?: boolean }> = [];
    const fightingExecutor: PlaytestExecutor = {
      suiteVersion: "2.0.0",
      async run(params) {
        calls.push({
          viewports: params.profile.viewports.map((vp) => vp.id),
          ...(params.fastSmoke !== undefined ? { fastSmoke: params.fastSmoke } : {}),
        });
        await mkdir(path.join(params.evidenceOutputDir, "frames"), { recursive: true });
        const formatRel = (absPath: string) =>
          params.evidenceBaseDir
            ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
            : absPath;

        const framePaths = new Map<ViewportId, string>();
        const uiCraftViewports: UiCraftReport["viewports"] = [];
        const topFindings: UiCraftFinding[] = [];
        let colorStep = 10;
        const writePng = async (relName: string) => {
          const bytes = makeDistinctPng(colorStep++);
          const abs = path.join(params.evidenceOutputDir, relName);
          await writeFile(abs, bytes);
          return { path: formatRel(abs), sha256Hex: sha256Hex(bytes) };
        };

        for (const vp of params.profile.viewports) {
          const contact = await writePng(`${vp.id}-frame.png`);
          framePaths.set(vp.id, contact.path);
          if (params.profile.uiCraftProfile === "fighting-ui-v1") {
            const title = await writePng(`frames/ui-craft-${vp.id}-title.png`);
            const world = await writePng(`frames/ui-craft-${vp.id}-title-world.png`);
            const before = await writePng(`frames/ui-craft-${vp.id}-before-hit.png`);
            const noTimer = vp.id === "desktop" ? await writePng(`frames/ui-craft-${vp.id}-before-hit-no-timer.png`) : undefined;
            const hold = await writePng(`frames/ui-craft-${vp.id}-hold.png`);
            const settled = await writePng(`frames/ui-craft-${vp.id}-settled.png`);
            const landscapeOverlap = failLandscape && vp.id === "mobile-landscape";
            const vpFindings: UiCraftFinding[] = landscapeOverlap
              ? [
                  {
                    code: "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
                    severity: "blocking",
                    confidence: "confirmed",
                    viewportId: "mobile-landscape",
                    phase: "playing",
                    target: "hero",
                    message: "Landscape first-action hint overlaps active fighter",
                    tick: 12,
                    screenshotRef: before.path,
                    screenshotSha256Hex: before.sha256Hex,
                  },
                ]
              : [];
            topFindings.push(...vpFindings);
            const measurements: UiCraftMeasurement[] =
              vp.id === "desktop"
                ? [{ id: "desktop_round_timer_center", status: "pass", measuredValue: 0, threshold: 19.2, contentWidthCss: 1280, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex }]
                : vp.id === "mobile"
                  ? [
                      { id: "mobile_portrait_fighter_height", status: "pass", actorId: "hero", measuredValue: 0.25, threshold: 0.2, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex },
                      { id: "first_action_hint_non_overlap", status: "pass", measuredValue: 0, threshold: 0, tick: 12, screenshotRef: before.path, screenshotSha256Hex: before.sha256Hex },
                    ]
                  : [
                      {
                        id: "first_action_hint_non_overlap",
                        status: landscapeOverlap ? "fail" : "pass",
                        ...(landscapeOverlap ? { actorId: "hero", measuredValue: 420 } : { measuredValue: 0 }),
                        threshold: 0,
                        tick: 12,
                        screenshotRef: before.path,
                        screenshotSha256Hex: before.sha256Hex,
                      },
                    ];
            uiCraftViewports.push(
              {
                viewportId: vp.id,
                phase: "menu",
                status: "measured",
                findings: [],
                frames: [
                  { role: "title", path: title.path, sha256Hex: title.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                  { role: "title-world", path: world.path, sha256Hex: world.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                ],
              },
              {
                viewportId: vp.id,
                phase: "playing",
                status: "measured",
                findings: vpFindings,
                frames: [
                  { role: "before-hit", path: before.path, sha256Hex: before.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId },
                  ...(noTimer ? [{ role: "before-hit-no-timer" as const, path: noTimer.path, sha256Hex: noTimer.sha256Hex, tick: 12, seed: params.seed, sceneId: params.startSceneId }] : []),
                  { role: "hold", path: hold.path, sha256Hex: hold.sha256Hex, tick: 20, seed: params.seed, sceneId: params.startSceneId },
                  { role: "settled", path: settled.path, sha256Hex: settled.sha256Hex, tick: 36, seed: params.seed, sceneId: params.startSceneId },
                ],
                measurements,
              },
            );
          }
        }
        const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
        await writeFile(traceAbs, JSON.stringify({ ok: true }));
        const hasBlocking = topFindings.length > 0;
        const uiCraft: UiCraftReport | undefined =
          params.profile.uiCraftProfile === "fighting-ui-v1"
            ? {
                policyVersion: "ui-craft-v2",
                profile: "fighting-ui-v1",
                status: "measured",
                verdict: hasBlocking ? "fix_first" : "pass",
                ...(hasBlocking ? { noticeZh: "游戏界面待调整" as const } : {}),
                artifactDigestHex: params.artifact.artifactDigestHex,
                viewports: uiCraftViewports,
                findings: topFindings,
              }
            : undefined;

        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-fight-e2e-${calls.length}-${Math.random().toString(36).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "2.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: !hasBlocking,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePaths.get(vp.id)!,
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => framePaths.get(vp.id)!),
          tracePath: formatRel(traceAbs),
          ...(uiCraft ? { uiCraft } : {}),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 30,
          createdAt: new Date().toISOString(),
        });
      },
    };

    let stepNum = 1;
    const host = new StudioHost({
      playtest: fightingExecutor,
      codingSessionFactory: ({ playtestCandidate }) => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest) {
          await tweakConfig(req.workspaceDir, stepNum++);
          // Omit viewports so the full trusted 3-viewport fighting profile runs
          const candRes = await playtestCandidate?.({ candidateWorkspaceDir: req.workspaceDir });
          expect(candRes?.evaluatedViewports).toEqual(["desktop", "mobile", "mobile-landscape"]);
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Verified fighting candidate across all 3 viewports.",
            inputTokens: 400,
            outputTokens: 100,
            costUsd: 0.001,
            provider: "openai",
            modelId: "gpt-6.2-sol",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Fighting E2E",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });

    // Unbound 2-viewport project rejects unrequested mobile-landscape viewport & empty viewports
    await expect(
      host.playtestCandidateWorkspace({ candidateWorkspaceDir: projectDir, viewports: [] }),
    ).rejects.toThrow(/non-empty array/i);
    await expect(
      host.playtestCandidateWorkspace({ candidateWorkspaceDir: projectDir, viewports: ["mobile-landscape"] }),
    ).rejects.toThrow(/not required by this project/i);

    // Deduplication in profile order: ["mobile", "desktop", "mobile"] -> ["desktop", "mobile"]
    const dedupCallsBefore = calls.length;
    const dedupRes = await host.playtestCandidateWorkspace({
      candidateWorkspaceDir: projectDir,
      viewports: ["mobile", "desktop", "mobile"],
    });
    expect(dedupRes.promotable).toBe(true);
    expect(calls[dedupCallsBefore]?.viewports).toEqual(["desktop", "mobile"]);

    // Close host briefly, bind trusted fighting-ui-v1 under maintenance lease, reopen!
    const snapBeforeBind = (await host.getProjectState())!;
    await host.closeProject();
    const bindLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    try {
      const lease = bindLedger.acquireMaintenanceLease(created.project.projectId);
      try {
        bindLedger.bindFightingUiCraftProfile({
          projectId: created.project.projectId,
          binding: { fighterIds: ["hero", "rival"], defenderHudId: "p2", defenderHpMetric: "hp" },
          expectedRevision: snapBeforeBind.pointers.previewRev!,
          expectedCasVersion: snapBeforeBind.pointers.casVersion,
          lease,
        });
      } finally {
        bindLedger.releaseMaintenanceLease(created.project.projectId, lease.leaseId);
      }
    } finally {
      bindLedger.close();
    }

    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    const beforePassTurn = calls.length;
    // Even if caller requests fast_tweak, strict fighting-ui-v1 MUST run full_gate, and full 3-viewport candidate reuses in 1 playtest!
    const passTurn = await host.submitAgentTurn({
      projectId: reopened.project.projectId,
      projectSessionId: reopened.projectSessionId,
      prompt: "Tune arena hit frame",
      expectedRevision: reopened.pointers.previewRev!,
      expectedCasVersion: reopened.pointers.casVersion,
      verificationTrack: "fast_tweak",
    });
    expect(passTurn.committed, passTurn.errorMessage).toBe(true);
    expect(passTurn.verificationTrack).toBe("full_gate");
    expect(passTurn.reusedCandidatePlaytest).toBe(true);
    expect(calls.length).toBe(beforePassTurn + 1);
    expect(calls[beforePassTurn]).toEqual({
      viewports: ["desktop", "mobile", "mobile-landscape"],
    });

    // Inject mobile-landscape failure -> commit MUST reject and preserve previous playable revision & CAS!
    failLandscape = true;
    const snapAfterPass = (await host.getProjectState())!;
    const failTurn = await host.submitAgentTurn({
      projectId: snapAfterPass.project.projectId,
      projectSessionId: snapAfterPass.projectSessionId,
      prompt: "Break landscape hint placement",
      expectedRevision: snapAfterPass.pointers.previewRev!,
      expectedCasVersion: snapAfterPass.pointers.casVersion,
    });
    expect(failTurn.committed).toBe(false);
    expect(failTurn.errorMessage).toContain("FIRST_ACTION_HINT_OVERLAPS_FOCUS");
    const snapAfterFail = (await host.getProjectState())!;
    expect(snapAfterFail.pointers.previewRev).toBe(snapAfterPass.pointers.previewRev);
    expect(snapAfterFail.pointers.casVersion).toBe(snapAfterPass.pointers.casVersion);
  });

  it("Wave 2D: preserves digest-bound visualCriticVerdict and gpuCapabilityProbe across CAS relocation and fails closed on mismatched or forged verdicts", async () => {
    const tempBaseDir = await makeTempDir("pm-w2d-relocate-src-");
    const tempEvDir = path.join(tempBaseDir, "evidence");
    const framesDir = path.join(tempEvDir, "frames");
    await mkdir(framesDir, { recursive: true });

    const pngBytes = makeDistinctPng(42);
    const frameAbs = path.join(framesDir, "clean-desktop.png");
    await writeFile(frameAbs, pngBytes);
    const frameSha = sha256Hex(pngBytes);
    const frameRel = "evidence/frames/clean-desktop.png";
    const artifactDigestHex = "e".repeat(64);

    const manifest = {
      schemaVersion: 2 as const,
      artifactDigestHex,
      seed: 42,
      backend: "webgpu" as const,
      viewport: { id: "desktop" as const, width: 1280, height: 720, dpr: 2 },
      exposure: 1,
      qualityTier: "high-desktop",
      frames: [
        {
          id: "clean-1",
          kind: "clean_frame" as const,
          tick: 24,
          timestampMs: 400,
          relPath: frameRel,
          sha256Hex: frameSha,
        },
      ],
      createdAt: "2026-12-14T00:00:00.000Z",
    };

    const manifestHash = computeVisualReviewEvidenceManifestHash(manifest);
    const validVerdict = {
      reviewVersion: 1 as const,
      artifactDigestHex,
      evidenceManifestHash: manifestHash,
      reviewerModelId: "blind-critic-v1",
      blindIsolationVerified: true,
      dimensionScores: [
        { dimension: "composition_spatial_depth" as const, score: 85, rationale: "Strong depth." },
        { dimension: "lighting_pbr_reflections" as const, score: 86, rationale: "Real reflections." },
        { dimension: "geometry_proportion" as const, score: 85, rationale: "Proportional geometry." },
        { dimension: "atmosphere_color_cohesion" as const, score: 85, rationale: "Balanced contrast." },
        { dimension: "motion_camera_craft" as const, score: 85, rationale: "Steady camera." },
        { dimension: "gameplay_readability" as const, score: 85, rationale: "Clear objective." },
      ],
      overallScore: 85,
      minCriticalScore: 85,
      defects: [],
      unmetUserRequirements: [],
      confidence: 0.93,
      decision: "visual_passed" as const,
      reviewedAtIso: "2026-12-14T00:01:00.000Z",
    };

    const gpuProbe = {
      isSecureContext: true,
      hasNavigatorGpu: true,
      adapterName: "Apple M3 Max",
      adapterInfoRedacted: false,
      isSoftwareFallback: false,
      confidence: "verified" as const,
      requestedBackend: "webgpu" as const,
      activeBackend: "webgpu" as const,
      firstFrameMs: 11.4,
      deviceLostCount: 0,
    };

    const baseEvidence = PlaytestEvidenceSchema.parse({
      evidenceId: "ev-w2d-cas-1",
      artifactDigestHex,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "main",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      promotable: true,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "visual_passed",
      visualReviewEvidence: manifest,
      visualCriticVerdict: validVerdict,
      gpuCapabilityProbe: gpuProbe,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "boot_no_errors",
          mandatory: true,
          passed: true,
          screenshotPath: frameRel,
          screenshotSha256Hex: frameSha,
        },
      ],
      contactSheetPaths: [frameRel],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 120,
      createdAt: "2026-12-14T00:00:00.000Z",
    });

    const makeCached = (evidence: PlaytestEvidence): CachedVerifiedCandidatePlaytest => ({
      artifactDigestHex,
      seed: 42,
      startSceneId: "main",
      testSuiteVersion: "2.0.0",
      profileFingerprint: "{}",
      evidenceDir: tempEvDir,
      evidenceBaseDir: tempBaseDir,
      origEvidenceDir: tempEvDir,
      evidence,
    });

    // 1. Valid verdict & GPU probe survive CAS relocation cleanly
    const targetOk = await makeTempDir("pm-w2d-relocate-ok-");
    const relocated = await relocateVerifiedPlaytestEvidence(
      makeCached(baseEvidence),
      path.join(targetOk, "evidence", "att-ok"),
      targetOk,
    );
    expect(relocated).not.toBeNull();
    expect(relocated!.visualCriticVerdict).toEqual(validVerdict);
    expect(relocated!.gpuCapabilityProbe).toEqual(gpuProbe);
    expect(relocated!.visualReviewEvidence?.frames[0]?.relPath).toBe("evidence/att-ok/frames/clean-desktop.png");

    const mobileBytes = makeDistinctPng(88);
    const mobilePath = "evidence/frames/mobile.png";
    await writeFile(path.join(framesDir, "mobile.png"), mobileBytes);
    const mobile = { ...manifest, viewport: { id: "mobile" as const, width: 390, height: 844 },
      frames: [{ ...manifest.frames[0]!, relPath: mobilePath, sha256Hex: sha256Hex(mobileBytes) }] };
    const dual = { ...baseEvidence, visualCriticVerdict: undefined, visualReviewManifests: [manifest, mobile],
      environments: [...baseEvidence.environments, { ...baseEvidence.environments[0]!, viewportId: "mobile" as const,
        viewportWidth: 390, viewportHeight: 844 }] };
    const move = (id: string) => relocateVerifiedPlaytestEvidence(makeCached(dual),
      path.join(targetOk, "evidence", id), targetOk);
    const both = await move("att-both");
    expect(both?.visualReviewManifests?.[1]?.frames[0]?.relPath).toBe("evidence/att-both/frames/mobile.png");
    mobile.artifactDigestHex = "0".repeat(64);
    expect(await move("bad-digest")).toBeNull();
    mobile.artifactDigestHex = artifactDigestHex;
    await writeFile(path.join(framesDir, "mobile.png"), pngBytes);
    expect(await move("bad-mobile")).toBeNull();

    // 2. Tampered evidenceManifestHash fails closed (returns null)
    const targetTamperedHash = await makeTempDir("pm-w2d-relocate-badhash-");
    const badManifestHashEv = {
      ...baseEvidence,
      visualCriticVerdict: { ...validVerdict, evidenceManifestHash: "0".repeat(64) },
    };
    expect(
      await relocateVerifiedPlaytestEvidence(
        makeCached(badManifestHashEv),
        path.join(targetTamperedHash, "evidence", "att-bad"),
        targetTamperedHash,
      ),
    ).toBeNull();

    // 3. Mismatched artifactDigestHex on visualCriticVerdict fails closed
    const targetBadDigest = await makeTempDir("pm-w2d-relocate-baddigest-");
    const badDigestEv = {
      ...baseEvidence,
      visualCriticVerdict: { ...validVerdict, artifactDigestHex: "f".repeat(64) },
    } as PlaytestEvidence;
    expect(
      await relocateVerifiedPlaytestEvidence(
        makeCached(badDigestEv),
        path.join(targetBadDigest, "evidence", "att-bad"),
        targetBadDigest,
      ),
    ).toBeNull();

    // 4. Forged visual_passed verdict with overallScore < 80 fails closed
    const targetForged = await makeTempDir("pm-w2d-relocate-forged-");
    const forgedPassEv = {
      ...baseEvidence,
      visualCriticVerdict: {
        ...validVerdict,
        overallScore: 62,
        minCriticalScore: 62,
        decision: "visual_passed" as const,
      },
    };
    expect(
      await relocateVerifiedPlaytestEvidence(
        makeCached(forgedPassEv),
        path.join(targetForged, "evidence", "att-forged"),
        targetForged,
      ),
    ).toBeNull();
  });
});

describe("Item 354 Lane A: blank-original single-pass v1 publication & pinned frozen proof reuse", () => {
  function makeDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeBlankFullProfilePlaytest() {
    const calls: Array<{
      artifactDigestHex: string;
      viewports: string[];
      evidenceOutputDir: string;
    }> = [];
    const executor: PlaytestExecutor = {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params) {
        calls.push({
          artifactDigestHex: params.artifact.artifactDigestHex,
          viewports: params.profile.viewports.map((vp) => vp.id),
          evidenceOutputDir: params.evidenceOutputDir,
        });
        const framesDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const tracePath = path.join(params.evidenceOutputDir, "trace.json");
        await writeFile(tracePath, "{}", "utf8");
        const formatRel = (absPath: string) =>
          params.evidenceBaseDir
            ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(absPath)).split(path.sep).join("/")
            : absPath;
        const contactSheetPaths: string[] = [];
        const frameByVp = new Map<string, string>();
        const captures = await Promise.all(
          params.profile.viewports.map(async (vp, vpIdx) => {
            const shotAbs = path.join(framesDir, `${vp.id}.png`);
            const basePng = encodePngRgba({
              width: 2,
              height: 2,
              rgba: new Uint8Array(16).fill(40 + calls.length * 15 + vpIdx * 7),
            });
            await writeFile(shotAbs, basePng);
            const relShot = formatRel(shotAbs);
            contactSheetPaths.push(relShot);
            frameByVp.set(vp.id, relShot);
            const frames = await Promise.all(
              (["clean_frame", "hud_frame", "hud_frame", "burst_frame"] as const).map(async (kind, i) => {
                const id = `${vp.id}-${i}`;
                const image = encodePngRgba({
                  width: 2,
                  height: 2,
                  rgba: new Uint8Array(16).fill(30 + calls.length * 12 + vpIdx * 10 + i),
                });
                const file = path.join(framesDir, `${id}.png`);
                await writeFile(file, image);
                return {
                  id,
                  kind,
                  cameraLabel: "gameplay-action",
                  tick: i,
                  timestampMs: i * 16,
                  relPath: formatRel(file),
                  sha256Hex: sha256Hex(image),
                };
              }),
            );
            return {
              schemaVersion: 2 as const,
              artifactDigestHex: params.artifact.artifactDigestHex,
              seed: params.seed,
              backend: "webgpu" as const,
              viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 },
              exposure: 1,
              qualityTier: "high" as const,
              frames,
            };
          }),
        );
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-blank-${calls.length}-${Math.random().toString(36).slice(2, 8)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
          verificationTrack: "full_gate",
          playabilityStatus: "verified",
          visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
          visualDeliveryStatus: "pending_visual_review",
          verificationLevel: "gameplay_verified",
          promotable: true,
          visualReviewEvidence: captures.find((c) => c.viewport.id === "desktop") ?? captures[0],
          visualReviewManifests: captures,
          sceneAudit: {
            schemaVersion: 2,
            passed: true,
            probeDetected: true,
            defects: [],
            blockingDefectCodes: [],
            warningDefectCodes: [],
            viewports: captures.map((c) => ({
              schemaVersion: 2,
              viewportId: c.viewport.id,
              probeDetected: true,
              webgpuSubmittedFrames: 120,
              actionFrame: { tick: 0, sha256Hex: c.frames[0]!.sha256Hex },
              worldLuminanceSpreadP95P10: 0.45,
              shadowMapEnabled: true,
              activeShadowLightCount: 1,
              visibleShadowCasterCount: 3,
              visibleShadowReceiverCount: 2,
              unlitOpaqueWorldMeshRatio: 0,
              unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 0,
              texturedWorldSurfaceCount: 24,
            })),
          },
          gpuCapabilityProbe: {
            isSecureContext: true,
            hasNavigatorGpu: true,
            adapterInfoRedacted: false,
            isSoftwareFallback: false,
            confidence: "verified",
            requestedBackend: "webgpu",
            activeBackend: "webgpu",
            deviceLostCount: 0,
          },
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
            gameplayCanvasBackend: "webgpu" as const,
            frameTiming: {
              source: "webgpu-submit" as const,
              firstSceneFrameMs: 320,
              frameCount: 180,
              steadyIntervals: 170,
              over50ms: 0,
              steadyP50Ms: 16.7,
              steadyP95Ms: 17.5,
              steadyP99Ms: 19.0,
            },
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            [
              ...new Set([
                ...params.profile.mandatoryAssertions,
                ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
              ]),
            ].map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: frameByVp.get(vp.id)!,
            })),
          ),
          contactSheetPaths,
          tracePath: formatRel(tracePath),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 20,
          createdAt: new Date().toISOString(),
        });
      },
    };
    return { executor, calls };
  }

  async function writePlayableBlankMain(workspaceDir: string, tag: string): Promise<void> {
    const mainPath = path.join(workspaceDir, "src", "main.ts");
    const existing = await readFile(mainPath, "utf8");
    await writeFile(mainPath, `${existing}\nconsole.info(${JSON.stringify(tag)});\n`, "utf8");
    const designPath = path.join(workspaceDir, "design-constraints.json");
    const design = JSON.parse(await readFile(designPath, "utf8")) as Record<string, unknown>;
    if (!design.experienceProbe) {
      design.experienceProbe = {
        action: "Press Space to trigger pulse",
        expected: "Pulse state activates cleanly",
        metric: { name: "pulseActive", equals: true },
        desktop: [{ type: "key", code: "Space", holdMs: 250 }],
        mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 200 }],
      };
      await writeFile(designPath, JSON.stringify(design, null, 2), "utf8");
    }
  }

  function makePassingCriticVerdict(prompt: string, score: number) {
    return {
      observations: briefRequirements(prompt).map(({ id, text }) => ({ sourceId: id, quote: text,
        kind: "visual", status: "seen", frames: ["Frame 1"], observation: "Readable silhouette on the near plane" })),
      dimensionScores: [
        "composition_spatial_depth",
        "geometry_proportion",
        "lighting_pbr_reflections",
        "atmosphere_color_cohesion",
        "motion_camera_craft",
        "gameplay_readability",
      ].map((dimension) => ({ dimension, score, rationale: "Clean visual fidelity" })),
      overallScore: score,
      minCriticalScore: score,
      confidence: 0.95,
      defects: [],
      unmetUserRequirements: [],
      decision: "visual_passed" as const,
    };
  }

  it.for(["comparison", "verification"])("lets the author continue during a check and fences a late %s", async (held, { signal }) => {
    const dir = await makeTempDir("pm-independent-head-");
    const pt = makeBlankFullProfilePlaytest();
    const checking = makeDeferred();
    const releaseCheck = makeDeferred();
    const baselineEntered = makeDeferred();
    const headChecked = makeDeferred();
    const releaseBaseline = makeDeferred();
    const comparing = makeDeferred();
    const late = makeDeferred();
    signal.addEventListener("abort", () => { releaseCheck.resolve(); releaseBaseline.resolve(); late.resolve(); }, { once: true });
    const trace: string[] = [];
    const run = pt.executor.run.bind(pt.executor);
    pt.executor.run = async args => {
      const evidence = await run(args);
      if (pt.calls.length === 1) {
        trace.push("checking first copy");
        checking.resolve();
        await releaseCheck.promise;
      } else if (pt.calls.length === 2) {
        trace.push("checked head");
        headChecked.resolve();
        if (held === "verification") await late.promise;
      }
      return evidence;
    };
    let calls = 0;
    let check: Promise<unknown> | undefined;
    const reviews: string[] = [];
    const host = new StudioHost({ playtest: pt.executor, blenderExecutor: null, maxVisualRefinementRounds: 0,
      visualCriticAdapter: {
        modelId: "judge", requiresDualViewport: true,
        async evaluateBlindFrames(packet) {
          reviews.push(packet.artifactDigestHex);
          if (reviews.length === 1) {
            baselineEntered.resolve();
            await releaseBaseline.promise;
            trace.push("baseline verdict");
          }
          return makePassingCriticVerdict(packet.originalPrompt, reviews.length === 1 ? 87 : 94);
        },
        async compareBlindPairwise(packet) {
          comparing.resolve();
          await late.promise; // Simulate a transport ignoring cancellation.
          const left = packet.presentedOrder[0] === "B";
          return { winner: left ? "left" : "right", scoreDelta: left ? -7 : 7, rationale: "Improved" };
        },
      },
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return { ...base, async run(req) {
          calls++;
          const result = await base.run(req);
          if (calls > 1) {
            await writePlayableBlankMain(req.workspaceDir, "creator edit");
            return result;
          }
          await writePlayableBlankMain(req.workspaceDir, "first copy");
          check = playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
          await checking.promise;
          await writePlayableBlankMain(req.workspaceDir, "private head");
          trace.push("continued writing");
          releaseCheck.resolve();
          return { ...result, stageReceipt: StageExecutionReceiptSchema.parse({ stage: "bootstrap-playable",
            runId: "overlap", status: "pending", assignedProviderId: "mock", assignedModelId: "mock",
            wallTimeMs: 10, updatedAtIso: new Date().toISOString() }) };
        } };
      },
    });
    hosts.push(host);
    const prompt = "Create an interactive coastal scene";
    const created = await host.createProject({ targetDir: dir, name: "Overlap", engineId: "three-3d",
      skeletonId: "blank", initialPrompt: prompt, autoBootstrapV1: false });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    try {
      const result = await host.submitAgentTurn({ ...ids, expectedRevision: 0, expectedCasVersion: 0, prompt });
      expect(result.committed, result.errorMessage).toBe(true);
      await expect(check).resolves.toMatchObject({ preparedSourceDigest: result.revision!.sourceRev,
        artifactDigestHex: result.revision!.artifactDigestHex, summary: expect.stringContaining("Frozen playable") });
      await Promise.all([baselineEntered.promise, headChecked.promise]);
      expect(trace).toEqual(["checking first copy", "continued writing", "checked head"]);
      expect(pt.calls[0]?.artifactDigestHex).not.toBe(pt.calls[1]?.artifactDigestHex);
      expect(result.revision!.artifactDigestHex).toBe(pt.calls[0]?.artifactDigestHex);
      const main = () => readFile(path.join(dir, "src/main.ts"), "utf8");
      expect(await main()).not.toContain("private head");
      releaseBaseline.resolve();
      if (held === "comparison") {
        await comparing.promise;
        expect(reviews).toEqual(pt.calls.map(item => item.artifactDigestHex));
      }
      const edit = await host.submitAgentTurn({ ...ids, expectedRevision: 1, expectedCasVersion: 1, prompt: "Add a wave" });
      expect(edit.committed, edit.errorMessage).toBe(true);
      late.resolve();
      await host.awaitCreationReview();
      expect(reviews).toHaveLength(held === "comparison" ? 2 : 1);
      expect(await main()).toContain("creator edit");
      expect(await main()).not.toContain("private head");
      expect(calls).toBe(2);
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 2, casVersion: 2 });
      expect((await host.getRevisionSummary({ ...ids, revision: 2 })).origin?.turnStartRevision).toBe(2);
    } finally {
      late.resolve();
      releaseCheck.resolve();
      releaseBaseline.resolve();
    }
  });

  it("identical last digest: resolves playable v1 before held critic releases, with 1 author call and 1 browser pass", async () => {
    const dir = await makeTempDir("pm-item354-identical-");
    const pt = makeBlankFullProfilePlaytest();
    const criticEntered = makeDeferred<void>();
    const criticGate = makeDeferred<void>();
    const criticDigests: string[] = [];
    let bootstrapAuthorCalls = 0;
    let privateAuthorCalls = 0;
    let s0Digest = "";

    const host = new StudioHost({
      playtest: pt.executor,
      blenderExecutor: null,
      visualCriticAdapter: {
        modelId: "blind-test",
        requiresDualViewport: true,
        async evaluateBlindFrames(packet) {
          criticDigests.push(packet.artifactDigestHex);
          criticEntered.resolve();
          await criticGate.promise;
          return makePassingCriticVerdict(packet.originalPrompt, 91);
        },
        async compareBlindPairwise() {
          return { winner: "tie" as const, scoreDelta: 0, rationale: "Equal" };
        },
      },
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            if (req.stageRouting?.stage === "targeted-refinement") {
              privateAuthorCalls += 1;
              return base.run(req);
            }
            bootstrapAuthorCalls += 1;
            expect(req.stageRouting?.continuation).toBeUndefined();
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-identical-build");
            const check = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check.promotable, check.summary).toBe(true);
            s0Digest = check.artifactDigestHex!;
            return {
              ...res,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable",
                runId: "single-bootstrap",
                status: "pending",
                assignedProviderId: "mock",
                assignedModelId: "mock-model",
                wallTimeMs: 12,
                attemptActions: ["write", "check"],
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    hosts.push(host);

    const brief = "Build a stylized 3D lighthouse diorama in a midnight rainstorm.";
    const created = await host.createProject({
      targetDir: dir,
      name: "Identical Freeze",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: brief,
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    const first = await host.submitAgentTurn({
      ...ids,
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: brief,
    });

    // Submit resolves with playable v1 BEFORE the held critic releases or any private edit runs!
    expect(first.committed, first.errorMessage).toBe(true);
    expect(first.revision?.revision).toBe(1);
    expect(first.revision?.artifactDigestHex).toBe(s0Digest);
    expect(first.reusedCandidatePlaytest).toBe(true);
    expect((await host.getProjectState()).pointers.previewRev).toBe(1);
    expect((await host.getProjectState()).activeTurn).toBeNull();
    expect(bootstrapAuthorCalls).toBe(1);
    expect(privateAuthorCalls).toBe(0);
    expect(pt.calls.filter((c) => c.artifactDigestHex === s0Digest)).toHaveLength(1);
    expect(await loadCreationJobReceipt(dir)).not.toBeNull();

    await criticEntered.promise;
    expect(criticDigests).toEqual([s0Digest]);
    await expect(host.submitRollback({ ...ids, targetRevision: 2, expectedRevision: 1, expectedCasVersion: 0 }))
      .rejects.toMatchObject({ code: "CAS_CONFLICT" });
    criticGate.resolve();
    await host.awaitCreationReview();

    expect(bootstrapAuthorCalls).toBe(1);
    expect(privateAuthorCalls).toBe(0);
    expect(pt.calls).toHaveLength(1);
    expect(criticDigests).toEqual([s0Digest]);
    expect((await loadCreationJobReceipt(dir))?.deliverableRevision).toBe(1);
  }, 60_000);

  it("overwritten latest cache: prefers pinned frozen S0 proof for v1 while preserving S1 working head for background review", async () => {
    const dir = await makeTempDir("pm-item354-overwritten-cache-");
    const pt = makeBlankFullProfilePlaytest();
    const criticEntered = makeDeferred<void>();
    const criticGate = makeDeferred<void>();
    const criticDigests: string[] = [];
    let bootstrapAuthorCalls = 0;
    let privateAuthorCalls = 0;
    let s0Digest = "";
    let s1Digest = "";
    // Short PCM waveform with non-text samples.
    const sound = Buffer.from("524946462800000057415645666d74201000000001000100401f0000803e00000200100064617461040000000180ff7f", "hex");

    const host = new StudioHost({
      playtest: pt.executor,
      blenderExecutor: null,
      visualCriticAdapter: {
        modelId: "blind-test",
        requiresDualViewport: true,
        async evaluateBlindFrames(packet) {
          criticDigests.push(packet.artifactDigestHex);
          if (criticDigests.length === 1) {
            criticEntered.resolve();
            await criticGate.promise;
            return makePassingCriticVerdict(packet.originalPrompt, 86);
          }
          return makePassingCriticVerdict(packet.originalPrompt, 93);
        },
        async compareBlindPairwise(packet) {
          const rightIsB = packet.presentedOrder[1] === "B";
          return { winner: rightIsB ? "right" : "left", scoreDelta: rightIsB ? 7 : -7, rationale: "S1 improved" };
        },
      },
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            if (req.stageRouting?.stage === "targeted-refinement") {
              privateAuthorCalls += 1;
              return base.run(req);
            }
            bootstrapAuthorCalls += 1;
            expect(req.stageRouting?.continuation).toBeUndefined();
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-frozen-S0");
            const check0 = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check0.promotable, check0.summary).toBe(true);
            s0Digest = check0.artifactDigestHex!;
            // Second self-check overwrites the single-slot evidenceCache with S1!
            await writePlayableBlankMain(req.workspaceDir, "v1-working-head-S1");
            await writeFile(path.join(req.workspaceDir, "src", "scene.png"), makeDistinctPng(71));
            await writeFile(path.join(req.workspaceDir, "src", "scene.wav"), sound);
            const check1 = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check1.promotable, check1.summary).toBe(true);
            s1Digest = check1.artifactDigestHex!;
            expect(s1Digest).not.toBe(s0Digest);
            return {
              ...res,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable",
                runId: "single-bootstrap-head",
                status: "pending",
                assignedProviderId: "mock",
                assignedModelId: "mock-model",
                wallTimeMs: 15,
                attemptActions: ["write", "check", "write", "check"],
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    hosts.push(host);

    const brief = "Build a stylized 3D harbor storm diorama with dynamic foam.";
    const created = await host.createProject({
      targetDir: dir,
      name: "Overwritten Cache Pinned Freeze",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: brief,
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    const first = await host.submitAgentTurn({
      ...ids,
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: brief,
    });

    // Submit resolves immediately with playable v1 (S0) while critic is held!
    expect(first.committed, first.errorMessage).toBe(true);
    expect(first.revision?.revision).toBe(1);
    expect(first.revision?.artifactDigestHex).toBe(s0Digest);
    expect(first.reusedCandidatePlaytest).toBe(true);
    expect(bootstrapAuthorCalls).toBe(1);
    expect(privateAuthorCalls).toBe(0);
    // S0 ran once. S1's independent replay can already be in flight.
    expect(pt.calls.filter((c) => c.artifactDigestHex === s0Digest)).toHaveLength(1);
    expect(pt.calls.some((c) => c.artifactDigestHex === s1Digest)).toBe(true);

    await criticEntered.promise;
    expect(criticDigests).toEqual([s0Digest]);
    criticGate.resolve();
    await host.awaitCreationReview();

    const receipt = await loadCreationJobReceipt(dir);
    expect(receipt?.deliverableRevision).toBe(2);
    expect(receipt?.refinementRoundsCompleted).toBe(0);
    expect(bootstrapAuthorCalls).toBe(1);
    expect(privateAuthorCalls).toBe(0);
    // Counts by distinct verified candidate: S0 (1 browser pass, 1 verdict), S1 (2 browser passes: self-check + independent review, 1 verdict)
    expect(pt.calls.filter((c) => c.artifactDigestHex === s0Digest)).toHaveLength(1);
    expect(pt.calls.filter((c) => c.artifactDigestHex === s1Digest)).toHaveLength(2);
    expect(criticDigests).toEqual([s0Digest, s1Digest]);

    expect((await host.getProjectState()).pointers).toMatchObject({
      previewRev: 2, casVersion: 2, publishedRev: null, publishedDigestLabel: null,
    });
    const summary = (revision: number) => host.getRevisionSummary({ ...ids, revision, includeFileDiff: false });
    const origin = (await summary(1)).origin;
    expect(origin).toMatchObject({ attemptId: first.attemptId, turnStartRevision: 1, baseCasVersion: 0, kind: "create" });
    expect(origin?.chatHeadId).toEqual((await host.getChatHistory({ ...ids, revision: 1 })).items.at(-1)?.id);
    const refined = await summary(2);
    expect(refined.origin).toMatchObject({ turnStartRevision: 1, baseCasVersion: 1, kind: "edit", refinementRound: 0 });
    expect(refined.origin!.attemptId).not.toEqual(first.attemptId);
    const file = path.join(dir, "src", "scene.png");
    const audio = path.join(dir, "src", "scene.wav");
    expect(await readFile(audio)).toEqual(sound);
    expect(await readFile(file)).toEqual(makeDistinctPng(71));
    const undo = { ...ids, expectedRevision: 2, expectedCasVersion: 2, targetRevision: 1 };
    const external = makeDistinctPng(42);
    await writeFile(file, external);
    expect(await host.submitRollback(undo)).toMatchObject({ committed: false, errorCode: "MANUAL_EDIT_CONFLICT" });
    expect(await readFile(file)).toEqual(external);
    await writeFile(file, makeDistinctPng(71));
    expect(await host.submitRollback(undo)).toMatchObject({ committed: true, revision: { artifactDigestHex: s0Digest } });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(audio)).toBe(false);
    const redo = await host.submitRollback({ ...ids, expectedRevision: 1, expectedCasVersion: 3, targetRevision: 2 });
    expect(redo).toMatchObject({ committed: true, revision: { sourceRev: refined.revision.sourceRev, artifactDigestHex: s1Digest } });
    expect(await readFile(audio)).toEqual(sound);
    expect(await readFile(file)).toEqual(makeDistinctPng(71));
    await expect(host.submitRollback(undo)).rejects.toMatchObject({ code: "CAS_CONFLICT" });
    expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 2, casVersion: 4, publishedRev: null });
    expect(bootstrapAuthorCalls).toBe(1);
    expect(criticDigests).toEqual([s0Digest, s1Digest]);
  }, 60_000);

  it("tampered frozen proof bypasses suspect reuse, logs sanitized relocation_failed, and runs fresh formal verification", async () => {
    const dir = await makeTempDir("pm-item354-tampered-frozen-");
    const pt = makeBlankFullProfilePlaytest();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretPrompt = "SecretPromptToken7741 build a stylized 3D cove";
    let s0Digest = "";

    const host = new StudioHost({
      playtest: pt.executor,
      blenderExecutor: null,
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-tamper-target");
            const check = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check.promotable, check.summary).toBe(true);
            s0Digest = check.artifactDigestHex!;
            // Tamper with a verified frame inside store.evidenceDir/<attempt>-r0!
            const evidenceDir = (host as unknown as { activeProject: { store: { evidenceDir: string } } }).activeProject.store.evidenceDir;
            const frozenFrame = path.join(evidenceDir, `${req.attemptId}-r0`, "frames", "desktop-0.png");
            expect(existsSync(frozenFrame)).toBe(true);
            await writeFile(frozenFrame, Buffer.from("tampered-bytes"));
            return {
              ...res,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable",
                runId: "single-bootstrap-tampered",
                status: "pending",
                assignedProviderId: "mock",
                assignedModelId: "mock-model",
                wallTimeMs: 10,
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    hosts.push(host);

    try {
      const created = await host.createProject({
        targetDir: dir,
        name: "Tampered Frozen Proof",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: secretPrompt,
        autoBootstrapV1: false,
      });
      const first = await host.submitAgentTurn({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        prompt: secretPrompt,
      });

      expect(first.committed, first.errorMessage).toBe(true);
      expect(first.reusedCandidatePlaytest).toBeFalsy();
      // Fresh formal verification ran even though evidenceCache still had an earlier untampered copy!
      expect(pt.calls.filter((c) => c.artifactDigestHex === s0Digest)).toHaveLength(2);
      const relocationWarn = warnSpy.mock.calls.find(
        ([msg, meta]) =>
          typeof msg === "string" &&
          msg.includes("pinned frozen proof") &&
          (meta as { reason?: string } | undefined)?.reason === "relocation_failed",
      );
      expect(relocationWarn).toBeDefined();
      const serialized = JSON.stringify(relocationWarn);
      expect(serialized).not.toContain(dir);
      expect(serialized).not.toContain("SecretPromptToken7741");
    } finally {
      warnSpy.mockRestore();
    }
  }, 60_000);

  it.each(["checkpoint digest", "evidence payload"])("rejects changed %s with a sanitized key_mismatch and runs fresh verification", async (mutation) => {
    const staleDir = await makeTempDir("pm-item354-stale-");
    const ptStale = makeBlankFullProfilePlaytest();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretPrompt = "SecretPromptToken8852 build a 3D archipelago";
    let staleDigest = "";

    const staleHost = new StudioHost({
      playtest: ptStale.executor,
      blenderExecutor: null,
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-stale-checkpoint");
            const check = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check.promotable, check.summary).toBe(true);
            staleDigest = check.artifactDigestHex!;
            const db = new DatabaseSync(path.join(staleDir, ".pressmake", "ledger.sqlite"));
            try {
              const update = mutation === "checkpoint digest"
                ? db.prepare("UPDATE playable_checkpoints SET evidence_digest = ? WHERE attempt_id = ?")
                    .run("0".repeat(64), req.attemptId)
                : db.prepare(`UPDATE playtest_evidence SET evidence_json = json_set(evidence_json, '$.environments[0].frameTiming.steadyP95Ms', 18)
                    WHERE evidence_id IN (SELECT evidence_id FROM playable_checkpoints WHERE attempt_id = ?)`)
                    .run(req.attemptId);
              expect(update.changes).toBe(1);
            } finally {
              db.close();
            }
            return {
              ...res,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable",
                runId: "single-bootstrap-stale",
                status: "pending",
                assignedProviderId: "mock",
                assignedModelId: "mock-model",
                wallTimeMs: 10,
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    hosts.push(staleHost);

    try {
      const createdStale = await staleHost.createProject({
        targetDir: staleDir,
        name: "Stale Checkpoint",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: secretPrompt,
        autoBootstrapV1: false,
      });
      const resStale = await staleHost.submitAgentTurn({
        projectId: createdStale.project.projectId,
        projectSessionId: createdStale.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        prompt: secretPrompt,
      });
      expect(resStale.committed, resStale.errorMessage).toBe(true);
      expect(resStale.reusedCandidatePlaytest).toBeFalsy();
      expect(ptStale.calls.filter((c) => c.artifactDigestHex === staleDigest)).toHaveLength(2);
      const keyWarn = warnSpy.mock.calls.find(
        ([msg, meta]) =>
          typeof msg === "string" &&
          msg.includes("pinned frozen proof") &&
          (meta as { reason?: string } | undefined)?.reason === "key_mismatch",
      );
      expect(keyWarn).toBeDefined();
      const serialized = JSON.stringify(keyWarn);
      expect(serialized).not.toContain(staleDir);
      expect(serialized).not.toContain("SecretPromptToken8852");
    } finally {
      warnSpy.mockRestore();
      await staleHost.closeProject();
    }
  }, 60_000);

  it("requires full verification for a partial check and honours cancellation after freeze", async () => {
    const partialDir = await makeTempDir("pm-item354-partial-");
    const ptPartial = makeBlankFullProfilePlaytest();
    const partialHost = new StudioHost({
      playtest: ptPartial.executor,
      blenderExecutor: null,
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-partial-check");
            await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir, viewports: ["desktop"] });
            return {
              ...res,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable",
                runId: "single-bootstrap-partial",
                status: "pending",
                assignedProviderId: "mock",
                assignedModelId: "mock-model",
                wallTimeMs: 10,
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    hosts.push(partialHost);

    const createdPartial = await partialHost.createProject({
      targetDir: partialDir,
      name: "Partial Verification",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "Build a stylized 3D harbor scene",
      autoBootstrapV1: false,
    });
    const resPartial = await partialHost.submitAgentTurn({
      projectId: createdPartial.project.projectId,
      projectSessionId: createdPartial.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Build a stylized 3D harbor scene",
    });
    expect(resPartial.committed, resPartial.errorMessage).toBe(true);
    expect(resPartial.reusedCandidatePlaytest).toBeFalsy();
    expect(ptPartial.calls).toHaveLength(2);
    expect(ptPartial.calls[0]?.viewports).toEqual(["desktop"]);
    expect(ptPartial.calls[1]?.viewports).toEqual(["desktop", "mobile"]);
    await partialHost.closeProject();

    // 3) Cancellation after freeze aborts before formal verification or commit
    const cancelDir = await makeTempDir("pm-item354-cancel-");
    const ptCancel = makeBlankFullProfilePlaytest();
    const frozenReady = makeDeferred<void>();
    const resumeAfterCancel = makeDeferred<void>();
    const cancelHost = new StudioHost({
      playtest: ptCancel.executor,
      blenderExecutor: null,
      codingSessionFactory: ({ initialSnapshot, playtestCandidate }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const res = await base.run(req);
            await writePlayableBlankMain(req.workspaceDir, "v1-cancel-after-freeze");
            const check = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(check.promotable, check.summary).toBe(true);
            frozenReady.resolve();
            await resumeAfterCancel.promise;
            return {
              ...res,
              cancelled: Boolean(req.signal?.aborted),
              settled: !req.signal?.aborted,
              disposition: req.signal?.aborted ? ("cancelled" as const) : ("settled" as const),
            };
          },
        };
      },
    });
    hosts.push(cancelHost);

    const createdCancel = await cancelHost.createProject({
      targetDir: cancelDir,
      name: "Cancel After Freeze",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "Build a stylized 3D rainstorm scene",
      autoBootstrapV1: false,
    });
    const cancelTurn = cancelHost.submitAgentTurn(
      {
        projectId: createdCancel.project.projectId,
        projectSessionId: createdCancel.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        prompt: "Build a stylized 3D rainstorm scene",
      },
      { turnToken: "cancel-after-freeze-tok" },
    );
    await frozenReady.promise;
    const cancelCall = cancelHost.cancelActiveTurn({
      projectId: createdCancel.project.projectId,
      projectSessionId: createdCancel.projectSessionId,
      turnToken: "cancel-after-freeze-tok",
    });
    resumeAfterCancel.resolve();
    const [cancelTurnRes, cancelOutcome] = await Promise.all([cancelTurn, cancelCall]);
    expect(cancelTurnRes.committed).toBe(false);
    expect(cancelOutcome.outcome).toBe("cancelled");
    expect(ptCancel.calls).toHaveLength(1);
    expect((await cancelHost.getProjectState()).pointers.previewRev).toBeNull();
    expect((await cancelHost.getProjectState()).activeTurn).toBeNull();
  }, 60_000);
});
