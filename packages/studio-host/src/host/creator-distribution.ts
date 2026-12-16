import { lstat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson, type BuiltArtifact, type RevisionRecord } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  assertNoSymlinkPath, evaluateCreatorBoot, requiredBootViewports, PromotionGateError,
  type CreatorCheck, type CreatorProof,
} from "@pressmake/core";
import {
  isVerificationEvidenceSealValid, loadOrCreatePersistentEvidenceSigningKey,
  loadPersistentEvidenceSigningKey, sealVerificationEvidence,
} from "../verification/evidence-auth.js";
import {
  parseSharedSuite, runHostSharedVerificationIfDeclared, SHARED_SHIP_ASSERTION_ID,
  VERIFICATION_SUITE_REL_PATH, verifySharedBrowserRecord,
} from "../verification/host-verification-bridge.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";
import type { RevisionShareReadiness } from "./share-publisher.js";

const sealInput = (digest: string) => `pressmake.creator-distribution.v1/${digest}`;
const rejected = () => new PromotionGateError("Missing creator boot or signed shared browser verification");

async function resolve(ctx: OpenProjectSession, rev: RevisionRecord) {
  const raw = await ctx.store.readSourceFile(rev.sourceRev, VERIFICATION_SUITE_REL_PATH);
  if (raw !== null) parseSharedSuite(ctx, raw);
  const state = ctx.ledger.creatorState(rev, raw === null ? null : sha256Hex(raw));
  const { latest, evidence, level, binding, casVersion } = state;
  if (latest) {
    const { key } = await loadPersistentEvidenceSigningKey(ctx.store.storeRoot);
    if (!isVerificationEvidenceSealValid(sealInput(latest.digest), latest.seal, key)) throw rejected();
  }
  const attached = evidence.assertions.find((a) => a.id === SHARED_SHIP_ASSERTION_ID && a.mandatory && a.passed);
  const ref = latest?.record.suite;
  const signedId = ref?.evidenceId ?? (latest ? undefined : attached?.message);
  const suite = raw !== null && signedId
    ? await verifySharedBrowserRecord(ctx, rev, raw, signedId, ref?.compilationReceiptId)
    : null;
  const proof: CreatorProof = {
    binding, casVersion, latestDigest: latest?.digest ?? null, latestSeal: latest?.seal ?? null,
    suiteEvidenceId: suite?.evidenceId ?? null,
  };
  const ready = Boolean(level && (!latest || latest.record.status === "passed") && (raw === null || suite));
  if (ready) ctx.ledger.assertRevisionPublishable(rev.projectId, rev.revision, { purpose: "creator_distribution", proof });
  return { ...state, suite, proof, ready };
}

export const creatorTargetKey = (proof: CreatorProof) => sha256Hex(canonicalJson(proof));

export async function inspectCreatorDistribution(host: StudioHostOpsContext, ctx: OpenProjectSession,
  rev: RevisionRecord): Promise<{ readiness: RevisionShareReadiness; targetKey?: string }> {
  const blocked: RevisionShareReadiness = {
    status: "failed", verificationStatus: "failed", readyForInstantShare: false,
    canVerifyOnPublish: false, recommendsFullShipCheck: true, reasonZh: "当前版本无法分享，请检查封存文件和运行错误。",
  };
  try {
    const sync = ctx.ledger.getProjectSyncState(rev.projectId);
    if (!sync || ctx.needsRepair || sync.activeAttemptId || sync.pendingSyncSourceRev || sync.casVersion !== sync.syncedCasVersion || ctx.busyByOtherProcess) {
      return { readiness: blocked };
    }
    const state = await resolve(ctx, rev);
    if (state.unsafe) return { readiness: blocked };
    let cold = false;
    try {
      const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
      if (verified.manifest.engineId !== ctx.project.engineId) return { readiness: blocked };
    } catch (err) {
      // Only a wholly collected artifact can be reconstructed on click. Partial seals fail closed.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const dir = path.join(ctx.store.artifactsDir, rev.artifactDigestHex);
      await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });
      cold = await lstat(dir).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT");
      if (!cold) throw err;
      await ctx.store.openSourceSnapshot(state.binding.artifactSourceRev);
    }
    const current = ctx.ledger.getProjectSyncState(rev.projectId);
    if (!current || current.activeAttemptId || current.casVersion !== state.casVersion ||
        current.workerEpoch !== sync.workerEpoch) return { readiness: blocked };
    if (state.ready) {
      ctx.ledger.assertRevisionPublishable(rev.projectId, rev.revision,
        { purpose: "creator_distribution", proof: state.proof });
    }
    const ready = !cold && state.ready;
    const failed = state.latest ? state.latest.record.status === "failed" : state.evidence.verificationLevel === "failed";
    const status = ready && state.level ? state.level : failed ? "failed" : "unverified";
    return {
      ...(ready ? { targetKey: creatorTargetKey(state.proof) } : {}),
      readiness: {
        status, verificationStatus: status, readyForInstantShare: ready,
        canVerifyOnPublish: !ready && Boolean(state.level || host.playtest.probeBoot),
        recommendsFullShipCheck: status !== "gameplay_verified",
        reasonZh: ready ? (status === "gameplay_verified" ? "已通过完整试玩，可分享" : "已通过启动检查，可分享")
          : "发布时检查启动状态和项目声明的验证套件。",
      },
    };
  } catch {
    return { readiness: blocked };
  }
}

export async function assertCreatorDistribution(ctx: OpenProjectSession, rev: RevisionRecord,
  expectedCasVersion?: number): Promise<CreatorProof> {
  const result = await resolve(ctx, rev);
  if (!result.ready || (expectedCasVersion !== undefined && result.casVersion !== expectedCasVersion)) throw rejected();
  return result.proof;
}

/** Called exclusively by public prepare, under its maintenance lease and workspace lock. */
export async function ensureCreatorDistribution(host: StudioHostOpsContext, ctx: OpenProjectSession,
  rev: RevisionRecord, artifact: BuiltArtifact, lease: { leaseId: string; workerEpoch: number },
  casVersion: number, signal: AbortSignal) {
  let state;
  try {
    state = await resolve(ctx, rev);
  } catch {
    throw rejected();
  }
  signal.throwIfAborted();
  if (state.unsafe || state.casVersion !== casVersion || artifact.artifactDigestHex !== rev.artifactDigestHex) throw rejected();
  if (state.ready) return;

  const { binding, profile } = state;
  const { key } = await loadOrCreatePersistentEvidenceSigningKey(ctx.store.storeRoot);
  let previous = state.latest?.digest ?? null;
  const append = (status: CreatorCheck["status"], details: Pick<CreatorCheck, "boot" | "additionalBoots" | "suite" | "failureStage"> = {}) => {
    const record: CreatorCheck = { checkId: randomUUID(), binding, status, createdAt: new Date().toISOString(), ...details };
    const seal = sealVerificationEvidence(sealInput(sha256Hex(canonicalJson(record))), key);
    previous = ctx.ledger.appendCreatorCheck(record, seal, previous, casVersion, lease);
  };
  signal.throwIfAborted();
  append("started");
  let completedBoot: Pick<CreatorCheck, "boot" | "additionalBoots"> | undefined;
  try {
    let boot = state.latest?.record.boot;
    let additionalBoots = state.latest?.record.additionalBoots;
    if (!state.level) {
      if (!host.playtest.probeBoot) throw rejected();
      const frames = [];
      for (const viewport of requiredBootViewports(state.evidence, profile)) {
        signal.throwIfAborted();
        const attemptId = `boot-v${rev.revision}-${randomUUID()}`;
        const samplingProfile = { ...profile, smokeViewportId: viewport.id };
        const observation = await host.playtest.probeBoot({
          artifact, profile: samplingProfile, seed: binding.seed, startSceneId: binding.startSceneId,
          evidenceOutputDir: path.join(ctx.store.evidenceDir, attemptId),
          evidenceBaseDir: ctx.store.storeRoot, signal,
        });
        signal.throwIfAborted();
        if (!evaluateCreatorBoot(observation, samplingProfile, binding)) throw rejected();
        frames.push({ attemptId, observation });
      }
      [boot, ...additionalBoots] = frames;
    }
    completedBoot = { ...(boot ? { boot } : {}), ...(additionalBoots?.length ? { additionalBoots } : {}) };
    let suite = state.suite;
    if (binding.suiteHash && !suite) {
      const shared = await runHostSharedVerificationIfDeclared({
        ctx, revision: rev, compilationCache: host.compilationCache, retryFailedCache: true, signal,
        loadVerifiedBuiltArtifact: async () => artifact,
        ...(host.browserVerificationTransport ? { browserVerificationTransport: host.browserVerificationTransport } : {}),
      });
      if (!shared.declared || !shared.passed || !shared.schedulerResult.browserEvidence) throw rejected();
      const raw = await ctx.store.readSourceFile(rev.sourceRev, VERIFICATION_SUITE_REL_PATH);
      if (raw === null || sha256Hex(raw) !== binding.suiteHash) throw rejected();
      suite = await verifySharedBrowserRecord(ctx, rev, raw, shared.schedulerResult.browserEvidence.evidenceId,
        shared.compilationReceipt.receiptId);
      if (!suite) throw rejected();
    }
    host.assertNotClosing(ctx);
    signal.throwIfAborted();
    append("passed", { ...completedBoot, ...(suite ? { suite } : {}) });
  } catch (err) {
    append("failed", binding.suiteHash && completedBoot && !signal.aborted
      ? { ...completedBoot, failureStage: "suite" } : {});
    throw err;
  }
}
