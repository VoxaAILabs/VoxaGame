import { mkdtemp, readFile, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import type { ValidationIssue } from "@pressmake/protocol";
import { digest } from "../../src/author/index.js";
import { officialFailure, verifyDiagnostics } from "../../src/build/diagnostics.js";
import { compile, verifyBundle } from "../../src/build/isolated.js";
import type { OfficialBuildReceipt } from "../../src/build/types.js";
import { scaffoldOfficial } from "../../src/catalog.js";
import { scaffold, signal } from "../author/support.js";

const { manifest: source } = scaffold();
const request = { jobId: "job1", manifestDigest: digest(source), toolchainDigest: digest("tools") };
const context = { source, request };
const receipt: OfficialBuildReceipt = {
  jobId: request.jobId, projectId: "project", revision: 2, buildId: "build1", engine: source.engine,
  sourceManifestDigest: request.manifestDigest, compilerDigest: request.toolchainDigest,
  dependencyLock: source.dependencyLock, runtimeVersion: source.runtimeVersion, overlayDigest: digest(""),
  publishConfigDigest: digest("standard-static"), policyVersion: "v1", durationMs: 1, issuedAt: "2026-01-01",
  kind: "official", official: true, studioBuildKind: "formal", semanticCheck: "failed", status: "rejected",
  artifactDigest: null, remountRequired: false, diagnostics: [], warnings: [],
};
const ts = {
  severity: "error", file: "/input/source/src/main.ts", line: 8, code: "TYPECHECK_ERROR",
  message: "TS2339 (col 17): Property 'speed' does not exist on type 'Player'.",
} as const;
const bundle = { severity: "error", file: "src/main.ts", line: 4, column: 2,
  code: "BUNDLE_ERROR", message: 'Unexpected ";"' } as const;
function reject(issues: ValidationIssue[], changes: Partial<OfficialBuildReceipt> = {}) {
  return officialFailure({ ...receipt, diagnostics: [{ code: "VALIDATION_ERROR", message: "private", retryable: false, issues }],
    ...changes }, context);
}

it("requires a formal rejected receipt and refuses the entire batch for unrelated or unlocatable errors", () => {
  const generic = { code: "OFFICIAL_BUILD_FAILED" };
  for (const changes of [{ semanticCheck: "passed" }, { status: "verified" }, { jobId: "other" },
    { compilerDigest: digest("other") }, { artifactDigest: digest("bad") }] as const) {
    expect(reject([ts], changes)).toEqual(generic);
  }
  for (const invalid of [
    { ...bundle, code: "SECURITY_ERROR" }, { ...bundle, code: "OTHER" },
    { ...ts, message: "TS2352: no column" }, { ...ts, message: "TS2339 (col 0): test" },
    { ...bundle, column: undefined }, { ...bundle, column: Number.MAX_SAFE_INTEGER + 1 },
    { ...bundle, message: "Disallowed package import" }, { ...bundle, message: "plugin failure" },
    { ...ts, line: 0 }, { ...ts, file: "studio.lock" }, { ...ts, file: "src/config.json" },
    ...["../src/main.ts", "src\\main.ts", "/input/src/main.ts", "/tmp/src/main.ts", "src/main.ts\n",
      "/input/source/../src/main.ts", "node_modules/pkg/index.ts", "src/missing.ts"].map(file => ({ ...ts, file })),
  ]) expect(reject([ts, invalid])).toEqual(generic);
  expect(reject([{ ...ts, severity: "warning" }])).toEqual(generic);
  expect(reject([ts], { diagnostics: [{ code: "LOCK_MISMATCH", message: "private", retryable: false }] }))
    .toEqual({ code: "LOCK_MISMATCH" });
});

it("keeps one compiler kind, deduplicates and sorts, using the adapter's one-based esbuild position", () => {
  const result = reject([ts, bundle, ts, { ...ts, line: 2, message: "TS2352 (col 3): Conversion of type 'number'." }]);
  expect(result).toMatchObject({ ...request, code: "BUILD_DIAGNOSTICS", detail: { kind: "tsc", diagnostics: [
    { file: "src/main.ts", line: 2, col: 3, code: "TS2352" },
    { file: "src/main.ts", line: 8, col: 17, code: "TS2339", message: "Property 'speed' does not exist on type 'Player'." },
  ] } });
  expect(reject([bundle, { ...bundle, file: "pressmake-immutable-src:/input/source/src/main.ts" }]))
    .toMatchObject({ detail: { kind: "esbuild", diagnostics: [
      { file: bundle.file, line: 4, col: 2, code: "BUNDLE_ERROR", message: bundle.message },
    ] } });
  expect(() => verifyDiagnostics(result, { ...context, pinned: ["src/main.ts"] })).toThrow("INVALID_OUTPUT");
});

it("redacts compiler strings and bounds the actual JSON encoding including escaping and UTF-8", () => {
  const leaked = ["\x1b[31mProperty foo\x1b[0m /home/alice/private.ts C:\\secret\\source.ts",
    "Cannot read https://example.org/a?key=private query?code=sensitive\nat stack",
    "sk-proj-" + "a".repeat(30), "Property " + "b".repeat(100), "Bearer sensitive",
    "token=private", "Unexpected text\nconst sourceSnippet = 123;"];
  const report = reject(leaked.map((value, index) => ({ ...ts, line: index + 1, message: "TS2339 (col 4): " + value })));
  expect(report.code).toBe("BUILD_DIAGNOSTICS");
  expect(JSON.stringify(report)).not.toMatch(/alice|example|private|secret|sensitive|stack|sourceSnippet|sk-proj|bbbbbb|001b/);
  for (const input of ["é🚗".repeat(120), '"'.repeat(500), "small"]) {
    const result = reject(Array.from({ length: 32 }, (_, index) =>
      ({ ...ts, line: 32 - index, message: "TS2352 (col 5): " + input })));
    if (result.code !== "BUILD_DIAGNOSTICS") throw Error("Missing diagnostics");
    const items = result.detail.diagnostics;
    expect(items[0]!.line).toBe(1);
    expect(items.length).toBeLessThanOrEqual(8);
    if (input.startsWith('"')) expect(items.length).toBeLessThan(8);
    if (input === "small") expect(items.length).toBe(8);
    for (const item of items) {
      expect(item.message).not.toContain("\uFFFD");
      expect(Buffer.byteLength(item.message)).toBeLessThanOrEqual(320);
    }
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096);
    expect(verifyDiagnostics(result, context).envelope).toEqual(result);
  }
});

it("rejects a source symlink even when its target matches the manifest digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "source-link-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "target"), "export const jump = 1;");
    await symlink(join(root, "target"), join(root, "src/main.ts"));
    await expect(compile({ ...context, projectId: "project", revision: 1, policyVersion: "v1" },
      root, join(root, "out"), signal)).rejects.toThrow("INVALID_SOURCE");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("collects real Three TypeScript errors then verifies the exact successful bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "diagnostics-"));
  try {
    const input = join(root, "input");
    const good = await scaffoldOfficial("blank-three-3d", input);
    const bad = structuredClone(good);
    const main = bad.files.find(item => item.path === "src/main.ts")!;
    const path = join(input, main.path);
    const original = await readFile(path);
    const broken = Buffer.concat([original, Buffer.from("\n({ hp: 1 }).speed;\n5 as string;\n")]);
    await writeFile(path, broken);
    main.digest = sha256Hex(broken);
    main.bytes = broken.length;
    const work = (source: typeof bad) => ({ source, request: { ...request, manifestDigest: digest(source) },
      projectId: "project", revision: 1, policyVersion: "v1" });
    await expect(compile(work(bad), input, join(root, "bad"), signal)).rejects.toMatchObject({
      detail: { kind: "tsc", diagnostics: [
        { code: "TS2339", file: main.path, col: 13 }, { code: "TS2352", file: main.path, col: 1 },
      ] },
    });
    await writeFile(path, original);
    const built = await compile(work(good), input, join(root, "good"), signal);
    expect(verifyBundle(work(good), built)).toEqual(built);
    for (const raw of [{ ...built, extra: 1 }, { ...built, tools: { ...built.tools, kind: "preview" } },
      { ...built, play: { ...built.play, releaseId: "otherrelease123" } }]) {
      expect(() => verifyBundle(work(good), raw)).toThrow("INVALID_OUTPUT");
    }
    expect(() => verifyBundle(work(bad), built)).toThrow("INVALID_OUTPUT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
