import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BlenderSourceProvenanceSchema,
  Local3dWorkerStartSchema,
  ReadLocal3dOriginalRequestSchema,
  ResolveModelSourceRequestSchema,
  StartLocal3dRequestSchema,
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
});
