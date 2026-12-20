import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { CompilationReceiptCache } from "../../session/compilation-receipt-cache.js";
import { DesignConstraintsSchema, formatCreatorJsonFileSchemaHint } from "@pressmake/protocol";
import {
  buildCandidateInspectionOp,
  formatCandidateValidationErrors,
  formatCandidateValidationFailure,
  handlePlaySessionActionOp,
} from "./candidate-build.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

it.each(["frames", "screenshotDataUrls"])("keeps landscape action samples and partial failures via %s", async transport => {
  const screenshotDataUrls = ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="];
  const frameMetadata = [40, 90].map(timestampMs => ({
    sourceWidth: 844, sourceHeight: 390, cssWidth: 844, cssHeight: 390, dpr: 1, timestampMs,
  }));
  const samples = [{ frameIndex: 0, captureCrossedRelease: false }, { frameIndex: 1, captureCrossedRelease: true }];
  const host = {
    requireProject: () => ({}), assertNotClosing() {},
    getOrCreatePlaySessionManager: async () => ({
      act: async () => ({
        sessionId: "local", viewport: "mobile-landscape", snapshot: { phase: "playing", tick: 8 },
        interactiveElements: [], pageErrors: [], consoleErrors: [],
        ...(transport === "frames" ? { frames: screenshotDataUrls.map(dataUrl => ({ dataUrl })) } : { screenshotDataUrls }),
        frameMetadata,
        actionResults: [{ index: 0, type: "click", ok: false, error: "disabled label" }, { index: 1, type: "wait", ok: true, samples }],
      }),
    }),
  } as unknown as StudioHostOpsContext;
  const result = await handlePlaySessionActionOp(host, { action: "act", sessionId: "local", actions: [
    { type: "click", label: "undo" }, { type: "wait", ms: 50 },
  ] });
  expect(result).toMatchObject({
    ok: false, viewport: "mobile-landscape", failedStep: { index: 0, error: "disabled label" },
    screenshotDataUrls, frameMetadata,
    actionResults: [{ ok: false }, { ok: true, samples }],
    affectedState: { phase: "playing", tick: 8, subsequentSteps: 1 }, errorMessage: expect.stringContaining("disabled label"),
  });
  expect(result).not.toHaveProperty("promotable");
  expect(result).not.toHaveProperty("evidence");
});

it("separates the author revision from the prepared build and rejects a mismatched build receipt", async () => {
  const dir = await makeTempDir("pm-prepared-source-");
  const workspace = path.join(dir, "source");
  const store = new LocalCasStore(path.join(dir, "cas"));
  const engine = new Phaser2DEngineAdapter();
  await engine.scaffold(workspace, "blank", "Snapshot");
  const original = await store.computeSourceDigest(workspace);
  let prepared = "";
  const inspect = (name: string) => buildCandidateInspectionOp({ store, engine }, workspace,
    path.join(dir, name), undefined, async copy => {
      await writeFile(path.join(copy, "src", "note.txt"), Buffer.from([0, 255, 1]));
      prepared = await store.computeSourceDigest(copy);
    });
  const result = await inspect("valid");
  expect(prepared).not.toBe(original);
  expect(result).toMatchObject({ candidateSourceDigest: original, preparedSourceDigest: prepared,
    artifact: { builtFromSourceRev: prepared } });
  expect(await store.computeSourceDigest(workspace)).toBe(original);
  const build = engine.build.bind(engine);
  engine.build = async (...args) => ({ ...await build(...args), builtFromSourceRev: original });
  await expect(inspect("invalid")).rejects.toThrow(/source/i);
});

it.each(["phaser", "three"])("retains compiler locations from %s without exposing staging roots", async name => {
  const dir = await makeTempDir("pm-compile-location-");
  const workspace = path.join(dir, "source");
  const store = new LocalCasStore(path.join(dir, "cas"));
  const engine = name === "three" ? new Three3DEngineAdapter() : new Phaser2DEngineAdapter();
  await engine.scaffold(workspace, "blank", "Broken");
  const code = "const PULSE_COMPILE_MARK = ;";
  await writeFile(path.join(workspace, "src/main.ts"), "\n\n" + code);
  const cache = new CompilationReceiptCache();
  try {
    for (const cached of [true, false]) {
      const result = await buildCandidateInspectionOp({ store, engine }, workspace, path.join(dir, String(cached)),
        undefined, undefined, cached ? cache : undefined);
      if (!("errors" in result)) throw new Error("Invalid source built");
      expect(result.errors).toContain('BUNDLE_ERROR (src/main.ts:3:' + code.length + '): Unexpected ";"');
      expect(result.errors.join(" ")).not.toMatch(/pressmake-immutable-src|pm-compile|source-|\bprivate\//);
    }
  } finally {
    await cache.dispose();
  }
});

it("does not infer paths from unknown snapshots or remove source syntax", () => {
  const source = path.resolve("known");
  const message = 'Unexpected ";" in x?.a ?? (y / z)';
  const format = (file: string, root?: string) => formatCandidateValidationErrors([{
    severity: "error", code: "BUNDLE_ERROR", file, line: 3, column: 2, message,
  }], root);
  const trusted = "pressmake-immutable-src:" + path.join(source, "src/main.ts");
  expect(format(trusted, source)).toEqual(["BUNDLE_ERROR (src/main.ts:3:2): " + message]);
  expect(format(trusted)).toEqual(["BUNDLE_ERROR: " + message]);
  for (const unsafe of [source + "-other/src/main.ts", source + "/../src/main.ts", "C:\\private\\src\\main.ts",
    "pressmake-immutable-src:/tmp/unowned/src/main.ts", "file:///tmp/unowned/src/main.ts", "../src/main.ts"]) {
    expect(format(unsafe, source)).toEqual(["BUNDLE_ERROR: " + message]);
  }
});

describe("candidate-build SCHEMA_INVALID minimal JSON schema hints", () => {
  it("attaches protocol and minimal valid JSON schema hints for config.json, design-constraints.json, and assets.manifest.json", () => {
    const secretMarker = "SECRET_USER_INPUT_SHOULD_NOT_ECHO";
    const errors = formatCandidateValidationErrors([
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/config.json",
        message: `specs.0.category: Invalid enum value`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "design-constraints.json",
        message: `experienceProbe.metric.equals: Required`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "design-constraints.json",
        message: `visualDirection.palette: Array must contain at least 2 element(s)`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/assets.manifest.json",
        message: `slots.0.kind: Expected one of sprite, audio`,
      },
    ]);

    const joined = errors.join("\n");
    expect(joined).toContain("SCHEMA_INVALID (src/config.json)");
    expect(joined).toContain('Schema hint (src/config.json):');
    expect(joined).toContain('"schemaVersion":1,"specs":[');
    expect(joined).toContain('"values":{"moveSpeed":240}');

    const expectedProbeHint = formatCreatorJsonFileSchemaHint("design-constraints.json", ["experienceProbe", "metric", "equals"])!;
    expect(joined).toContain(`Schema hint (design-constraints.json): ${expectedProbeHint}`);
    expect(joined).toContain("Preserve the existing palette");
    expect(joined).not.toMatch(/#[\da-f]{6}|palette\[>=2\]/i);
    const designHint = errors.find(line => line.includes("Preserve the existing palette"))!;
    if (DesignConstraintsSchema.safeParse({
      schemaVersion: 1, gameTitle: "Game", engineId: "phaser-2d", coreFantasy: "Find", coreLoop: "Search",
      keyChoices: ["Direction"], lockedRules: [],
      visualDirection: { palette: [], camera: "Fixed", readabilityHierarchy: ["Player"], uiSafeZones: "Edges" },
      audioDirection: { mood: "Calm", eventCues: [] },
    }).success) {
      const example = DesignConstraintsSchema.parse(JSON.parse(designHint.split("Minimal valid JSON: ")[1]!));
      expect(example.visualDirection.palette).toEqual([]);
    } else {
      expect(designHint).not.toContain("Minimal valid JSON:");
    }

    const expectedManifestHint = formatCreatorJsonFileSchemaHint("src/assets.manifest.json", ["slots", 0, "kind"])!;
    expect(joined).toContain(`Schema hint (src/assets.manifest.json): ${expectedManifestHint}`);
    expect(joined).not.toContain(secretMarker);
  });

  it("does not duplicate schema hints already embedded by engine adapters", () => {
    for (const palette of [[], ["#123456", "#facade"]]) {
      const visual = JSON.stringify({ visualDirection: { palette } });
      const errors = formatCandidateValidationErrors(["coreLoop: missing", "gameTitle: missing " + visual].map(message => ({
        severity: "error", code: "SCHEMA_INVALID", file: "design-constraints.json", message,
      })));
      const message = formatCandidateValidationFailure(errors);
      expect(message).toContain(visual);
      expect(message).not.toContain("Schema hint (design-constraints.json)");
    }
    const manifestHint = formatCreatorJsonFileSchemaHint("src/assets.manifest.json", ["slots", 0, "kind"])!;
    const errors = formatCandidateValidationErrors([
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/assets.manifest.json",
        message: `slots: Expected one of sprite, audio — ${manifestHint}`,
      },
    ]);

    expect(errors).toHaveLength(1);
    const formatted = formatCandidateValidationFailure(errors);
    expect(formatted.split(manifestHint).length - 1).toBe(1);
  });

  it("returns minimal JSON schema examples in play_session:open when candidate JSON validation fails", async () => {
    const tmpRoot = await makeTempDir("pm-cand-schema-hint-");
    const workspaceDir = path.join(tmpRoot, "workspace");
    const store = new LocalCasStore(path.join(tmpRoot, "cas"));
    const engine = new Phaser2DEngineAdapter();

    await engine.scaffold(workspaceDir, "blank", "Schema Hint Test");

    // Break src/config.json, design-constraints.json (experienceProbe), and src/assets.manifest.json
    await writeFile(
      path.join(workspaceDir, "src", "config.json"),
      JSON.stringify({ schemaVersion: 1, specs: [], values: { undeclaredSpeed: 999 } }, null, 2),
      "utf8",
    );
    const dc = JSON.parse(await readFile(path.join(workspaceDir, "design-constraints.json"), "utf8")) as Record<string, unknown>;
    dc.experienceProbe = {
      action: "Boost",
      expected: "Boost triggers",
      metric: { name: "boostActive", value: true },
      desktop: [{ type: "key", code: "Space", holdMs: 120 }],
      mobile: [{ type: "tap", at: { target: "boost" }, holdMs: 120 }],
    };
    await writeFile(path.join(workspaceDir, "design-constraints.json"), JSON.stringify(dc, null, 2), "utf8");
    await writeFile(
      path.join(workspaceDir, "src", "assets.manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        slots: [
          {
            slotId: "boost-sfx",
            kind: "sfx",
            label: "Boost",
            adoptedHash: "not-a-sha256",
            adoptedPath: "assets/audio/boost.wav",
            provenance: { source: "generated", license: "CC0" },
          },
        ],
      }, null, 2),
      "utf8",
    );

    // Direct buildCandidateInspectionOp check
    const authorSource = await store.computeSourceDigest(workspaceDir);
    let failedSource = "";
    const inspectResult = await buildCandidateInspectionOp(
      { engine, store },
      workspaceDir,
      path.join(tmpRoot, "inspect-tmp"),
      undefined,
      async copy => {
        await writeFile(path.join(copy, "src", "prepared.txt"), "host preparation");
        failedSource = await store.computeSourceDigest(copy);
      },
    );
    expect(failedSource).not.toBe(authorSource);
    expect(inspectResult).toMatchObject({ candidateSourceDigest: authorSource, preparedSourceDigest: failedSource });
    expect("errors" in inspectResult).toBe(true);
    if ("errors" in inspectResult) {
      const joined = inspectResult.errors.join("\n");
      expect(joined).toContain("Schema hint (src/config.json):");
      expect(joined).toContain("SCHEMA_INVALID (design-constraints.json):");
      expect(joined).toContain("Minimal experienceProbe:");
      expect(joined).toContain("metric.equals");
      expect(joined).not.toContain("Schema hint (design-constraints.json):");
      expect(joined).toContain("SCHEMA_INVALID (src/assets.manifest.json):");
      expect(joined).toContain('kind:"audio"');
      expect(joined).not.toContain("Schema hint (src/assets.manifest.json):");
    }

    // End-to-end handlePlaySessionActionOp({ action: "open" }) check
    let buildsInFlight = 0;
    const mockCtx = {
      engine,
      store,
      canonicalWorkspaceDir: workspaceDir,
    } as unknown as OpenProjectSession;
    const mockHost = {
      requireProject: () => mockCtx,
      assertNotClosing: () => {},
      getOrCreatePlaySessionManager: async () => ({}) as never,
      getPlaySessionBuildsInFlight: () => buildsInFlight,
      setPlaySessionBuildsInFlight: (n: number) => {
        buildsInFlight = n;
      },
      playSessionTmpDirs: new Map<string, string>(),
    } as unknown as StudioHostOpsContext;

    const openResult = await handlePlaySessionActionOp(mockHost, {
      action: "open",
      candidateWorkspaceDir: workspaceDir,
    });

    expect(openResult.ok).toBe(false);
    expect(openResult.action).toBe("open");
    expect(openResult.errorMessage).toContain("Candidate validation failed:");
    expect(openResult.errorMessage).toContain("SCHEMA_INVALID (src/config.json)");
    expect(openResult.errorMessage).toContain("Schema hint (src/config.json):");
    expect(openResult.errorMessage).toContain("SCHEMA_INVALID (design-constraints.json):");
    expect(openResult.errorMessage).toContain("Minimal experienceProbe:");
    expect(openResult.errorMessage).toContain("until.condition.value");
    expect(openResult.errorMessage).not.toContain("Schema hint (design-constraints.json):");
    expect(openResult.errorMessage).toContain("SCHEMA_INVALID (src/assets.manifest.json):");
    expect(openResult.errorMessage).toContain('{"schemaVersion":1,"slots":[]}');
    expect(openResult.errorMessage).not.toContain("Schema hint (src/assets.manifest.json):");
    expect(openResult.summary).toBe(openResult.errorMessage);
    expect(buildsInFlight).toBe(0);
  });
});
