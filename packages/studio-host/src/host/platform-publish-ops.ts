import { LedgerConflictError, withExclusiveWorkspaceLock } from "@pressmake/core";
import {
  PLATFORM_POLICY_VERSION, PlatformExportRequestSchema, PlatformExportResultSchema, PlatformIssueSchema,
  PlatformPlanSchema, PublishTargetSchema, platformConfigHash, platformPlanId,
  type PlatformErrorCode, type PlatformExportRequest, type PlatformExportResult, type PlatformIssue, type PublishTarget,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { PlatformAdapterInput, PlatformExportAdapter } from "../platform-publish/adapter.js";
import { scanPlatformConfig, scanPlatformFiles } from "../platform-publish/checks.js";
import { writeReleaseFolder } from "../platform-publish/release-folder.js";
import { tapTapH5Adapter } from "../platform-publish/taptap-h5.js";
import { isolatedEntries, platformFilesHash, PlatformError } from "../platform-publish/verified-entries.js";
import { extractZipEntries } from "../zip-export.js";
import { assertCreatorDistribution, ensureCreatorDistribution, inspectCreatorDistribution } from "./creator-distribution.js";
import { readVerifiedExportEntries } from "./export-ops.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

const kind = "platform-v1" as const;
type Lease = { leaseId: string; workerEpoch: number };

function failure(code: PlatformErrorCode, issues: PlatformIssue[] = []): PlatformExportResult {
  return { kind, ok: false, code, issues };
}

function registry(extra: readonly PlatformExportAdapter[]) {
  const adapters = new Map<PublishTarget, PlatformExportAdapter>();
  for (const adapter of [tapTapH5Adapter, ...extra]) {
    if (!PublishTargetSchema.safeParse(adapter?.id).success || adapters.has(adapter.id) ||
        typeof adapter.version !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(adapter.version) ||
        [adapter.supports, adapter.plan, adapter.materialize, adapter.verify].some(fn => typeof fn !== "function")) {
      throw new PlatformError("INVALID_ADAPTER");
    }
    adapters.set(adapter.id, adapter);
  }
  return adapters;
}

function current(host: StudioHostOpsContext, ctx: OpenProjectSession, req: PlatformExportRequest, lease?: Lease) {
  try {
    host.assertNotClosing(ctx);
    host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  } catch { throw new PlatformError("STALE_TARGET"); }
  const sync = ctx.ledger.getProjectSyncState(req.projectId);
  const rev = ctx.ledger.getRevision(req.projectId, req.revision);
  if (!sync || !rev || ctx.busyByOtherProcess || ctx.needsRepair || sync.pendingSyncSourceRev ||
      sync.activeAttemptId !== (lease?.leaseId ?? null) || sync.syncedCasVersion !== req.casVersion ||
      sync.casVersion !== req.casVersion || rev.artifactDigestHex !== req.artifactDigestHex) {
    throw new PlatformError("STALE_TARGET");
  }
  if (lease) ctx.ledger.assertActiveLease(req.projectId, lease.leaseId, lease.workerEpoch);
  return rev;
}

function freezeConfig<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const field of Object.values(value)) freezeConfig(field);
    Object.freeze(value);
  }
  return value;
}

async function run(
  host: StudioHostOpsContext, ctx: OpenProjectSession, req: PlatformExportRequest,
  adapter: PlatformExportAdapter | undefined, signal: AbortSignal, lease?: Lease,
): Promise<PlatformExportResult> {
  const rev = current(host, ctx, req, lease);
  const { projectId, projectSessionId, revision, casVersion, target, artifactDigestHex } = req;
  const sealed = await ctx.store.verifySealedArtifact(artifactDigestHex, signal).catch(error => {
    throw new PlatformError(error?.code === "ENOENT" ? "SEAL_REQUIRED" : "SECURITY_ERROR");
  });
  const { engineId, entry } = sealed.manifest;
  if (engineId !== ctx.project.engineId) throw new PlatformError("SECURITY_ERROR");
  const entries = await readVerifiedExportEntries(sealed.filesDir, sealed.manifest, signal)
    .catch(() => { throw new PlatformError("SECURITY_ERROR"); });
  const config = freezeConfig({ ...req.config, title: req.config.title ?? ctx.project.name });
  scanPlatformConfig(config);
  scanPlatformFiles(entries, signal);
  const binding = {
    projectId, projectSessionId, revision, casVersion, target, artifactDigestHex,
    adapterVersion: adapter?.version ?? "disabled", policyVersion: PLATFORM_POLICY_VERSION,
    configHash: await platformConfigHash(config), filesHash: platformFilesHash(entries),
  };
  const planId = await platformPlanId(binding);
  if (req.action === "export" && planId !== req.planId) return failure("STALE_TARGET");
  const input: PlatformAdapterInput = Object.freeze({
    entries: isolatedEntries(entries), config, signal, engineId, entry, revision, artifactDigestHex,
  });
  const supported = adapter?.supports(engineId) && sealed.manifest.servingProfile === "standard-static";
  const assessment = supported && adapter ? await adapter.plan(input) : {
    budgets: [], issues: [{ code: "UNSUPPORTED_TARGET", severity: "error", blocks: ["export"], fixKey: "platform.unsupported" }],
  };
  const issues = PlatformIssueSchema.array().parse(assessment.issues);
  if (supported && req.action === "inspect") {
    const { readiness } = await inspectCreatorDistribution(host, ctx, rev);
    if (!readiness.readyForInstantShare) {
      issues.push(readiness.canVerifyOnPublish
        ? { code: "DISTRIBUTION_RECHECK", severity: "warning", blocks: ["upload"], fixKey: "platform.verifyOnExport" }
        : { code: "DISTRIBUTION_BLOCKED", severity: "error", blocks: ["export", "upload"], fixKey: "platform.checkRevision" });
    }
  }
  const plan = PlatformPlanSchema.parse({
    kind, ...binding, planId, issues, budgets: assessment.budgets,
    readiness: !supported ? "unsupported" : issues.some(i => i.blocks.includes("export")) ? "needs_changes" : "exportable",
    deviceVerified: false, canHandoff: false, canUpload: false,
  });
  signal.throwIfAborted();
  current(host, ctx, req, lease);
  if (req.action === "inspect") return { kind, ok: true, action: "inspect", plan };
  if (!adapter || !supported) return failure("UNSUPPORTED_TARGET", issues);
  if (!lease || plan.readiness !== "exportable") return failure("NOT_EXPORTABLE", issues);

  // Use the verified seal directly. No rebuild or self-heal can replace the inspected bytes.
  try {
    await ensureCreatorDistribution(host, ctx, rev, {
      manifest: sealed.manifest, outDir: sealed.filesDir, builtFromSourceRev: rev.artifactSourceRev ?? rev.sourceRev,
      artifactDigestHex, artifactDigestLabel: rev.artifactDigestLabel, durationMs: 0, warnings: [],
    }, lease, casVersion, signal);
    await assertCreatorDistribution(ctx, rev, casVersion);
  } catch {
    signal.throwIfAborted();
    current(host, ctx, req, lease);
    return failure("DISTRIBUTION_BLOCKED");
  }
  signal.throwIfAborted();
  const output = await adapter.materialize(input);
  const files = new Map(isolatedEntries(output.files));
  scanPlatformFiles(files, signal);
  const zip = files.get("game.zip");
  const materialIssues = PlatformIssueSchema.array().parse(output.issues);
  if (!zip || materialIssues.some(issue => issue.blocks.includes("export"))) return failure("VERIFICATION_FAILED", materialIssues);
  scanPlatformFiles(extractZipEntries(zip), signal);
  const checks = PlatformIssueSchema.array().parse(await adapter.verify(input, isolatedEntries(files)));
  if (checks.some(issue => issue.blocks.includes("export"))) return failure("VERIFICATION_FAILED", checks);
  for (const issue of [...materialIssues, ...checks]) {
    if (!plan.issues.some(existing => JSON.stringify(existing) === JSON.stringify(issue))) plan.issues.push(issue);
  }
  const slug = config.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-|-$/g, "") || "game";
  const folderName = slug + "-v" + revision + "-" + (target === "taptap-h5" ? "taptap" : target);
  const result = PlatformExportResultSchema.parse({
    kind, ok: true, action: "export", plan, folderName, filesHash: platformFilesHash(files),
    zipSha256Hex: sha256Hex(zip), fileCount: files.size, bytes: [...files.values()].reduce((n, bytes) => n + bytes.length, 0),
  });
  current(host, ctx, req, lease);
  try {
    await writeReleaseFolder(folderName, files, {
      authorizedRoot: req.authorizedExportRoot, signal,
      ...(host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : {}),
      async beforeCommit() {
        await ctx.store.verifySealedArtifact(artifactDigestHex, signal)
          .catch(() => { throw new PlatformError("STALE_TARGET"); });
        await assertCreatorDistribution(ctx, rev, casVersion)
          .catch(() => { throw new PlatformError("DISTRIBUTION_BLOCKED"); });
        current(host, ctx, req, lease);
      },
      assertCurrent: () => { current(host, ctx, req, lease); },
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PlatformError || error instanceof LedgerConflictError) throw error;
    return failure("WRITE_FAILED");
  }
  return result;
}

export async function platformExportOp(
  host: StudioHostOpsContext, raw: PlatformExportRequest, extra: readonly PlatformExportAdapter[],
): Promise<PlatformExportResult> {
  const parsed = PlatformExportRequestSchema.safeParse(raw);
  if (!parsed.success) return failure("INVALID_REQUEST");
  const req = parsed.data;
  try {
    const adapter = registry(extra).get(req.target);
    let ctx: OpenProjectSession;
    try { ctx = host.requireProject(); } catch { return failure("STALE_TARGET"); }
    current(host, ctx, req);
    if (req.action === "inspect") return await run(host, ctx, req, adapter, new AbortController().signal);
    return await host.trackMaintenanceOp(ctx, async ({ signal }) => {
      const lease = ctx.ledger.acquireMaintenanceLease(req.projectId);
      try {
        return await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir,
          () => run(host, ctx, req, adapter, signal, lease));
      } catch (error) {
        if (signal.aborted) return failure("CANCELLED");
        throw error;
      } finally { host.safeReleaseMaintenanceLease(ctx, lease.leaseId); }
    }, { writesProject: true });
  } catch (error) {
    if (error instanceof PlatformError) return failure(error.code);
    return failure(error instanceof LedgerConflictError ? "STALE_TARGET" : "VERIFICATION_FAILED");
  }
}
