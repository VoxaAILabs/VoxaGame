import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AdoptLocal3dRequestSchema,
  BlenderSourceProvenanceSchema,
  Local3dCandidateSchema, Local3dPreserveNodesSchema, Local3dRootTargetSchema,
  Local3dFailureDetailSchema, Local3dModelFailureSchema,
  Local3dLastFailureRecordSchema,
  Local3dProgressSchema,
  Local3dWorkerStartSchema,
  PrepareLocal3dSlotPreviewRequestSchema,
  ReadLocal3dOriginalRequestSchema,
  ResolveModelSourceRequestSchema,
  StartLocal3dRequestSchema,
  UndoLocal3dSlotReplaceRequestSchema,
} from "./local-3d.js";

describe("local-3d protocol schemas (PR 3 provenance & parentSourceRef)", () => {
  const base = {
    projectId: "proj-1",
    sessionId: "sess-1",
    idempotencyKey: "req-1",
    category: "vehicle" as const,
    prompt: "",
  };
  const validSourceRef = "sr_0123456789abcdefABCDEF_-012345";
  const validLocalAssetPath = `assets/models/local-${"a".repeat(32)}-v1.glb`;
  const validCandidateId = randomUUID();
  const validHash = "b".repeat(64);

  it("enforces 3-way mutual exclusion among parentCandidateId, parentAssetRelPath, and parentSourceRef", () => {
    // Valid single parentSourceRef with editInstruction or paramOverrides
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...base,
        parentSourceRef: validSourceRef,
        editInstruction: "upgrade rims to bronze",
      }).success,
    ).toBe(true);
    expect(
      Local3dWorkerStartSchema.safeParse({
        ...base,
        parentSourceRef: validSourceRef,
        paramOverrides: { wheel_scale: 1.2 },
      }).success,
    ).toBe(true);

    // Reject pairwise and 3-way combinations
    for (const combo of [
      { parentCandidateId: validCandidateId, parentSourceRef: validSourceRef },
      { parentAssetRelPath: validLocalAssetPath, parentSourceRef: validSourceRef },
      { parentCandidateId: validCandidateId, parentAssetRelPath: validLocalAssetPath },
      { parentCandidateId: validCandidateId, parentAssetRelPath: validLocalAssetPath, parentSourceRef: validSourceRef },
    ]) {
      expect(
        StartLocal3dRequestSchema.safeParse({ ...base, ...combo, editInstruction: "refine" }).success,
      ).toBe(false);
    }

    // Reject both editInstruction and paramOverrides, or neither
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...base,
        parentSourceRef: validSourceRef,
        editInstruction: "refine",
        paramOverrides: { wheel_scale: 1.2 },
      }).success,
    ).toBe(false);
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...base,
        parentSourceRef: validSourceRef,
      }).success,
    ).toBe(false);

    // Reject arbitrary paths injected into parentSourceRef or parentAssetRelPath
    for (const bad of [
      { parentSourceRef: "assets/models/shiro_gt.glb" },
      { parentSourceRef: "../secret.glb" },
      { parentSourceRef: "sr_short" },
      { parentAssetRelPath: "assets/models/shiro_gt.glb" },
      { parentAssetRelPath: "art-source/blender-car/v-1234/source.py" },
    ]) {
      expect(
        StartLocal3dRequestSchema.safeParse({ ...base, ...bad, editInstruction: "refine" }).success,
      ).toBe(false);
    }
  });

  it("validates ResolveModelSourceRequestSchema and ReadLocal3dOriginalRequestSchema strictly", () => {
    expect(
      ResolveModelSourceRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        relPath: "assets/blender/jobs/shiro_gt/deadbeef/shiro_gt_lod0.glb",
      }).success,
    ).toBe(true);
    expect(
      ResolveModelSourceRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        relPath: "assets/models/shiro_gt.glb",
        sourceRev: validHash,
      }).success,
    ).toBe(true);

    for (const badRel of [
      "../escape.glb",
      "/abs/path.glb",
      "assets/models/shiro_gt.py",
      "assets/models/shiro_gt.blend",
      "assets\\models\\shiro_gt.glb",
    ]) {
      expect(
        ResolveModelSourceRequestSchema.safeParse({
          projectId: "proj-1",
          sessionId: "sess-1",
          relPath: badRel,
        }).success,
      ).toBe(false);
    }

    expect(
      ReadLocal3dOriginalRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        candidateId: validCandidateId,
        includeGlb: true,
      }).success,
    ).toBe(true);
    expect(
      ReadLocal3dOriginalRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        candidateId: "not-a-uuid",
      }).success,
    ).toBe(false);
    expect(
      ReadLocal3dOriginalRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        candidateId: validCandidateId,
        extraField: true,
      }).success,
    ).toBe(false);
  });

  it("enforces offline art-source containment on BlenderSourceProvenanceSchema", () => {
    const validProv = {
      schemaVersion: 1 as const,
      assetId: "blender-shiro_gt",
      version: "v-0123456789abcdef",
      origin: "blender" as const,
      track: "blender-managed" as const,
      jobId: "job-1",
      jobKey: validHash,
      slotId: "shiro_gt",
      mode: "sandboxed-script" as const,
      originMode: "strict-original" as const,
      seed: 42,
      scriptRelPath: "art-source/blender-shiro_gt/v-0123456789abcdef/source.py",
      scriptSourceSha256: validHash,
      params: { actual: { wheel_scale: 1 } },
      inputs: [],
      preserveNodes: ["Platform", "wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"],
      coordinateConvention: { upAxis: "Z" as const, forwardAxis: "-Y" as const, units: "meters" as const, groundedAtZ0: true },
      toolVersions: { blenderVersion: "5.3", optimizerVersion: "opt-1", runnerVersion: "runner-4", platform: "darwin" },
      category: "vehicle" as const,
      purpose: { role: "vehicle_prop", profile: "articulated-vehicle" },
      budget: { lod0MaxTris: 100_000, lod1MaxTris: 35_000, lod2MaxTris: 10_000, maxOutputBytes: 64 * 1024 * 1024, preserveArticulatedNodes: true },
      policy: { policyDigest: null, sandboxMode: "os-sandbox-verified" as const, offlineOnly: true },
      source: { licenseProvenance: "pressmake-sandboxed-script:bbbb:strict-original", originMode: "strict-original" as const },
      artifacts: {
        primaryGlbRelPath: "assets/blender/jobs/shiro_gt/jobkey/shiro_gt_lod0.glb",
        primaryGlbSha256Hex: validHash,
        lodEntries: [{
          lodTier: "near-0-30m",
          glbRelPath: "assets/blender/jobs/shiro_gt/jobkey/shiro_gt_lod0.glb",
          glbSha256Hex: validHash,
          triangleCount: 1200,
          materialCount: 2,
        }],
        artifactDigestHex: validHash,
      },
      createdAtIso: new Date().toISOString(),
    };
    expect(BlenderSourceProvenanceSchema.safeParse(validProv).success).toBe(true);
    // Reject scriptRelPath outside offline art-source/
    expect(
      BlenderSourceProvenanceSchema.safeParse({
        ...validProv,
        scriptRelPath: "assets/models/source.py",
      }).success,
    ).toBe(false);
  });

  it("enforces strict enums and rejects paths, stack traces, and arbitrary fields on failureDetail schemas", () => {
    const validDetail = {
      diagnosticId: "l3d_a1b2c3d4",
      stage: "blender_exec" as const,
      reasonCode: "BLENDER_EXIT_NONZERO" as const,
      ruleId: "deprecated_use_auto_smooth" as const,
      receiptStatus: "failed" as const,
      exceptionType: "AttributeError" as const,
      lineNumber: 4,
      exitCode: 1,
      attempt: 2,
      category: "vehicle" as const,
      blenderVersion: "5.3.0",
      elapsedMs: 1240,
      remainingBudgetMs: 898760,
      stageDurationsMs: { capability: 40, model_generation: 800, blender_exec: 400 },
      resourceCounts: { modelCalls: 2, repairRounds: 1, outputFiles: 0, totalBytes: 0 },
      intakeIssues: ["missing-independent-wheels" as const],
      cleanupFailed: false,
    };
    expect(Local3dFailureDetailSchema.safeParse(validDetail).success).toBe(true);

    const validProgress = {
      projectId: "proj-1",
      sessionId: "sess-1",
      jobId: randomUUID(),
      candidateId: validCandidateId,
      sequence: 4,
      stage: "failed" as const,
      errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
      failureDetail: validDetail,
    };
    expect(Local3dProgressSchema.safeParse(validProgress).success).toBe(true);

    const validCandidate = {
      ...validProgress,
      activeModelLabel: "GPT-5",
      modelDataLocality: "remote" as const,
      supportsInlineImages: true,
      category: "vehicle" as const,
      expectedRevision: 1,
      expectedCasVersion: 2,
      modelCalls: 2,
      adoptable: false,
    };
    expect(Local3dCandidateSchema.safeParse(validCandidate).success).toBe(true);

    const validRecord = {
      schemaVersion: 1 as const,
      diagnosticId: "l3d_a1b2c3d4",
      recordedAt: "2026-12-16T01:00:00.000Z",
      expiresAt: "2026-12-23T01:00:00.000Z",
      appVersion: "0.2.0",
      blenderVersion: "5.3.0",
      category: "vehicle" as const,
      errorCode: "SANDBOX_REJECTED",
      stage: "blender_exec" as const,
      reasonCode: "SANDBOX_VIOLATION" as const,
      ruleId: "ast_forbidden_attr_link" as const,
      receiptStatus: "sandbox_rejected" as const,
      exceptionType: "PermissionError" as const,
      lineNumber: 6,
      exitCode: 1,
      attempt: 1,
      elapsedMs: 361,
      remainingBudgetMs: 899639,
      stageDurationsMs: { blender_exec: 361 },
      resourceCounts: { modelCalls: 1, repairRounds: 0 },
    };
    expect(Local3dLastFailureRecordSchema.safeParse(validRecord).success).toBe(true);

    const repairCause = { stage: "blender_exec", reasonCode: "BLENDER_EXIT_NONZERO", lineNumber: 7 };
    const { remainingBudgetMs: _detailBudget, ...unboundedDetail } = validDetail;
    const { remainingBudgetMs: _recordBudget, ...unboundedRecord } = validRecord;
    for (const [schema, data] of [[Local3dFailureDetailSchema, unboundedDetail],
      [Local3dLastFailureRecordSchema, unboundedRecord]] as const) {
      const parsed = schema.parse({ ...data, repairCause });
      expect(parsed).not.toHaveProperty("remainingBudgetMs");
      expect(parsed.repairCause).toEqual(repairCause);
      for (const bad of [{ script: "private" }, { repairCause }, { lineNumber: -1 }]) {
        expect(schema.safeParse({ ...data, repairCause: { ...repairCause, ...bad } }).success).toBe(false);
      }
    }

    const model = { modelProvider: "codex-cli", modelId: "gpt-6.3-astra", reasoningEffort: "xhigh",
      modelSubreason: "process_exited", signalName: "SIGABRT", exitCode: 134,
      timedOut: false, timeoutMs: 900000, outputBytes: 1048577, httpStatus: 502 };
    expect(Local3dModelFailureSchema.parse(model)).toEqual(model);
    const modelDetail = { ...model, stage: "model_generation", reasonCode: "LOCAL_3D_MODEL_FAILED" };
    expect(Local3dFailureDetailSchema.parse(modelDetail)).toEqual(modelDetail);
    const record = { ...validRecord, ...modelDetail, errorCode: "LOCAL_3D_MODEL_FAILED" };
    expect(Buffer.byteLength(JSON.stringify(Local3dLastFailureRecordSchema.parse(record), null, 2))).toBeLessThanOrEqual(4096);
    for (const bad of [{ modelSubreason: "raw" }, { signalName: "SIGPRIVATE" }, { reasoningEffort: "x".repeat(4000) },
      { modelProvider: "https://private" }, { modelId: "/Users/private" }, { modelId: "sk-private" },
      { outputBytes: -1 }, { httpStatus: 600 }, { timeoutMs: -1 }, { stderrTail: "raw" }, { prompt: "brief" },
      { script: "model.py" }, { errorMessage: "raw" }]) {
      expect(Local3dModelFailureSchema.safeParse({ ...model, ...bad }).success).toBe(false);
      expect(Local3dFailureDetailSchema.safeParse({ ...modelDetail, ...bad }).success).toBe(false);
      expect(Local3dLastFailureRecordSchema.safeParse({ ...record, ...bad }).success).toBe(false);
    }

    // Negative cases: reject non-whitelisted fields, paths, raw tracebacks, oversized strings, bad enums
    for (const badDetail of [
      { ...validDetail, extraField: "leak" },
      { ...validDetail, rawMessage: "Traceback (most recent call last)..." },
      { ...validDetail, scriptPath: "/Users/alice/secret.py" },
      { ...validDetail, diagnosticId: "l3d_NOTHEX!!" },
      { ...validDetail, diagnosticId: "l3d_" + "a".repeat(64) },
      { ...validDetail, stage: "unknown_stage" },
      { ...validDetail, reasonCode: "AttributeError_LINE_4" },
      { ...validDetail, ruleId: "custom_unlisted_rule_with_/Users/path" },
      { ...validDetail, exceptionType: "CustomSecretException" },
      { ...validDetail, lineNumber: 0 },
      { ...validDetail, lineNumber: -5 },
      { ...validDetail, lineNumber: 1.5 },
      { ...validDetail, blenderVersion: "/Applications/Blender.app/5.3.0" },
      { ...validDetail, stageDurationsMs: { unknown_stage: 10 } },
      { ...validDetail, intakeIssues: ["arbitrary_free_text"] },
    ]) {
      expect(Local3dFailureDetailSchema.safeParse(badDetail).success).toBe(false);
    }

    // Reject unknown fields on Local3dProgressSchema, Local3dCandidateSchema, and Local3dLastFailureRecordSchema
    expect(Local3dProgressSchema.safeParse({ ...validProgress, stderr: "secret" }).success).toBe(false);
    expect(Local3dCandidateSchema.safeParse({ ...validCandidate, prompt: "secret prompt" }).success).toBe(false);
    expect(Local3dLastFailureRecordSchema.safeParse({ ...validRecord, prompt: "make a car" }).success).toBe(false);
    expect(Local3dLastFailureRecordSchema.safeParse({ ...validRecord, stdout: "raw output" }).success).toBe(false);
    expect(Local3dLastFailureRecordSchema.safeParse({ ...validRecord, appVersion: "0.2.0 /Users/secret" }).success).toBe(false);
  });
});

it("uses the slot grammar for dotted workshop slots only", () => {
  const request = { projectId: "p", sessionId: "s", idempotencyKey: "k", category: "vehicle", prompt: "build" };
  for (const schema of [StartLocal3dRequestSchema, Local3dWorkerStartSchema]) {
    expect(schema.parse({ ...request, slotContext: { slotId: "car.body" } }).slotContext?.slotId).toBe("car.body");
    for (const slotId of [".car", "car.", "car..body", "car/body", "car\\body", "car\0", "car%2ebody", "CON"]) {
      expect(schema.safeParse({ ...request, slotContext: { slotId } }).success, slotId).toBe(false);
    }
    for (const field of ["projectId", "sessionId", "idempotencyKey"]) {
      expect(schema.safeParse({ ...request, [field]: "car.body" }).success).toBe(false);
    }
  }
  expect(Local3dRootTargetSchema.shape.slotIds.parse(["car.body"])).toEqual(["car.body"]);
});

it("preserves every Unicode node up to production bounds without dropping invalid entries", () => {
  const names = ["车身", "车".repeat(200), ...Array.from({ length: 254 }, (_, i) => String(i))];
  expect(Local3dPreserveNodesSchema.parse(names)).toEqual(names);
  for (const invalid of [[...names, "extra"], ["车".repeat(201)], ["A", "B\n"], ["名", "名"], ["A", "\u0085"]]) {
    expect(Local3dPreserveNodesSchema.safeParse(invalid).success).toBe(false);
  }
});

describe("Wave 2 PR 4 schemas: slot preview, replace_slot adopt, undo, and inline dataUrl reference", () => {
  const cid = randomUUID();
  const sha = "a".repeat(64);
  const previewToken = "sp_0123456789abcdefABCDEF_-012345";
  const undoToken = "su_0123456789abcdefABCDEF_-012345";

  it("validates PrepareLocal3dSlotPreviewRequestSchema strictly", () => {
    expect(
      PrepareLocal3dSlotPreviewRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        candidateId: cid,
        slotId: "car.body",
        expectedRootGlbSha256: sha,
        sourceRev: sha,
      }).success,
    ).toBe(true);

    for (const bad of [
      { projectId: "proj-1", sessionId: "sess-1", candidateId: "bad", slotId: "car", expectedRootGlbSha256: sha },
      { projectId: "proj-1", sessionId: "sess-1", candidateId: cid, slotId: "../car", expectedRootGlbSha256: sha },
      { projectId: "proj-1", sessionId: "sess-1", candidateId: cid, slotId: "car", expectedRootGlbSha256: "short" },
      { projectId: "proj-1", sessionId: "sess-1", candidateId: cid, slotId: "car", expectedRootGlbSha256: sha, extra: 1 },
    ]) {
      expect(PrepareLocal3dSlotPreviewRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("keeps AdoptLocal3dRequestSchema backward-compatible for save_new and enforces strict replace_slot bounds", () => {
    const baseAdopt = {
      projectId: "proj-1",
      sessionId: "sess-1",
      candidateId: cid,
      expectedRevision: 2,
      expectedCasVersion: 3,
      category: "vehicle" as const,
      writeToken: "write_token_12345678",
    };

    // Legacy save_new calls (omitting disposition) stay 100% valid
    expect(AdoptLocal3dRequestSchema.safeParse(baseAdopt).success).toBe(true);
    expect(AdoptLocal3dRequestSchema.safeParse({ ...baseAdopt, saveAsNew: true, saveAsStatic: true }).success).toBe(true);
    expect(AdoptLocal3dRequestSchema.safeParse({ ...baseAdopt, disposition: "save_new" }).success).toBe(true);

    // Valid replace_slot requires slotId + opaque sp_* previewToken
    expect(
      AdoptLocal3dRequestSchema.safeParse({
        ...baseAdopt,
        disposition: "replace_slot",
        slotId: "car.body",
        previewToken,
      }).success,
    ).toBe(true);

    // Reject missing/forged tokens, M1 static downgrade in replace_slot, or previewToken on save_new
    for (const bad of [
      { ...baseAdopt, disposition: "replace_slot", slotId: "hero" },
      { ...baseAdopt, disposition: "replace_slot", previewToken },
      { ...baseAdopt, disposition: "replace_slot", slotId: "hero", previewToken: "forged_token_1234567890" },
      { ...baseAdopt, disposition: "replace_slot", slotId: "hero", previewToken, saveAsStatic: true },
      { ...baseAdopt, disposition: "replace_slot", slotId: "hero", previewToken, saveAsNew: true },
      { ...baseAdopt, disposition: "save_new", previewToken },
    ]) {
      expect(AdoptLocal3dRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates UndoLocal3dSlotReplaceRequestSchema and StartLocal3dRequestSchema dataUrl reference", () => {
    expect(
      UndoLocal3dSlotReplaceRequestSchema.safeParse({
        projectId: "proj-1",
        sessionId: "sess-1",
        undoToken,
        expectedRevision: 3,
        expectedCasVersion: 4,
        writeToken: "undo_write_token_123",
      }).success,
    ).toBe(true);

    for (const bad of [
      { projectId: "proj-1", sessionId: "sess-1", undoToken: "sp_wrong_prefix_0123456789abcdef", expectedRevision: 3, expectedCasVersion: 4, writeToken: "w12345678" },
      { projectId: "proj-1", sessionId: "sess-1", undoToken: "su_short", expectedRevision: 3, expectedCasVersion: 4, writeToken: "w12345678" },
      { projectId: "proj-1", sessionId: "sess-1", undoToken, expectedRevision: -1, expectedCasVersion: 4, writeToken: "w12345678" },
      { projectId: "proj-1", sessionId: "sess-1", undoToken, expectedRevision: 3, expectedCasVersion: 4, writeToken: "w12345678", extra: true },
    ]) {
      expect(UndoLocal3dSlotReplaceRequestSchema.safeParse(bad).success).toBe(false);
    }

    const baseStart = {
      projectId: "proj-1",
      sessionId: "sess-1",
      idempotencyKey: "k-ref",
      category: "vehicle" as const,
      prompt: "cyberpunk coupe based on reference",
    };
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...baseStart,
        referenceImage: { dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
      }).success,
    ).toBe(true);
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...baseStart,
        referenceImage: { dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
      }).success,
    ).toBe(false);
    expect(
      StartLocal3dRequestSchema.safeParse({
        ...baseStart,
        referenceImage: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", workspaceRelPath: "assets/ref.png" },
      }).success,
    ).toBe(false);
  });
});
