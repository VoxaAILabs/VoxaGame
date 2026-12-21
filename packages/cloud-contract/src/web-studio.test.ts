import { expect, it } from "vitest";
import { acceptsPlayMessage, VoxaPlayEnvelopeSchema } from "@pressmake/protocol/play";
import { StudioDiagnosticReceiptSchema, StudioStartSchema } from "@pressmake/protocol/studio";
import { failureFixtures as failures, starterManifests, studioStarts, lifecycleTrace } from "./fixtures/web-studio-fixtures.js";
import {
  acceptsCloudModelRoute, buildPlayMountCsp, buildPlayPortalCsp, buildPlayResponseHeaders, buildStudioPreviewOrigin,
  buildStudioPreviewResponseHeaders, createPlayCursorSigner, ModelAdapterCapabilitiesSchema, ModelRouteRequestSchema,
  normalizeCloudOriginConfig, permitsStudioPreviewRead, PlayManifestSchema, PlayProfileSchema,
  PlayFeedPageSchema, PlayMountConfigSchema, PlayObservationBatchSchema,
  SourceManifestSchema, StudioCheckSchema, StudioPreviewGrantSchema, StudioBuildSchema, StudioForkRequestSchema,
  StudioForkResponseSchema, StudioAccountSchema, StudioJobSchema, StudioLedgerEntrySchema, StudioOperationSchema,
  StudioProjectSchema, StudioRevisionSchema, parseCreatePath, validateEditableTitle, MessageMetaSchema,
  PublishSchema, EnvelopeSchema, DiagnosticSchema, CheckResultSchema, MeSchema, PatchSchema,
} from "./index.js";

const digest = "a".repeat(64);
const portal = "https://play.bigsmart.cc";
it("pins each ancestor and isolates random private hosts from credential-bearing origins", () => {
  const origins = normalizeCloudOriginConfig();
  expect(buildPlayPortalCsp().split("; ")).toContain("frame-src " + portal + "/play/mount/");
  const id = starterManifests[0].releaseId;
  const csp = buildPlayMountCsp(id);
  expect(csp.split("; ")).toContain("frame-src https://g-" + id + ".bigsmart.cc");
  expect(csp).toContain("frame-ancestors 'self'");
  expect(csp).not.toContain("*");
  expect(buildPlayResponseHeaders(origins, id)["x-frame-options"]).toBe("SAMEORIGIN");
  expect(buildPlayResponseHeaders(origins)["x-frame-options"]).toBe("DENY");
  expect(() => buildPlayMountCsp(id + ".evil")).toThrow();
  expect(() => buildStudioPreviewOrigin("a".repeat(32), "preview.bigsmart.cc")).toThrow();
  expect(() => buildStudioPreviewOrigin("short", "preview.example")).toThrow();
  const headers = buildStudioPreviewResponseHeaders(origins, "text/html");
  expect(headers["content-security-policy"]).toContain("frame-ancestors " + portal);
  expect(headers["content-security-policy"]).not.toContain("pressmake:");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["set-cookie"]).toBeUndefined();
});
it("requires explicit shared-site opt-in and reserves the portal and sandbox host spaces", () => {
  const hex = "a".repeat(32);
  const domain = "bigsmart.cc";
  const options = { allowSameSite: true, hostPrefix: "px7m4k" };
  const host = "px7m4k-" + hex + "." + domain;
  for (const shared of [domain, "preview.bigsmart.cc"]) {
    expect(() => buildStudioPreviewOrigin(hex, shared)).toThrow();
    expect(() => buildStudioPreviewOrigin(hex, shared, undefined, { ...options, allowSameSite: false })).toThrow();
  }
  expect(buildStudioPreviewOrigin(hex, domain, undefined, options)).toBe("https://" + host);
  expect(StudioPreviewGrantSchema.parse({ ...failures.expiredPreview.grant, host }).host).toBe(host);
  expect(buildStudioPreviewOrigin(hex, "preview.example")).toBe("https://d-" + hex + ".preview.example");
  expect(() => buildStudioPreviewOrigin(hex, "sub.bigsmart.cc", undefined, options)).toThrow();
  expect(() => buildStudioPreviewOrigin(hex, "sub.bigsmart.cc", {
    sandboxHostPattern: "g-{releaseId}.sub.bigsmart.cc",
  }, options)).toThrow();
  expect(() => buildStudioPreviewOrigin(hex, domain, { portalOrigin: "https://" + host }, options)).toThrow();
  expect(() => buildStudioPreviewOrigin(hex, domain, {
    sandboxHostPattern: "px7m4k-{releaseId}.bigsmart.cc",
  }, options)).toThrow();
  for (const hostPrefix of ["g", "play", "api", "www", "admin", "", "1abc", "a-b", "abc.", "ABC", "a".repeat(13)]) {
    expect(() => buildStudioPreviewOrigin(hex, domain, undefined, { ...options, hostPrefix })).toThrow();
  }
  expect(() => buildStudioPreviewOrigin(hex, ("a".repeat(60) + ".").repeat(4) + "cc", undefined, options)).toThrow();
});
it("requires a live grant for the exact tenant, mount, origin and object", () => {
  const { grant, now } = failures.expiredPreview;
  StudioPreviewGrantSchema.parse(grant);
  expect(buildStudioPreviewOrigin("f".repeat(32), "preview.example")).toBe("https://" + grant.host);
  const before = new Date(Date.parse(grant.expiresAt) - 1);
  expect(permitsStudioPreviewRead(grant, grant, "HEAD", before)).toBe(true);
  expect(permitsStudioPreviewRead(grant, grant, "GET", new Date(now))).toBe(false);
  expect(permitsStudioPreviewRead({ ...grant, revokedAt: before.toISOString() }, grant, "GET", before)).toBe(false);
  expect(permitsStudioPreviewRead(grant, grant, "PUT", before)).toBe(false);
  for (const field of ["host", "mountId", "generation", "userId", "capabilityHash", "parentOrigin", "projectId", "buildId"]) {
    expect(permitsStudioPreviewRead(grant, { ...grant, [field]: "other" }, "GET", before)).toBe(false);
  }
});
it("uses a shared start shape and rejects unsafe source paths, aliases and chunk ambiguity", () => {
  for (const start of studioStarts) expect(StudioStartSchema.parse(start)).toEqual(start);
  expect(StudioStartSchema.safeParse({ ...studioStarts[2], casPath: "private" }).success).toBe(false);
  const file = { path: "src/main.ts", digest, usage: "code", bytes: 4,
    chunks: [0, 1].map(index => ({ index, digest, bytes: 2 })) };
  const input = { schemaVersion: 1, engine: "phaser-2d", engineVersion: "1", runtimeVersion: "2", dependencyLock: digest };
  const valid = (...files: unknown[]) => SourceManifestSchema.safeParse({ ...input, files }).success;
  expect(valid(file)).toBe(true);
  for (const path of ["../key", "a/%2e%2e", "a\\b", "/etc/key", ".env", "src/MAIN.ts", "src"]) {
    expect(valid(file, { ...file, path })).toBe(false);
  }
  expect(valid({ ...file, chunks: file.chunks.toReversed() })).toBe(false);
  expect(valid({ ...file, bytes: 5 })).toBe(false);
});
it("uses measured release files, detached hashes, public-only provenance and replayable traces", () => {
  expect(starterManifests.map(m => m.files.length)).toEqual([22, 3, 10]);
  for (const m of starterManifests) {
    expect(PlayManifestSchema.parse(m)).toEqual(m);
    for (const message of lifecycleTrace(m)) expect(VoxaPlayEnvelopeSchema.parse(message)).toEqual(message);
    for (const patch of [{ manifestDigest: digest }, { remix: { ...m.remix, privatePath: "tenant/x/cas/y" } },
      { remix: { ...m.remix, attribution: "tenant/x/cas/y" } }, { entry: "absent.html" }, { files: [...m.files, m.files[0]] }, { files: [{ ...m.files[0], path: "../escape" }] }]) {
      expect(PlayManifestSchema.safeParse({ ...m, ...patch }).success).toBe(false);
    }
  }
});
it("rejects old generations on return or termination and incomplete device evidence", () => {
  expect(Object.keys(failures)).toHaveLength(12);
  const { current, message } = failures.lateCallback;
  expect(acceptsPlayMessage(message, current, 0)).toBe(false);
  const { restoredGeneration, releaseId } = failures.webViewTermination;
  const identity = { ...current, releaseId, mountId: message.mountId, generation: restoredGeneration };
  expect(acceptsPlayMessage(message, identity, 0)).toBe(false);
  expect(PlayMountConfigSchema.safeParse({ identity, challenge: "z".repeat(32),
    contractVersion: 1, muted: true, inputOwner: false }).success).toBe(true);
  for (const receipt of [failures.fakeAnimation, failures.missingCapture, failures.blockedTouch, failures.hiddenAudio]) {
    expect(StudioDiagnosticReceiptSchema.safeParse(receipt).success).toBe(false);
    expect(StudioCheckSchema.safeParse(receipt).success).toBe(false);
  }
  const { schemaVersion, projectId, entry, engine, runtimeVersion, splash, files, ...profile } = failures.landscapeTrap.manifest;
  const candidate = { ...profile, manifestDigest: digest, deviceProfile: "touch_landscape",
    transferTier: "fast", checkId: "check1", eligibility: "eligible", sortKey: 1 };
  expect(PlayProfileSchema.safeParse(candidate).success).toBe(true);
  expect(PlayProfileSchema.safeParse({ ...candidate, deviceProfile: failures.landscapeTrap.deviceProfile }).success).toBe(false);
});
it("authenticates opaque cursors, binds the presentation and deduplicates cards", async () => {
  const signer = await createPlayCursorSigner(crypto.getRandomValues(new Uint8Array(32)));
  const binding = { contractVersion: 1, deviceProfile: "touch_portrait", filterHash: digest,
    sessionHash: digest, batchId: "batch" } as const;
  const claims = { ...binding, expiresAt: "2026-12-20T00:00:00Z", lastScanned: 3 };
  const now = new Date(Date.parse(claims.expiresAt) - 1);
  const token = await signer.sign(claims);
  expect(await signer.verify(token, binding, now)).toEqual(claims);
  expect(await signer.verify(token, binding, new Date(claims.expiresAt))).toBeNull();
  expect(await signer.verify(token, { ...binding, sessionHash: "b".repeat(64) }, now)).toBeNull();
  expect(await signer.verify((token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")) as typeof token, binding, now)).toBeNull();
  const presentation = { releaseId: starterManifests[0].releaseId, projectIdentity: "p", candidateId: "c", ticket: token };
  const card = { ...presentation, title: "Dash", artifactDigest: digest, manifestDigest: digest, entry: "index.html",
    deviceProfile: binding.deviceProfile, poster: "webp", remix: starterManifests[0].remix };
  const page = { batchId: "batch", catalogRevision: 2, nextCursor: token, cards: [card] };
  expect(PlayFeedPageSchema.parse(page)).toEqual(page);
  expect(PlayFeedPageSchema.safeParse({ ...page, cards: [card, card] }).success).toBe(false);
  const sample = { ...presentation, seen: true, seq: 1, activeMs: 5, replayCount: 0, completed: false };
  expect(PlayObservationBatchSchema.safeParse({ batchId: "batch", sessionId: "s", observations: [sample] }).success).toBe(true);
});
it("pins the requested model, effort, permissions, spend and operation across attempts", () => {
  const route = { provider: "codex", model: "requested", effort: "xhigh", requestDigest: digest, estimate: 3,
    operationId: failures.doubleCharge.operationId } as const;
  const request = ModelRouteRequestSchema.parse({ operationId: route.operationId, requestDigest: digest, projectId: "p", jobId: "j", permittedProviders: ["codex", "claude"],
    choice: { mode: "explicit", provider: "codex", model: "requested", effort: "xhigh" }, required: ["tools"],
    contextTokens: 128, allowExternalAssets: false, billingUnit: "credits", budget: 5 });
  const adapter = ModelAdapterCapabilitiesSchema.parse({ provider: "codex", model: "requested", efforts: ["high", "xhigh"],
    channel: "cloud_api", capabilities: ["tools"], contextTokens: 1024, billingUnit: "credits", requiresReferenceImage: false });
  expect(acceptsCloudModelRoute(request, adapter, route)).toBe(true);
  expect(acceptsCloudModelRoute(request, adapter, { ...route, effort: "high" })).toBe(false);
  expect(acceptsCloudModelRoute(request, adapter, { ...route, estimate: 10 })).toBe(false);
  expect(acceptsCloudModelRoute(request, { ...adapter, requiresReferenceImage: true }, route)).toBe(false);
  const other = { ...adapter, provider: "claude" as const };
  const next = { ...route, provider: other.provider };
  expect(acceptsCloudModelRoute(request, other, next)).toBe(false);
  const auto = ModelRouteRequestSchema.parse({ ...request,
    choice: { mode: "auto", allowedProviders: ["codex", "claude"], effort: "xhigh" } });
  expect(acceptsCloudModelRoute(auto, other, next)).toBe(true);
  expect(acceptsCloudModelRoute(auto, other, next, route)).toBe(false);
});

it("binds all entry commands to the same revision and build model", () => {
  const now = "2026-12-20T00:00:00Z";
  for (const entry of studioStarts) {
    const source = entry.kind === "remix"
      ? { releaseId: entry.releaseId, manifestDigest: entry.expectedManifestDigest, licenseVersion: "1" } : null;
    const project = StudioProjectSchema.parse({
      projectId: "draft", ownerId: "owner", engine: "phaser-2d", currentRevision: 1, bestRevision: 1,
      revisionCount: 1, writerJobId: null, generation: 1, source, createdAt: now, updatedAt: now,
    });
    const job = StudioJobSchema.parse({
      jobId: "job", projectId: project.projectId, userId: project.ownerId, commandId: entry.commandId, payloadDigest: digest,
      baseRevision: 0, kind: "author", stage: "done", status: "succeeded", leaseOwner: null, leaseExpiresAt: null,
      generation: 1, checkpointDigest: digest, cancelledAt: null, claimableAt: now, lastSeq: 3,
    });
    const revision = StudioRevisionSchema.parse({
      projectId: job.projectId, revision: 1, parentRevision: null, jobId: job.jobId, briefDigest: digest,
      constraintsDigest: digest, sourceManifestDigest: digest, assetManifestDigest: digest, configDigest: digest, createdAt: now,
    });
    const build = StudioBuildSchema.parse({
      projectId: project.projectId, buildId: "build", revision: revision.revision, sourceManifestDigest: revision.sourceManifestDigest,
      compilerDigest: digest, dependencyLock: digest, runtimeVersion: "v1", overlayDigest: digest,
      publishConfigDigest: digest, policyVersion: "v1", artifactDigest: starterManifests[0].artifactDigest,
      kind: "formal", status: "verified",
    });
    expect(build.artifactDigest).not.toBe(revision.sourceManifestDigest);
    if (source) {
      const fork = StudioForkRequestSchema.parse({ commandId: entry.commandId, releaseId: source.releaseId,
        expectedManifestDigest: source.manifestDigest });
      expect(StudioForkResponseSchema.parse({ projectId: project.projectId, revision: 1,
        sourceReleaseId: fork.releaseId, sourceManifestDigest: fork.expectedManifestDigest }).sourceManifestDigest)
        .toBe(revision.sourceManifestDigest);
    }
  }
});
it("preserves the reservation while usage is unknown and requires a settlement receipt", () => {
  const account = StudioAccountSchema.parse({ accountId: "acct", tenantId: "owner",
    unit: "credits", available: 42, reserved: 2, version: 1 });
  const operation = StudioOperationSchema.parse({
    operationId: "op1", accountId: account.accountId, jobId: "job", provider: "gemini", model: "selected", effort: "high",
    requestDigest: digest, externalJobId: null, reserved: account.reserved, actual: null, receiptDigest: null, status: "reconciling",
  });
  expect(StudioOperationSchema.safeParse({ ...operation, status: "settled" }).success).toBe(false);
  expect(StudioLedgerEntrySchema.parse({ eventKey: "reserve1", operationId: operation.operationId,
    accountId: operation.accountId, kind: "reserve", availableDelta: -2, reservedDelta: 2,
    createdAt: "2026-12-20T00:00:00Z" }).reservedDelta).toBe(account.reserved);
});

it("shares exactly the create and private mount paths with the client", () => {
  expect(parseCreatePath("/create")).toEqual({kind: "create"});
  expect(parseCreatePath("/create/project_12-3")).toEqual({kind: "project", projectId: "project_12-3"});
  expect(parseCreatePath("/create/preview/mount_1/2")).toEqual({kind: "preview", mountId: "mount_1", generation: 2});
  for (const suffix of ["/", "/preview", "/preview/mount_1", "/preview/a/0", "/preview/a/01", "/preview/a/1/",
    "/preview/a/9007199254740992", "/a/b", "/a%2Fb", "/a%5Cb", "/a\u0000b", "/../", "/a?b", "/%70review"])
    expect(parseCreatePath("/create" + suffix)).toBeNull();
});

it("checks editable titles and rejects untrusted workspace fields", () => {
  expect(validateEditableTitle("  Game  ")).toEqual({ok: true, title: "Game"});
  expect(validateEditableTitle("x".repeat(80)).ok).toBe(true);
  for (const title of [" ", "x".repeat(81), "a\nb", "a\x7fb", "a\ud800", "ghp_" + "A".repeat(36)])
    expect(validateEditableTitle(title).ok, title).toBe(false);
  expect(PatchSchema.safeParse({op: "opened", ownerId: "user1"}).success).toBe(false);
  const publish = {revision: 1, commandId: "pub", title: "Game", ifMetadataVersion: 0, expectedLatestReleaseId: null};
  expect(PublishSchema.parse(publish)).toEqual(publish);
  expect(PublishSchema.safeParse({...publish, checkId: "spoof"}).success).toBe(false);
  expect(EnvelopeSchema(MeSchema).safeParse({ok: true,
    data: {authenticated: false, balances: [], user: null, loginUrl: "//bad.example"}}).success).toBe(false);
  for (const extra of [{v: 2}, {raw: "log"}, {args: {url: "https://host"}}, {files: [{path: "../x", op: "add"}]},
    {files: Array(13).fill({path: "src/game.ts", op: "edit"})}, {error: {code: "BAD", repairable: false, token: true}}])
    expect(MessageMetaSchema.safeParse({v: 1, ...extra}).success).toBe(false);
  const issue = {file: "src/main.ts", line: 1, col: 1, code: "TS2339", message: "Unknown property."};
  expect(DiagnosticSchema.safeParse({kind: "tsc", diagnostics: [issue]}).success).toBe(true);
  for (const change of [{line: 0}, {file: "../x.ts"}, {message: "https://secret"}, {stack: "hidden"}])
    expect(DiagnosticSchema.safeParse({kind: "tsc", diagnostics: [{...issue, ...change}]}).success).toBe(false);
  expect(CheckResultSchema.safeParse({purpose: "boot", profile: "desktop_pointer",
    result: "failed", reason: "private log"}).success).toBe(false);
});
