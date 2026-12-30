import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PublishTarget } from "@pressmake/protocol";
import { capabilities, handoff, verifyFolder } from "./handoff.js";
import type { Inventory } from "./tools.js";

let cwd: string;
let script: string;
const digest = "f".repeat(64);
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "fake cli "));
  script = path.join(cwd, "cli.cjs");
  await writeFile(script, [
    'const fs = require("fs");const [mode,...args]=process.argv.slice(2);',
    'fs.appendFileSync("calls",JSON.stringify(args)+"\\n");',
    'if (args.includes("--help")) console.log("islogin open preview -o upload -v -c --dry-run --yes");',
    'else if (args[0]==="islogin") console.log(mode==="closed"?"ECONNREFUSED":JSON.stringify({login:mode!=="signedOut"}));',
    'else if (args[0]==="auth") console.log("authenticated");',
    'else if (args[0]==="schema") console.log("get-available-package-types upload-h5-package");',
    'else if (args[1]==="get-available-package-types") console.log(JSON.stringify({types:mode==="wrong"?["apk"]:["h5"]}));',
    'else if (args[0]==="preview") fs.writeFileSync("preview.png",Buffer.from("89504e470d0a1a0a","hex"));',
    'else if (mode!=="unknown") console.log(JSON.stringify({version_id:"527",token:"private"}));',
  ].join("\n"));
});
afterEach(async () => { await rm(cwd, { force: true, recursive: true }); });
const calls = async () => (await readFile(path.join(cwd, "calls"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
function request(target: PublishTarget, action: "upload" | "preview" | "openTool", mode = "ok") {
  const cli = { file: process.execPath, version: "test", args: [script, mode] };
  const tools: Inventory = { tmg: cli, wechat: cli, taptap: cli };
  return {
    cwd, folder: path.join(cwd, "My Game"), tools, action, signal: new AbortController().signal,
    current: vi.fn(), commit: vi.fn(async () => {}), showPreview: vi.fn(async () => {}),
    config: { appId: "123", devId: "456" },
    plan: {
      kind: "platform-v1" as const, target, planId: digest, projectId: "p", projectSessionId: "s", artifactDigestHex: digest,
      casVersion: 3, revision: 2, filesHash: digest, configHash: digest, policyVersion: "1", adapterVersion: "1",
      readiness: "exportable" as const, deviceVerified: false, canHandoff: false, canUpload: false, issues: [], budgets: [],
    },
  };
}

it("rejects same-size substitutions and extra files before IDE import", async () => {
  const dir = await mkdtemp(path.join(cwd, "project"));
  const digestOf = (s: string) => createHash("sha256").update(s).digest("hex");
  const filesHash = digestOf(JSON.stringify([{ bytes: 4, path: "game.js", sha256: digestOf("game") }]));
  const verify = () => verifyFolder(dir, { filesHash, bytes: 4, fileCount: 1 }, new AbortController().signal);
  await writeFile(path.join(dir, "game.js"), "game");
  await verify();
  await writeFile(path.join(dir, "game.js"), "edit");
  await expect(verify()).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  await writeFile(path.join(dir, "extra"), "");
  await expect(verify()).rejects.toMatchObject({ code: "SECURITY_ERROR" });
});

it("has folder and portal without tools and never treats a tma or CI installation as authorization", async () => {
  for (const target of ["wechat-minigame", "douyin-minigame", "taptap-h5"] as const) {
    const req = request(target, "upload");
    expect(capabilities(req.plan, {}, req.config)).toMatchObject({ folder: true, portal: true, upload: false, preview: false });
    req.tools = { tma: true, ci: req.tools.wechat! };
    await expect(handoff(req)).rejects.toMatchObject({ code: "NO_TOOL" });
    expect(req.commit).not.toHaveBeenCalled();
  }
});

it.each([["closed", "PORT_CLOSED"], ["signedOut", "SIGN_IN"]])("never changes IDE settings or uploads for %s", async (mode, code) => {
  await expect(handoff(request("wechat-minigame", "upload", mode))).rejects.toMatchObject({ code });
  expect(await calls()).toEqual([["--help"], ["islogin"]]);
});

it("opens WeChat locally without a remote operation", async () => {
  const req = request("wechat-minigame", "openTool");
  await handoff(req);
  expect((await calls()).at(-1)).toEqual(["open", "--project", path.join(req.folder, "project")]);
  expect(req.commit).not.toHaveBeenCalled();
});

it.each(["wechat-minigame", "douyin-minigame"] as const)("requests an explicit %s preview with private QR output", async target => {
  const req = request(target, "preview");
  await handoff(req);
  const qr = path.join(cwd, "preview.png"), dir = path.join(req.folder, "project");
  expect((await calls()).at(-1)).toEqual(target === "wechat-minigame"
    ? ["preview", "--project", dir, "--qr-format", "image", "--qr-output", qr] : ["preview", "-o", qr, dir]);
  expect(req.commit).toHaveBeenCalledOnce();
  expect(req.showPreview).toHaveBeenCalledWith(qr);
});

it("uses the MiniGame CLI only for upload and preview", async () => {
  const req = request("douyin-minigame", "upload");
  await expect(handoff(req)).resolves.toBe("527");
  expect((await calls()).at(-1)).toEqual(["upload", "-v", "1.0.2", "-c", "Revision 2", path.join(req.folder, "project")]);
  await expect(handoff({ ...req, action: "openTool" })).rejects.toMatchObject({ code: "NO_TOOL" });
});

it("requires an actual receipt, even on exit 0", async () => {
  await expect(handoff(request("wechat-minigame", "upload", "unknown"))).rejects.toMatchObject({ code: "UNCONFIRMED" });
});

it("checks TapTap H5 eligibility, dry runs, confirms separately and verifies the version", async () => {
  const req = request("taptap-h5", "upload");
  const ids = ["--dev-id", "456", "--app-id", "123"];
  const upload = ["upload-h5-package", path.join(req.folder, "game.zip"), ...ids];
  req.commit.mockImplementation(async () => expect((await calls()).at(-1)).toEqual([...upload, "--dry-run"]));
  expect(await handoff(req)).toBe("527");
  expect(await calls()).toEqual([["auth", "status"], ["schema", "package-management", "get-available-package-types"],
    ["upload-h5-package", "--help"], ["package-management", "get-available-package-types", ...ids],
    [...upload, "--dry-run"], [...upload, "--yes"], ["package-management", "list-h5-packages", ...ids]]);
});

it("fails closed when H5 is absent", async () => {
  const req = request("taptap-h5", "upload", "wrong");
  await expect(handoff(req)).rejects.toMatchObject({ code: "NO_H5" });
  expect(req.commit).not.toHaveBeenCalled();
  expect(await calls()).toHaveLength(4);
});

it("does not commit TapTap upload after declining confirmation", async () => {
  const req = request("taptap-h5", "upload");
  req.commit.mockRejectedValue(new Error("declined"));
  await expect(handoff(req)).rejects.toThrow("declined");
  expect((await calls()).at(-1)).toContain("--dry-run");
});
