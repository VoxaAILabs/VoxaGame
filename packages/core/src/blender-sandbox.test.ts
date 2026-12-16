import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  BLENDER_PYTHON_AST_GUARD_SNIPPET,
  BlenderSandboxEnforcementError,
  buildBlenderSandboxArgs,
  buildIsolatedBlenderEnv,
  buildMacosSeatbeltProfile,
  checkBlenderPythonScriptSafety,
  runBlenderInSandbox,
  sanitizeBlockedModuleName,
  scanBlenderJobOutputs,
  verifyBlenderOsSandbox,
} from "./blender-sandbox.js";
import { discoverBlenderCli, probeBlenderGltfExporter, runProcessCollect } from "./blender-tools.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildGlbFromJson(gltfJson: Record<string, unknown>, binPayload?: Buffer): Buffer {
  const rawJson = Buffer.from(JSON.stringify(gltfJson), "utf8");
  const jsonPad = (4 - (rawJson.length % 4)) % 4;
  const jsonChunk = jsonPad ? Buffer.concat([rawJson, Buffer.alloc(jsonPad, 0x20)]) : rawJson;
  const binBuf = binPayload ?? Buffer.alloc(0);
  const binPad = (4 - (binBuf.length % 4)) % 4;
  const binChunk = binPad ? Buffer.concat([binBuf, Buffer.alloc(binPad)]) : binBuf;
  const hasBin = binChunk.length > 0;
  const totalLen = 12 + 8 + jsonChunk.length + (hasBin ? 8 + binChunk.length : 0);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  if (!hasBin) {
    return Buffer.concat([header, jsonChunk]);
  }
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonChunk, binHeader, binChunk]);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("blender-sandbox unit & static security gates", () => {
  it("constructs fixed controlled Blender CLI args and stripped isolated env", () => {
    const args = buildBlenderSandboxArgs("/tmp/loader.py", ["--", "--flag"]);
    expect(args.slice(0, 7)).toEqual([
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      "/tmp/loader.py",
    ]);

    const prevToken = process.env.OPENAI_API_KEY;
    const prevProxy = process.env.HTTPS_PROXY;
    process.env.OPENAI_API_KEY = "sk-test-secret-should-not-leak";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
    try {
      const env = buildIsolatedBlenderEnv({
        scratchDir: "/tmp/pm-scratch-test",
        inputDir: "/tmp/pm-in-test",
        outputDir: "/tmp/pm-out-test",
      });
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.HOME).toBe(path.join(path.resolve("/tmp/pm-scratch-test"), "home"));
      expect(env.TMPDIR).toBe(path.join(path.resolve("/tmp/pm-scratch-test"), "tmp"));
      expect(env.PYTHONNOUSERSITE).toBe("1");
      expect(() =>
        buildIsolatedBlenderEnv({
          scratchDir: "/tmp/pm-scratch-test",
          outputDir: "/tmp/pm-out-test",
          extra: { GH_TOKEN: "ghp_secret" },
        }),
      ).toThrow(/sensitive environment variable/i);
    } finally {
      if (prevToken === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevToken;
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
    }
  });

  it("blocks dangerous Python scripts and enforces exact scriptSourceSha256", () => {
    const cleanScript = `
import math, bpy, bmesh
bm = bmesh.new()
bmesh.ops.create_cube(bm, size=1.0)
`;
    const cleanSha = sha256Hex(Buffer.from(cleanScript, "utf8"));
    expect(checkBlenderPythonScriptSafety(cleanScript, cleanSha)).toEqual({
      ok: true,
      sha256: cleanSha,
      violations: [],
    });

    const mismatch = checkBlenderPythonScriptSafety(cleanScript, "0".repeat(64));
    expect(mismatch.ok).toBe(false);
    expect(mismatch.violations.some((v) => v.startsWith("SCRIPT_SHA256_MISMATCH"))).toBe(true);

    const malicious = `
import subprocess, socket, urllib.request, ctypes, os
os.system("id")
eval("1+1")
p = "/Users/victim/.ssh/id_rsa"
`;
    const bad = checkBlenderPythonScriptSafety(malicious);
    expect(bad.ok).toBe(false);
    expect(bad.violations).toEqual(
      expect.arrayContaining([
        "FORBIDDEN_IMPORT:subprocess",
        "FORBIDDEN_IMPORT:socket",
        "FORBIDDEN_IMPORT:urllib",
        "FORBIDDEN_IMPORT:ctypes",
        "FORBIDDEN_OS_CALL",
        "FORBIDDEN_EXEC_OR_EVAL",
        "FORBIDDEN_HARDCODED_ABS_PATH",
      ]),
    );
  });

  it("fails closed to library-only on platforms without a verified OS sandbox", async () => {
    const res = await verifyBlenderOsSandbox({
      executablePath: "/nonexistent/blender",
      platform: "linux",
    });
    expect(res.sandboxMode).toBe("library-only");
    expect(res.verification.engine).toBe("none");
    expect(res.verification.denyHomeRead).toBe(false);
  });

  it("generates a strict macOS Seatbelt SBPL profile", () => {
    const sb = buildMacosSeatbeltProfile({
      executablePath: "/Applications/Blender.app/Contents/MacOS/Blender",
      inputDir: "/private/tmp/job/in",
      scratchDir: "/private/tmp/job/scratch",
      outputDir: "/private/tmp/job/out",
      realHomeDir: "/Users/example",
    });
    expect(sb).toContain("(deny default)");
    expect(sb).toContain("(deny network*)");
    expect(sb).toContain("(deny process-exec)");
    expect(sb).toContain('(allow process-exec (literal "/Applications/Blender.app/Contents/MacOS/Blender"))');
    expect(sb).toContain('(subpath "/Users/example")');
  });

  it("rejects symlink escapes, external glTF URIs, and oversized output in scanBlenderJobOutputs", async () => {
    const root = await makeTempDir("pm-scan-");
    const outDir = path.join(root, "out");
    await mkdir(outDir, { recursive: true });
    const outsideSecret = path.join(root, "secret.txt");
    await writeFile(outsideSecret, "secret-data", "utf8");

    // 1. Symlink escape
    const symDir = path.join(root, "out-sym");
    await mkdir(symDir, { recursive: true });
    await symlink(outsideSecret, path.join(symDir, "escape.glb"));
    const symScan = await scanBlenderJobOutputs({ outputDir: symDir, maxOutputBytes: 1024 * 1024 });
    expect(symScan.ok).toBe(false);
    expect(symScan.zeroSymlinkEscapes).toBe(false);
    expect(symScan.violations.some((v) => v.startsWith("SYMLINK_ESCAPE:"))).toBe(true);

    // 2. External URI in GLB (https:// and ../)
    const uriDir = path.join(root, "out-uri");
    await mkdir(uriDir, { recursive: true });
    const evilGlb = buildGlbFromJson({
      asset: { version: "2.0" },
      buffers: [{ byteLength: 12, uri: "../secret.bin" }],
      images: [{ uri: "https://evil.example/exfil.png" }],
    });
    await writeFile(path.join(uriDir, "evil.glb"), evilGlb);
    const uriScan = await scanBlenderJobOutputs({ outputDir: uriDir, maxOutputBytes: 1024 * 1024 });
    expect(uriScan.ok).toBe(false);
    expect(uriScan.zeroExternalUris).toBe(false);
    expect(uriScan.violations.some((v) => v.includes("https://evil.example/exfil.png"))).toBe(true);
    expect(uriScan.violations.some((v) => v.includes("../secret.bin"))).toBe(true);

    // 3. Clean embedded GLB passes
    const cleanDir = path.join(root, "out-clean");
    await mkdir(cleanDir, { recursive: true });
    const cleanGlb = buildGlbFromJson(
      {
        asset: { version: "2.0" },
        extras: { uri: "urn:design:local001" }, nodes: [{ extras: { uri: "urn:design:node" } }],
        buffers: [{ byteLength: 4 }],
      },
      Buffer.alloc(4),
    );
    await writeFile(path.join(cleanDir, "clean.glb"), cleanGlb);
    const cleanScan = await scanBlenderJobOutputs({ outputDir: cleanDir, maxOutputBytes: 1024 * 1024 });
    expect(cleanScan.ok).toBe(true);
    expect(cleanScan.zeroSymlinkEscapes).toBe(true);
    expect(cleanScan.zeroExternalUris).toBe(true);
    expect(cleanScan.totalFiles).toBe(1);
    expect(cleanScan.totalBytes).toBe(cleanGlb.byteLength);

    for (const extensions of [{ KHR_audio: { uri: "file.wav" } }, { unknown: { extras: { uri: "file.bin" } } }]) {
      await writeFile(path.join(cleanDir, "resources.gltf"), JSON.stringify({ extensions }));
      expect(await scanBlenderJobOutputs({ outputDir: cleanDir })).toMatchObject({ ok: false, zeroExternalUris: false });
    }

    // 4. Byte budget rejection
    const overBudget = await scanBlenderJobOutputs({ outputDir: cleanDir, maxOutputBytes: 16 });
    expect(overBudget.ok).toBe(false);
    expect(overBudget.violations.some((v) => v.startsWith("MAX_OUTPUT_BYTES_EXCEEDED:"))).toBe(true);
  });

  it("fails closed with BlenderSandboxEnforcementError if os-sandbox-verified wrapper is missing", async () => {
    const root = await makeTempDir("pm-sb-failclosed-");
    const inputDir = path.join(root, "in");
    const scratchDir = path.join(root, "scratch");
    const outputDir = path.join(root, "out");
    await Promise.all([
      mkdir(inputDir, { recursive: true }),
      mkdir(scratchDir, { recursive: true }),
      mkdir(outputDir, { recursive: true }),
    ]);
    const loader = path.join(inputDir, "loader.py");
    await writeFile(loader, "print('should never run')\n", "utf8");

    await expect(
      runBlenderInSandbox({
        executablePath: process.execPath,
        hostLoaderPath: loader,
        paths: { inputDir, scratchDir, outputDir },
        sandboxMode: "os-sandbox-verified",
        wallClockLimitMs: 5_000,
        seatbeltBinary: path.join(root, "nonexistent-sandbox-exec"),
      }),
    ).rejects.toBeInstanceOf(BlenderSandboxEnforcementError);
  });

  it(
    "reaps SIGTERM-ignoring process-group descendants via SIGKILL before runProcessCollect settles",
    async () => {
      if (process.platform === "win32") return;
      const root = await makeTempDir("pm-pgroup-reap-");
      const childScript = path.join(root, "stubborn-child.mjs");
      const parentScript = path.join(root, "parent.mjs");
      await writeFile(
        childScript,
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n`,
        "utf8",
      );
      await writeFile(
        parentScript,
        `import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "ignore" });
console.log("DESCENDANT_PID:" + child.pid);
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
        "utf8",
      );

      const ac = new AbortController();
      const resPromise = runProcessCollect(process.execPath, [parentScript], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        timeoutMs: 15_000,
        signal: ac.signal,
      });

      // Give parent time to spawn the SIGTERM-ignoring descendant, then abort
      await new Promise((r) => setTimeout(r, 350));
      ac.abort();
      const res = await resPromise;
      expect(res.aborted).toBe(true);

      const match = /DESCENDANT_PID:(\d+)/.exec(res.stdout);
      expect(match).not.toBeNull();
      const descendantPid = Number(match![1]);
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

      // Descendant MUST already be dead immediately upon settlement (SIGTERM -> SIGKILL reaped whole group)
      let stillAlive = false;
      try {
        process.kill(descendantPid, 0);
        stillAlive = true;
      } catch (err) {
        stillAlive = (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
      expect(stillAlive).toBe(false);
    },
    15_000,
  );
});

describe("blender-sandbox REAL Blender + macOS Seatbelt verification", () => {
  it(
    "probes real Blender CLI, io_scene_gltf2, and verifies all 4 OS Seatbelt denial probes",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible || !discovery.realPath) {
        return;
      }
      const gltfProbe = await probeBlenderGltfExporter({ executablePath: discovery.realPath });
      expect(gltfProbe.available).toBe(true);

      if (process.platform !== "darwin") return;
      const verified = await verifyBlenderOsSandbox({ executablePath: discovery.realPath });
      expect(verified.sandboxMode).toBe("os-sandbox-verified");
      expect(verified.verification.engine).toBe("macos-seatbelt");
      expect(verified.verification.denyHomeRead).toBe(true);
      expect(verified.verification.denyNetwork).toBe(true);
      expect(verified.verification.denySubprocess).toBe(true);
      expect(verified.verification.writeScopedToOutput).toBe(true);
    },
    60_000,
  );

  it(
    "terminates real Blender process tree cleanly on timeout and abort with zero zombie processes",
    async () => {
      const discovery = await discoverBlenderCli();
      if (!discovery.compatible || !discovery.realPath) {
        return;
      }
      const root = await makeTempDir("pm-blender-kill-");
      const inputDir = path.join(root, "in");
      const scratchDir = path.join(root, "scratch");
      const outputDir = path.join(root, "out");
      await Promise.all([
        mkdir(inputDir, { recursive: true }),
        mkdir(scratchDir, { recursive: true }),
        mkdir(outputDir, { recursive: true }),
      ]);

      const marker = `pm_kill_probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const sleeperPath = path.join(inputDir, `${marker}.py`);
      await writeFile(
        sleeperPath,
        `import time\nprint("STARTED:${marker}", flush=True)\ntime.sleep(30)\n`,
        "utf8",
      );

      const sandboxMode = process.platform === "darwin" ? "os-sandbox-verified" : "library-only";

      // 1. Timeout kill
      const timeoutRes = await runBlenderInSandbox({
        executablePath: discovery.realPath,
        hostLoaderPath: sleeperPath,
        paths: { inputDir, scratchDir, outputDir },
        sandboxMode,
        wallClockLimitMs: 1_500,
      });
      expect(timeoutRes.timedOut).toBe(true);

      // 2. AbortController cancel
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 1_200);
      try {
        const abortRes = await runBlenderInSandbox({
          executablePath: discovery.realPath,
          hostLoaderPath: sleeperPath,
          paths: { inputDir, scratchDir, outputDir },
          sandboxMode,
          wallClockLimitMs: 25_000,
          signal: ac.signal,
        });
        expect(abortRes.aborted).toBe(true);
      } finally {
        clearTimeout(abortTimer);
      }

      // Confirm zero lingering Blender processes referencing our unique sleeper script
      if (process.platform !== "win32") {
        await new Promise((r) => setTimeout(r, 250));
        let leftover = "";
        try {
          const { stdout } = await execFileAsync("/usr/bin/pgrep", ["-f", marker]);
          leftover = stdout.trim();
        } catch {
          leftover = "";
        }
        expect(leftover).toBe("");
      }
    },
    45_000,
  );
});

it("keeps static rejection codes and reports the source line", () => {
  expect(checkBlenderPythonScriptSafety("# safe\n\nimport socket\n")).toMatchObject({
    ok: false, firstViolationLine: 3, violations: ["FORBIDDEN_IMPORT:socket"],
  });
});

it("Plan A: keeps Layer-1 workshop static checks and Layer-2 Python AST guard 100% aligned", async () => {
  const modelingSamples = [
    "import re; p = re.compile('body'); assert p.match('body')",
    "import re as rx\ndef match(): return rx.compile('body').match('body')\nassert match()",
    "open = True; angle = 0.4 if open else 0.0\nassert angle == 0.4",
    "def make_door(open: bool = False): return open\nassert make_door(open=True)",
    "def build(open):\n    def angle(): return open\n    return angle()\nassert build(True)",
    "open: bool = True\nif open: assert open",
    "if True: open = True\nelse: open = False\nassert open",
    "open, width = True, 3\nassert open and width == 3",
    "assert (lambda open: open)(True)",
    "for open in [False, True]:\n    angle = 0.4 if open else 0.0\nassert angle == 0.4",
    "assert [open for open in [False, True] if open] == [True]",
    "assert any(open for _, open in [(0, True)])",
    "assert {open: x for open in [True] for x in [open]} == {True: True}",
    "class Door:\n    open = True\n    angle = 0.4 if open else 0.0\nassert Door().open",
    "class Door:\n    open = True\n    def angle(self, state=open): return state\nassert Door().angle()",
    "class Shape: load = 1.5\nshape = Shape()\nassert shape.load == 1.5\nshape.load = 2.0\nassert shape.load == 2.0",
    "class Spring: pass\nspring = Spring()\nspring.load = 0.8\nforce = spring.load * 2\nassert force == 1.6",
    "import json\nassert json.loads('[1]') == [1]",
  ];
  const allowedSamples = [
    ...modelingSamples,
    "p.load == 1\n",
    "x = mesh_cfg.load\ny = chassis.load_factor\nz = door.open",
    "def angle(open): return f'{open}'",
    "# no filepath\nname = '__trim__'\ndir = 1\ninput = 5\np.load = 1\nfilepath = 2\n",
    "s = '''# no filepath\nimport os\nopen('x')\n'''\n",
    "p.save = 4\nwidth = dir + input\n",
    "import math, bmesh\nfrom mathutils import Vector, Matrix\n",
    "from dataclasses import dataclass\nclass Part:\n    def __init__(self, x):\n        self.x = x\n",
    "col = bpy.data.collections.new('Hero')\nbpy.context.scene.collection.children.link(col)\ncol.objects.link(obj)\ncol.objects.unlink(obj)\n",
    "mat.node_tree.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])\n",
  ];
  for (const sample of allowedSamples) {
    const check = checkBlenderPythonScriptSafety(sample, sha256Hex(Buffer.from(sample, "utf8")), { workshopScope: true });
    expect(check.ok, sample).toBe(true);
  }

  const blockedSamples: Array<{ code: string; ruleId: string }> = [
    { code: "import os\n", ruleId: "ast_forbidden_import" },
    { code: "import subprocess\n", ruleId: "ast_forbidden_import" },
    { code: "import sys\n", ruleId: "ast_forbidden_import" },
    { code: "p.load('file')\n", ruleId: "workshop_forbidden_attr" },
    { code: "p = bpy.data.libraries\n", ruleId: "workshop_forbidden_attr" },
    { code: "dir()\n", ruleId: "workshop_forbidden_builtin" },
    { code: "input()\n", ruleId: "workshop_forbidden_builtin" },
    { code: "getattr(p, 'load')\n", ruleId: "workshop_forbidden_builtin" },
    { code: "import io\n", ruleId: "ast_forbidden_import" },
    { code: "import pickle\n", ruleId: "ast_forbidden_import" },
    { code: "open('a.txt', 'w')\n", ruleId: "workshop_forbidden_builtin" },
    { code: "eval('1+1')\n", ruleId: "ast_forbidden_call" },
    { code: "__import__('os')\n", ruleId: "ast_forbidden_call" },
    { code: "bpy.ops.wm.save_as_mainfile(filepath='a.blend')\n", ruleId: "workshop_forbidden_ops" },
    { code: "bpy.data.libraries.load('a.blend')\n", ruleId: "workshop_forbidden_attr" },
    { code: "x = ().__class__.__mro__\n", ruleId: "ast_forbidden_dunder" },
    { code: "x = ().__class__.__bases__[0].__subclasses__()\n", ruleId: "ast_forbidden_dunder" },
    ...[
      "compile('1', '', 'eval')", "f = compile", "[compile][0]('1', '', 'eval')",
      "builtins.compile('1', '', 'eval')", "f = builtins.compile", "other.compile('body')",
      "import re\nre = other\nre.compile('body')",
      "import re\ndef bad(re): return re.compile('body')",
      "import re\nr = re.X\nr.compile('body')",
      "def bad(): return compile", "f = compile; f('1', '', 'eval')",
    ].map((code) => ({ code, ruleId: "ast_forbidden_call" })),
    ...[
      "open('/etc/passwd')", "f = open", "f = open; f('relative')", "[open][0]('relative')",
      "x = open; open = True", "open = open", "open: bool\nf = open",
      "def hatch(open=open): return open", "def f(open): pass\nf = open",
      "def open(x=open): pass", "open += 1", "def f():\n    x = open\n    open = True",
      "def f(open):\n    def inner():\n        global open\n        return open",
      "open = True\ntry: pass\nexcept Exception as open: pass\nf = open",
      "class Door:\n    open = True\n    def angle(self): return open",
      "class Door:\n    open = True\n    states = [open for i in (0,)]",
      "if flag: open = True\nx = open", "for open in []: pass\nf = open",
      "for open in [open]: pass", "[open for open in [open]]", "[open for open in []]\nf = open",
      "open = True\ndel open\nf = open", "x = f'{open}'", "getattr(builtins, 'compile')",
      "f = f'{getattr(builtins, \"compile\")}'",
    ].map((code) => ({ code, ruleId: "workshop_forbidden_builtin" })),
    ...[
      "io.open('relative')", "builtins.open('relative')", "f = io.open", "f = builtins.open",
      "bpy.data.images.load('/tmp/x.png')", "bpy.data.libraries.load('/tmp/x.blend')",
      "bpy.data.sounds.load('x')", "bpy.data.fonts.load('x')", "bpy.data.movieclips.load('x')",
      "f = bpy.data.images.load", "images = bpy.data.images\nf = images.load",
      "@bpy.data.images.load\ndef bad(): pass", "f = f'{np.loadtxt(s)}'",
      "numpy.load('/tmp/x.npy')", "np.load('x')", "np.loadtxt('x')",
      "import numpy as arr\nf = arr.load", "import numpy as arr\nf = [arr.load][0]",
      "np.save('x', a)", "np.savez('x', a)", "np.savetxt('x', a)",
      "pickle.load('x')", "marshal.load(fp)", "json.load(fp)", "f = json.load",
      "pickle.loads(data)", "marshal.loads(data)", "(obj.load)('x')", "p.save('x')",
    ].map((code) => ({ code, ruleId: "workshop_forbidden_attr" })),
    { code: "__builtins__.compile('1', '', 'eval')", ruleId: "ast_forbidden_dunder" },
    { code: "bpy.ops.wm.open_mainfile(filepath='x')", ruleId: "workshop_forbidden_ops" },
    { code: "from json import load as read", ruleId: "ast_forbidden_import" },
    { code: "from builtins import compile as run", ruleId: "ast_forbidden_import" },
  ];
  for (const sample of blockedSamples) {
    const check = checkBlenderPythonScriptSafety(sample.code, sha256Hex(Buffer.from(sample.code, "utf8")), { workshopScope: true });
    expect(check.ok, sample.code).toBe(false);
    expect(check.firstRuleId, sample.code).toBe(sample.ruleId);
  }

  // Production jobs still support declared input files, but never code compilation.
  const blockedProduction = ["compile('1', '', 'eval')", "f = compile", "builtins.compile('1', '', 'eval')",
    "from builtins import compile as c", "import builtins as b\ngetattr(b, 'compile')"];
  for (const sample of blockedProduction) {
    expect(checkBlenderPythonScriptSafety(sample).firstRuleId, sample).toBe("ast_forbidden_call");
  }

  // Also verify Layer-2 CPython AST guard directly via python3 (or Blender's Python)
  const discovery = await discoverBlenderCli();
  if (!discovery.compatible || !discovery.realPath) return;
  const dir = await makeTempDir("pm-plan-a-ast-");
  const paths = { inputDir: path.join(dir, "in"), outputDir: path.join(dir, "out"), scratchDir: path.join(dir, "scratch") };
  await Promise.all(Object.values(paths).map((p) => mkdir(p)));
  const probePath = path.join(paths.inputDir, "check_ast.py");
  const pyCode = [
    BLENDER_PYTHON_AST_GUARD_SNIPPET,
    "import json",
    `allowed = ${JSON.stringify(allowedSamples)}`,
    `blocked = ${JSON.stringify(blockedSamples.map((s) => s.code))}`,
    "for src in allowed:",
    "    pm_verify_sandboxed_script_ast(src, None, workshop_scope=True)",
    "def run_checked(src):",
    "    tree = pm_verify_sandboxed_script_ast(src, None, workshop_scope=True)",
    "    namespace = {}",
    "    exec(_pm_compile_guarded(tree, namespace, True), namespace)",
    `for src in ${JSON.stringify(modelingSamples)}:`,
    "    run_checked(src)",
    "try:",
    "    run_checked('import bpy\\ndef field(obj): return obj.load\\nf = field(bpy.data.images)')",
    "    raise AssertionError('a dynamically supplied Blender loader escaped')",
    "except PermissionError as exc:",
    "    assert 'AST_FORBIDDEN_WORKSHOP_ATTR:load' in str(exc)",
    "try:",
    "    run_checked('import re\\ndef delayed(): return re.compile(\"body\")\\nclass Fake:\\n    def compile(self, x): return x\\nre = Fake()\\ndelayed()')",
    "    raise AssertionError('a rebound regex module escaped')",
    "except PermissionError as exc:",
    "    assert 'AST_FORBIDDEN_CALL:compile' in str(exc)",
    `for src in ${JSON.stringify(blockedProduction)}:`,
    "    try:",
    "        pm_verify_sandboxed_script_ast(src, None, workshop_scope=False)",
    "        raise AssertionError('Expected compilation rejection for: ' + src)",
    "    except PermissionError as exc:",
    "        assert 'AST_FORBIDDEN_CALL:compile' in str(exc)",
    "blocked_errors = []",
    "for src in blocked:",
    "    try:",
    "        pm_verify_sandboxed_script_ast(src, None, workshop_scope=True)",
    "        raise AssertionError('Expected AST rejection for: ' + src)",
    "    except PermissionError as exc:",
    "        blocked_errors.append(str(exc))",
    "print('PLAN_A_AST_OK:' + json.dumps(blocked_errors))",
  ].join("\n");
  await writeFile(probePath, pyCode, "utf8");
  const res = await runBlenderInSandbox({
    executablePath: discovery.realPath, hostLoaderPath: probePath, paths,
    sandboxMode: process.platform === "darwin" ? "os-sandbox-verified" : "library-only",
    wallClockLimitMs: 30_000,
  });
  if (process.platform === "darwin") expect(res.engine).toBe("macos-seatbelt");
  expect(res.code, res.stderr || res.stdout).toBe(0);
  expect(res.stdout).toContain("PLAN_A_AST_OK:");
}, 45_000);

it("Item 312: allows numpy/bl_math/safe bpy_extras/stdlib, separates repairable unlisted imports from 0-retry high-risk imports, and keeps Layer-1/Layer-2 aligned", async () => {
  const allowedSamples = [
    "import numpy as np\nimport numpy.linalg as la\nfrom numpy.random import default_rng\nfrom numpy.fft import fft\nfrom numpy.polynomial import Polynomial\n",
    "import bl_math\nfrom bl_math import clamp, lerp, smoothstep\n",
    "from bpy_extras.object_utils import object_data_add\nfrom bpy_extras.mesh_utils import mesh_linked_uv_islands\nfrom bpy_extras.node_shader_utils import PrincipledBSDFWrapper\nfrom bpy_extras.bmesh_utils import bmesh_linked_uv_islands\nfrom bpy_extras.view3d_utils import region_2d_to_vector_3d\nfrom bpy_extras.anim_utils import bake_action\nfrom bpy_extras.armature_utils import MirrorBone\n",
    "from bpy_extras import object_utils, mesh_utils\n",
    "import operator, string, cmath, numbers, abc, contextlib, struct, hashlib, uuid, textwrap, unicodedata, pprint\n",
    "try: import numpy as np\nexcept ImportError: np = None\n",
  ];
  for (const sample of allowedSamples) {
    const check = checkBlenderPythonScriptSafety(sample, sha256Hex(Buffer.from(sample, "utf8")), { workshopScope: true });
    expect(check.ok, sample).toBe(true);
  }

  const highRiskSamples: Array<{ code: string; blockedModule: string; line: number }> = [
    { code: "import os\n", blockedModule: "os", line: 1 },
    { code: "import subprocess\n", blockedModule: "subprocess", line: 1 },
    { code: "import socket\n", blockedModule: "socket", line: 1 },
    { code: "from bpy_extras.io_utils import ExportHelper\n", blockedModule: "bpy_extras.io_utils", line: 1 },
    { code: "from bpy_extras import io_utils\n", blockedModule: "bpy_extras.io_utils", line: 1 },
    { code: "try: import os\nexcept Exception:\n    pass\n", blockedModule: "os", line: 1 },
    { code: "import math, \\\n    subprocess\n", blockedModule: "subprocess", line: 2 },
    { code: "from bpy_extras import (\n    object_utils,\n    io_utils,\n)\n", blockedModule: "bpy_extras.io_utils", line: 1 },
    { code: "from numpy import ctypeslib\n", blockedModule: "numpy.ctypeslib", line: 1 },
    { code: "from numpy import load\n", blockedModule: "numpy.load", line: 1 },
    // Mixed unlisted + high-risk: high-risk must always win!
    { code: "import nonexistent_math_helper\nimport os\n", blockedModule: "os", line: 2 },
  ];
  for (const tc of highRiskSamples) {
    const check = checkBlenderPythonScriptSafety(tc.code, sha256Hex(Buffer.from(tc.code, "utf8")), { workshopScope: true });
    expect(check.ok, tc.code).toBe(false);
    expect(check.hasHighRiskViolation, tc.code).toBe(true);
    expect(check.firstRuleId, tc.code).toBe("ast_forbidden_import");
    expect(check.firstBlockedModule, tc.code).toBe(tc.blockedModule);
    expect(check.firstViolationLine, tc.code).toBe(tc.line);
  }

  const unlistedSamples: Array<{ code: string; blockedModule: string }> = [
    { code: "import nonexistent_math_helper\n", blockedModule: "nonexistent_math_helper" },
    { code: "from scipy.spatial import ConvexHull\n", blockedModule: "scipy.spatial" },
    { code: "import bpy_extras\n", blockedModule: "bpy_extras" },
    { code: "try: import nonexistent_math_helper\nexcept ImportError:\n    pass\n", blockedModule: "nonexistent_math_helper" },
  ];
  for (const tc of unlistedSamples) {
    const check = checkBlenderPythonScriptSafety(tc.code, sha256Hex(Buffer.from(tc.code, "utf8")), { workshopScope: true });
    expect(check.ok, tc.code).toBe(false);
    expect(check.hasHighRiskViolation, tc.code).toBe(false);
    expect(check.firstRuleId, tc.code).toBe("workshop_forbidden_import");
    expect(check.firstBlockedModule, tc.code).toBe(tc.blockedModule);
  }

  // Sanitizer never leaks file paths or shell characters.
  expect(sanitizeBlockedModuleName("bpy_extras.io_utils")).toBe("bpy_extras.io_utils");
  expect(sanitizeBlockedModuleName("/Users/alice/secret.py")).toBeUndefined();
  expect(sanitizeBlockedModuleName("os; rm -rf /")).toBeUndefined();
  expect(sanitizeBlockedModuleName("../escape")).toBeUndefined();

  // Verify Layer-2 CPython AST guard matches Layer-1 on every single sample!
  const discovery = await discoverBlenderCli();
  if (!discovery.compatible || !discovery.realPath) return;
  const dir = await makeTempDir("pm-item312-ast-");
  const probePath = path.join(dir, "check_item312_ast.py");
  const pyCode = [
    BLENDER_PYTHON_AST_GUARD_SNIPPET,
    "import json",
    `allowed = ${JSON.stringify(allowedSamples)}`,
    `high_risk = ${JSON.stringify(highRiskSamples)}`,
    `unlisted = ${JSON.stringify(unlistedSamples)}`,
    "for src in allowed:",
    "    pm_verify_sandboxed_script_ast(src, None, workshop_scope=True)",
    "for tc in high_risk:",
    "    try:",
    "        pm_verify_sandboxed_script_ast(tc['code'], None, workshop_scope=True)",
    "        raise AssertionError('Expected AST_FORBIDDEN_IMPORT for: ' + tc['code'])",
    "    except PermissionError as exc:",
    "        msg = str(exc)",
    "        assert f\"AST_FORBIDDEN_IMPORT:{tc['blockedModule']}\" in msg, f'Got {msg} for {tc}'",
    "for tc in unlisted:",
    "    try:",
    "        pm_verify_sandboxed_script_ast(tc['code'], None, workshop_scope=True)",
    "        raise AssertionError('Expected AST_UNLISTED_WORKSHOP_IMPORT for: ' + tc['code'])",
    "    except PermissionError as exc:",
    "        msg = str(exc)",
    "        assert f\"AST_UNLISTED_WORKSHOP_IMPORT:{tc['blockedModule']}\" in msg, f'Got {msg} for {tc}'",
    "print('ITEM312_AST_ALIGNED_OK')",
  ].join("\n");
  await writeFile(probePath, pyCode, "utf8");
  const res = await runProcessCollect(
    discovery.realPath,
    ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", probePath],
    { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 30_000 },
  );
  expect(res.code, res.stderr || res.stdout).toBe(0);
  expect(res.stdout).toContain("ITEM312_AST_ALIGNED_OK");
}, 45_000);
