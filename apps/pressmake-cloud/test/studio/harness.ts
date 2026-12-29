import { expect } from "vitest";
import {
  StudioJobSchema, type CloudPublishManifest, type StudioBuild, type StudioCheck, type StudioJob,
} from "@pressmake/cloud-contract";
import { failureFixtures, studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { sha256Hex } from "../../src/auth/pkce.js";
import { createTestCloudHarness, type TestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import {
  claim, sealBuild, sealCatalogSource, type StudioContext, type StudioSource,
} from "../../src/studio/index.js";
import { digest } from "../../src/studio/core.js";

export const {owner, viewer} = failureFixtures.crossTenant;
export const portal = "https://play.bigsmart.cc";
export const hex = (n: string) => n.repeat(64);
export const encoder = new TextEncoder();

export async function harness(throughMigration?: string) {
  const h = createTestCloudHarness({...(throughMigration ? { throughMigration } : {}), envOverrides: {STUDIO_ENABLED: "1", PREVIEW_DOMAIN: "preview.example"}});
  expect(h.db.appliedMigrations.at(-1)).toBe(throughMigration ?? "0014_studio_message_milestone_index.sql");
  for (const user of [owner, viewer]) {
    const now = h.clock.now().toISOString();
    h.db.sqlite.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES (?,?,?,?,?)")
      .run(user, user, user, now, now);
    h.db.sqlite.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
      VALUES (?,?,'desktop','2099-01-01T00:00:00Z',?,?)`).run(await sha256Hex(user), user, now, now);
  }
  return h;
}

export function context(h: TestCloudHarness, ownerId = String(owner)): StudioContext {
  return {ownerId, repository: h.db, objects: h.bucket, now: h.clock.now};
}

export function api(h: TestCloudHarness, path: string, body?: unknown, user = String(owner), init?: RequestInit) {
  return h.fetch(portal + "/api/v1/studio" + path, {
    ...body === undefined ? {} : {method: "POST", body: JSON.stringify(body)}, ...init,
    headers: {authorization: "Bearer " + user, "content-type": "application/json", ...init?.headers},
  });
}

export async function data(response: Promise<Response>) {
  const r = await response;
  const text = await r.text();
  expect(r.status, text).toBe(200);
  return JSON.parse(text).data;
}

export async function queued(h: TestCloudHarness, input: unknown = studioStarts[0], user = String(owner)) {
  return StudioJobSchema.parse(await data(api(h, "/projects", input, user)));
}

export async function source(code = "export const speed = 8;", design?: object): Promise<StudioSource> {
  const contents = new Map([
    ["src/main.ts", encoder.encode(code)], ["game.lock", encoder.encode("locked")],
    ["sprite.png", Uint8Array.of(0, 1, 2, 3)], ["settings.json", encoder.encode("{}")],
  ]);
  const usages = ["code", "lock", "image", "config"] as const;
  if (design) contents.set("design-constraints.json", encoder.encode(JSON.stringify(design)));
  const files = await Promise.all([...contents].map(async ([path, bytes], i) =>
    ({path, digest: await sha256Hex(bytes), bytes: bytes.length, usage: usages[i] ?? "config"})));
  return {manifest: {schemaVersion: 1, engine: "phaser-2d", runtimeVersion: "runtime1",
    engineVersion: "engine1", dependencyLock: files[1]!.digest, files},
    async read(path) {return contents.get(path)!;}};
}

export async function template(h: TestCloudHarness, design?: object) {
  const input = studioStarts[1];
  const src = await source(undefined, design);
  await sealCatalogSource(context(h), input, src);
  const j = await queued(h, input);
  return {src, j, lease: await claim(context(h), j.jobId, "builder")};
}

export async function artifact() {
  const bytes = encoder.encode("<html><body>Sealed game</body></html>");
  const file = {path: "index.html", bytes: bytes.length, sha256Hex: await sha256Hex(bytes),
    contentType: "text/html; charset=utf-8"};
  const manifest = {schemaVersion: 1, entry: "index.html", engineId: "phaser-2d", servingProfile: "standard-static",
    files: [file], totalBytes: bytes.length} as const;
  const publish: CloudPublishManifest = {...manifest, artifactDigestHex: await digest(manifest)};
  return {publish, bytes};
}

export function tools(src: StudioSource, kind: StudioBuild["kind"]) {
  return {kind, dependencyLock: src.manifest.dependencyLock, runtimeVersion: src.manifest.runtimeVersion,
    overlayDigest: hex("1"), compilerDigest: hex("2"), publishConfigDigest: hex("3"), policyVersion: "p1"};
}

export async function sealed(h: TestCloudHarness, lease: StudioJob & {leaseOwner: string},
  src: StudioSource, kind: StudioBuild["kind"] = "formal") {
  const {publish, bytes} = await artifact();
  return sealBuild(context(h), lease, tools(src, kind), publish, async () => bytes);
}

export function check(h: TestCloudHarness, b: StudioBuild): StudioCheck {
  return {buildId: b.buildId, artifactDigest: b.artifactDigest, policyVersion: b.policyVersion,
    checkId: "trusted1", purpose: "boot", authority: "trusted_checker", deviceProfile: "desktop_pointer",
    checkerId: "checker1", challengeDigest: hex("8"), receiptDigest: hex("9"), result: "passed",
    checkedAt: h.clock.now().toISOString(), expiresAt: "2098-01-01T00:00:00.000Z"};
}
