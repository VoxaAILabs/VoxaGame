import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StudioHost } from "../host.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { expect, it, vi } from "vitest";
import { PlatformBudgetSchema, PlatformIssueSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { PlatformAdapterInput } from "../platform-publish/adapter.js";
import { checkedPaths, isolatedEntries } from "../platform-publish/verified-entries.js";
import { extractZipEntries } from "../zip-export.js";
import { douyinRules } from "./douyin.js";
import { miniAdapters, wechatMiniGameAdapter } from "./index.js";
import { measure, MiB } from "./packages.js";
import { wechatRules } from "./wechat.js";

it("inspects and exports both opt-in targets through the host from a real sealed revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "mini-host-"));
  const host = new StudioHost({ playtest: makePassingPlaytest("1.0.0") });
  try {
    const targetDir = join(root, "game");
    const authorizedExportRoot = join(root, "releases");
    await mkdir(authorizedExportRoot);
    // Supply the fixture before the ledger seals its initial source snapshot.
    const original = Phaser2DEngineAdapter.prototype.scaffold;
    vi.spyOn(Phaser2DEngineAdapter.prototype, "scaffold").mockImplementationOnce(async function (
      this: Phaser2DEngineAdapter,
      ...args
    ) {
      await original.apply(this, args);
      await writeFile(
        join(args[0], "src/main.ts"),
        [
          'const screen = document.createElement("canvas");',
          'document.getElementById("phaser-root").appendChild(screen);',
          'const ctx=screen.getContext("2d");',
          'screen.addEventListener("pointerdown",e=>ctx.fillRect(e.offsetX,e.offsetY,30,30));',
          "ctx.fillRect(0,0,100,100);",
        ].join("\n"),
      );
    });
    const opened = await host.createProject({
      targetDir,
      name: "Mini",
      engineId: "phaser-2d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    const projectId = opened.project.projectId;
    const boot = await host.ensureV1Bootstrapped({ projectId });
    expect(boot?.committed, JSON.stringify(boot)).toBe(true);
    const { projectSessionId, pointers, revisions } = await host.getProjectState();
    for (const { id: target } of miniAdapters) {
      const request = {
        kind: "platform-v1",
        action: "inspect",
        projectId,
        projectSessionId,
        revision: 1,
        target,
        artifactDigestHex: revisions[0]!.artifactDigestHex,
        casVersion: pointers.casVersion,
        config: {},
      } as const;
      const check = await host.platformExport(request, miniAdapters);
      if (!check.ok) throw Error(JSON.stringify(check));
      expect(check.plan, JSON.stringify(check.plan.issues)).toMatchObject({
        readiness: "exportable",
        deviceVerified: false,
        canHandoff: false,
        canUpload: false,
      });
      const receipt = await host.platformExport(
        {
          ...request,
          action: "export",
          planId: check.plan.planId,
          authorizedExportRoot,
        },
        miniAdapters,
      );
      if (!receipt.ok || receipt.action !== "export") throw Error(JSON.stringify(receipt));
      const zip = await readFile(join(authorizedExportRoot, receipt.folderName, "game.zip"));
      expect(sha256Hex(zip)).toBe(receipt.zipSha256Hex);
      expect(extractZipEntries(zip).has("app/main.js")).toBe(true);
    }
  } finally {
    vi.restoreAllMocks();
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const base = new Map([
  ["index.html", Buffer.from('<canvas id="screen"></canvas><script type="module" src="./boot.js"></script>')],
  ["boot.js", Buffer.from('import "./play.js"; document.querySelector("canvas").getContext("2d");')],
  ["play.js", Buffer.from('import "./boot.js"; window.level=fetch("assets/level.dat")')],
  ["assets/level.dat", Buffer.alloc(32)],
]);
function input(entries = base): PlatformAdapterInput {
  return {
    entries: isolatedEntries(entries),
    engineId: "phaser-2d",
    entry: "index.html",
    config: {},
    signal: new AbortController().signal,
    revision: 7,
    artifactDigestHex: "a".repeat(64),
  };
}

it.each([
  [wechatRules, false, false, "main", 4],
  [wechatRules, true, false, "main", 4],
  [wechatRules, true, false, "total", 30],
  [douyinRules, false, false, "main", 20],
  [douyinRules, false, true, "main", 20],
  [douyinRules, true, false, "main", 4],
  [douyinRules, true, true, "main", 4],
  [douyinRules, true, false, "play", 20],
  [douyinRules, true, false, "total", 20],
  [douyinRules, true, true, "play", 30],
  [douyinRules, true, true, "total", 30],
] as const)("measures raw -1 / exact / +1 for %j split=%s paid=%s %s %i MiB", (rules, split, paid, name, mib) => {
  const bytes = mib * MiB;
  const buffer = Buffer.alloc(bytes + 1);
  for (const delta of [-1, 0, 1]) {
    const amount = bytes + delta;
    const main = name === "main" ? amount : name === "total" ? 123 : 0;
    const files = new Map([
      ["game.js", buffer.subarray(0, main)],
      ["packs/play/game.js", buffer.subarray(main, amount)],
    ]);
    const result = measure(rules, split, paid, files);
    expect(result.budgets).toContainEqual({ name, bytes: amount, limit: bytes });
    expect(result.issues.some((i) => i.code === "OVER_" + name.toUpperCase())).toBe(delta > 0);
    expect(result.issues.some((i) => i.blocks.includes("export"))).toBe(delta > 0);
  }
});
it.each(miniAdapters)("counts every emitted byte at the $id automatic split threshold", async (adapter) => {
  // Keep the decimal length field at seven digits on both sides of the threshold.
  const entries = new Map(base);
  entries.set("assets/level.dat", Buffer.alloc(2 * MiB));
  const initial = await adapter.plan(input(entries));
  const overhead = initial.budgets.find((b) => b.name === "main")!.bytes - 2 * MiB;
  for (const delta of [-1, 0, 1]) {
    entries.set("assets/level.dat", Buffer.alloc(4 * MiB - overhead + delta));
    const result = await adapter.materialize(input(entries));
    const project = extractZipEntries(result.files.get("game.zip")!);
    expect(project.has("packs/play/game.js")).toBe(delta > 0);
    if (delta <= 0) expect([...project.values()].reduce((n, item) => n + item.length, 0)).toBe(4 * MiB + delta);
  }
});

it("rejects invalid orientation, placeholder IDs, and explicit Douyin ports", async () => {
  const adapter = miniAdapters[1];
  for (const [config, code] of [
    [{ orientation: "diagonal" }, "INVALID_ORIENTATION"],
    [{ appId: "touristappid" }, "INVALID_APP_ID"],
    [{ domains: ["https://assets.example:443"] }, "INVALID_DOMAIN"],
  ] as const) {
    const result = await adapter.plan({ ...input(), config: config as PlatformAdapterInput["config"] });
    expect(result.issues).toContainEqual(expect.objectContaining({ code, blocks: expect.arrayContaining(["export"]) }));
  }
});

it("treats WeChat 20 MiB as advisory only", () => {
  for (const delta of [-1, 0, 1]) {
    const result = measure(wechatRules, true, false, new Map([["packs/play/data", Buffer.alloc(20 * MiB + delta)]]));
    expect(result.issues.some((i) => i.code === "COMPAT_20_MIB")).toBe(delta > 0);
    expect(result.issues.flatMap((i) => i.blocks)).toEqual([]);
  }
});

it.each(miniAdapters)("ships only public $id fields and verifies the whole release", async (adapter) => {
  const request = input();
  const { files, issues } = await adapter.materialize(request);
  expect(issues).toContainEqual(expect.objectContaining({ code: "APP_ID_MISSING" }));
  const zip = files.get("game.zip")!;
  const project = extractZipEntries(zip);
  expect(JSON.parse(project.get("game.json")!.toString())).toEqual({ deviceOrientation: "landscape" });
  expect(JSON.parse(project.get("project.config.json")!.toString())).toEqual(
    adapter === wechatMiniGameAdapter
      ? { projectname: "game", compileType: "minigame", setting: { es6: true, urlCheck: true } }
      : { projectname: "game", description: "Game", setting: { es6: true } },
  );
  expect(project.has("app/main.js")).toBe(true);
  expect(project.has("report.json")).toBe(false);
  expect(project.has("game.zip")).toBe(false);
  expect(files.get("report.json")).toBeDefined();
  for (const [key, bytes] of project) expect(files.get("project/" + key)?.equals(bytes)).toBe(true);
  expect(await adapter.verify(request, files)).toEqual([]);
  const corrupt = new Map(files);
  corrupt.set("project/runtime/files.js", Buffer.from("malformed"));
  await expect(adapter.verify(request, corrupt)).rejects.toThrow("VERIFICATION_FAILED");
});

it.each(miniAdapters)("splits the complete $id cyclic game closure with a rewired asset index", async (adapter) => {
  const entries = new Map(base);
  entries.set("assets/level.dat", Buffer.alloc(4 * MiB));
  const wx = adapter === wechatMiniGameAdapter;
  const appId = wx ? "wx0123456789abcdef" : "tt0123456789abcdef";
  const request = { ...input(entries), config: { orientation: "portrait" as const, appId } };
  const { budgets, issues } = await adapter.plan(request);
  PlatformBudgetSchema.array().parse(budgets);
  PlatformIssueSchema.array().parse(issues);
  expect(issues.some((i) => i.blocks.includes("export"))).toBe(false);
  const { files } = await adapter.materialize(request);
  const project = extractZipEntries(files.get("game.zip")!);
  expect(JSON.parse(project.get("game.json")!.toString())).toEqual({
    deviceOrientation: "portrait",
    [wx ? "subpackages" : "subPackages"]: [{ name: "play", root: "packs/play/" }],
  });
  expect(JSON.parse(project.get("project.config.json")!.toString()).appid).toBe(appId);
  expect(project.has("app/main.js")).toBe(false);
  expect(project.get("packs/play/game.js")!.toString()).toContain("level.dat");
  expect(project.has("packs/play/assets/level.dat")).toBe(true);
  expect(project.get("runtime/files.js")!.toString()).toContain("packs/play/assets/level.dat");
  const sizes = measure(wx ? wechatRules : douyinRules, true, false, project).budgets;
  expect(budgets.filter((b) => b.name !== "zip")).toEqual(sizes);
  expect(budgets.find((b) => b.name === "total")!.bytes).toBeGreaterThan(4 * MiB);
  expect(budgets.find((b) => b.name === "zip")!.bytes).toBeLessThan(MiB);
});

it("gates 30 MiB on explicit Douyin virtual-payment confirmation", async () => {
  const entries = new Map(base);
  entries.set("assets/level.dat", Buffer.alloc(21 * MiB));
  const adapter = miniAdapters[1];
  const request = input(entries);
  const blocked = await adapter.plan(request);
  expect(blocked.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["OVER_TOTAL", "OVER_PLAY", "LARGE_FILE"]));
  const confirmed = await adapter.plan({ ...request, config: { virtualPaymentConfirmed: true } });
  expect(confirmed.issues.some((i) => i.blocks.includes("export"))).toBe(false);
  expect(confirmed.budgets.find((b) => b.name === "main")!.limit).toBe(4 * MiB);
});

it.each([["../secret"], ["/absolute"], ["a", "a"], ["A.js", "a.js"], ["a", "a/b"], ["A/x", "a/y"]])(
  "rejects unsafe or colliding entries %s",
  (...paths) => {
    expect(() => checkedPaths(paths)).toThrow("SECURITY_ERROR");
  },
);

it("requires explicit version-bound CDN media selection and validates domain, bytes and rights", async () => {
  const origin = "https://cdn.example";
  const path = "assets/note.wav";
  const data = Buffer.from("RIFF1234WAVEaudio");
  const entries = new Map(base).set(path, data).set("assets/fake.png", Buffer.from("eval(1)"));
  const request = { ...input(entries), config: { domains: [origin], rightsConfirmed: true } };
  const adapter = wechatMiniGameAdapter.withCdn({ origin, paths: [path] });
  expect(adapter.version).not.toBe(wechatMiniGameAdapter.version);
  expect((await wechatMiniGameAdapter.materialize(request)).files.has("cdn/manifest.json")).toBe(false);
  const { files } = await adapter.materialize(request);
  const hash = sha256Hex(data);
  const manifest = JSON.parse(files.get("cdn/manifest.json")!.toString());
  expect(manifest.files[0]).toMatchObject({
    path,
    url: origin + "/" + hash + ".wav",
    sha256: hash,
    bytes: data.length,
    mime: "audio/wav",
  });
  expect(files.get("cdn/" + hash + ".wav")).toEqual(data);
  expect(extractZipEntries(files.get("game.zip")!).has(path)).toBe(false);
  for (const bad of ["boot.js", "assets/fake.png", "assets/level.dat"]) {
    const plan = await wechatMiniGameAdapter.withCdn({ origin, paths: [bad] }).plan(request);
    expect(plan.issues.map((i) => i.code)).toContain("CDN_MEDIA_ONLY");
  }
  for (const config of [{ domains: [origin] }, { rightsConfirmed: true, domains: ["https://other.example"] }]) {
    expect((await adapter.plan({ ...request, config })).issues.map((i) => i.code)).toContain("CDN_NOT_APPROVED");
  }
});
