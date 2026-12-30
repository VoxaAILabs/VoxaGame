import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  PlatformExportRequestSchema, PlatformExportResultSchema, PlatformIssueSchema, PublishTargetSchema,
  canonicalJson, platformConfigHash, platformPlanId, type PlatformPlanBinding,
} from "./index.js";

const request = {
  kind: "platform-v1", action: "inspect", projectId: "game", projectSessionId: "session",
  revision: 1, casVersion: 0, artifactDigestHex: "a".repeat(64), target: "taptap-h5", config: {},
} as const;

it("requires the explicit namespace, exact operations and a worker grant only for export", () => {
  expect(PublishTargetSchema.options).toEqual(["taptap-h5", "wechat-minigame", "douyin-minigame"]);
  for (const target of PublishTargetSchema.options) PlatformExportRequestSchema.parse({ ...request, target });
  for (const fields of [
    { kind: undefined }, { target: "itch" }, { action: "upload" }, { action: "export" },
    { casVersion: -1 }, { artifactDigestHex: "ABC" }, { config: { secret: "secret" } },
    { authorizedExportRoot: "/tmp" }, { config: { domains: ["https://user:pw@domain"] } },
  ]) expect(PlatformExportRequestSchema.safeParse({ ...request, ...fields }).success).toBe(false);
  PlatformExportRequestSchema.parse({ ...request, action: "export", planId: "b".repeat(64), authorizedExportRoot: "/tmp" });
});

it("keeps errors structured and excludes paths and freeform diagnostics", () => {
  const result = { kind: request.kind, ok: false, code: "STALE_TARGET", issues: [] };
  PlatformExportResultSchema.parse(result);
  expect(PlatformExportResultSchema.safeParse({ ...result, message: "oops" }).success).toBe(false);
  const issue = { severity: "error", code: "MISSING", blocks: ["export"], fixKey: "check.entry" };
  PlatformIssueSchema.parse(issue);
  expect(PlatformIssueSchema.safeParse({ ...issue, relativePath: "../game" }).success).toBe(false);
});

it("hashes canonical JSON across runtimes and binds every target dimension", async () => {
  const config = { title: "Test", orientation: "portrait", domains: ["https://example.org"] } as const;
  const configHash = await platformConfigHash({ ...config, domains: [...config.domains] });
  expect(configHash).toBe(await platformConfigHash({ domains: [...config.domains], title: "Test", orientation: "portrait" }));
  expect(configHash).toBe(createHash("sha256").update(canonicalJson(config)).digest("hex"));
  const { kind, action: _action, config: _config, ...fields } = request;
  const binding: PlatformPlanBinding = {
    ...fields, adapterVersion: "1", policyVersion: "1", filesHash: "b".repeat(64), configHash,
  };
  const id = await platformPlanId(binding);
  expect(id).toBe(createHash("sha256").update(canonicalJson({ kind, ...binding })).digest("hex"));
  for (const change of [
    { projectId: "other" }, { projectSessionId: "other" }, { revision: 2 }, { casVersion: 1 },
    { artifactDigestHex: "0".repeat(64) }, { target: "wechat-minigame" as const }, { adapterVersion: "2" },
    { policyVersion: "2" }, { filesHash: "c".repeat(64) }, { configHash: await platformConfigHash({}) },
  ]) expect(await platformPlanId({ ...binding, ...change })).not.toBe(id);
});
