import { expect, it } from "vitest";
import { PlatformIssueSchema } from "@pressmake/protocol";
import { compileGame } from "./compiler.js";

const html = '<canvas id="view"></canvas><script type="module" src="js/start.js"></script>';
const main = 'document.getElementById("view").getContext("2d").fillRect(0,0,10,10);';
function compile(files: Record<string, string>, signal = new AbortController().signal) {
  return compileGame(
    {
      entries: new Map(
        Object.entries({ "index.html": html, "js/start.js": main, ...files }).map(([key, value]) => [
          key,
          Buffer.from(value),
        ]),
      ),
      engineId: "phaser-2d",
      entry: "index.html",
      config: {},
      signal,
      revision: 1,
      artifactDigestHex: "a".repeat(64),
    },
    { target: "wechat-minigame", domains: [] },
  );
}

it("lowers a sealed cyclic ESM graph including lazy edges and module-relative assets", async () => {
  const result = await compile({
    "js/start.js": main + 'import { a } from "./a.js"; window.asset = a(); import("./late.js");',
    "js/a.js": '/*! keep notice */ import { b } from "./b.js"; export function a(){return b()}',
    "js/b.js": 'import "./a.js"; export function b(){return new URL("../media/file.png",import.meta.url)}',
    "js/late.js": "window.loaded=true",
    "media/file.png": "sample",
  });
  if (Array.isArray(result)) throw Error(JSON.stringify(result));
  expect(result.script).toContain("mini:///js/b.js");
  expect(result.script).toContain("keep notice");
  expect(result.script).toContain("loaded");
  expect(result.script).not.toMatch(/import\.meta|import\(|\brequire\(/);
  expect(result.groups).toContainEqual(["js/a.js", "js/b.js"]);
  expect([...result.assets.keys()]).toEqual(["media/file.png"]);
});

it.each([
  ["extra.htm", "", "MULTI_HTML"],
  ["index.html", "<button>Play</button>" + html, "DOM_UI"],
  ["index.html", "<canvas></canvas>" + html, "MULTIPLE_CANVASES"],
  ["index.html", '<script type="module" src="https://evil.example/go.js"></script>', "UNSEALED_MODULE"],
  ["style.css", "body{background:url(//unapproved.example/p.png)}", "DOM_CSS"],
  ["data/game.pck", "", "WASM_OR_PCK"],
  ["game.wasm", "", "WASM_OR_PCK"],
  ["js/start.js", 'document.createElement("button")', "DOM_UI"],
  ["js/start.js", 'root.innerHTML="<button>Start</button>"', "DOM_UI"],
  ["js/start.js", 'fetch("missing.dat")', "UNSEALED_ASSET"],
  ["js/start.js", 'new Worker("game.js")', "WEB_WORKER"],
  ["js/start.js", "new SharedArrayBuffer(8)", "ISOLATION_REQUIRED"],
  ["js/start.js", "navigator.gpu.requestAdapter()", "WEBGPU"],
  ["js/start.js", "new THREE.WebGPURenderer()", "WEBGPU"],
  ["js/start.js", 'import "acorn"', "UNSEALED_MODULE"],
  ["js/start.js", 'import "phaser3spectorjs"', "UNSEALED_MODULE"],
  ["js/start.js", 'import "D:\\\\node_modules\\\\phaser\\\\src\\\\renderer\\\\webgl\\\\WebGLRenderer.js"', "UNSEALED_MODULE"],
  ["js/start.js", 'import "file:///outside.js"', "UNSEALED_MODULE"],
  ["js/start.js", 'import "/outside.js"', "UNSEALED_MODULE"],
  ["js/start.js", 'import "../../outside.js"', "UNSEALED_MODULE"],
  ["js/start.js", 'import("./missing.js")', "UNSEALED_MODULE"],
  ["js/start.js", "import(window.mod)", "DYNAMIC_IMPORT"],
  ["js/start.js", 'new URL("../unknown.png",import.meta.url)', "UNSEALED_ASSET"],
  ["js/start.js", 'require("fs")', "UNSEALED_MODULE"],
  ["js/start.js", "console.log(import.meta.env)", "IMPORT_META"],
  ["js/start.js", 'console.log("no canvas")', "CANVAS_BINDING"],
])("reports %s %s as %s with web fallback", async (relativePath, code, expected) => {
  const result = await compile({ [relativePath]: code });
  expect(PlatformIssueSchema.array().parse(result)).toContainEqual(
    expect.objectContaining({
      code: expected,
      relativePath,
      fixKey: "platform.exportWebInstead",
      blocks: expect.arrayContaining(["export"]),
    }),
  );
});

it("reports a forbidden dependency by its own path, before tree shaking", async () => {
  const result = await compile({
    "js/start.js": main + 'import "./hidden.js"',
    "js/hidden.js": "if(false) eval('evil')",
  });
  expect(result).toContainEqual(expect.objectContaining({ relativePath: "js/hidden.js", code: "DYNAMIC_CODE" }));
});

it("honors cancellation before compilation", async () => {
  await expect(compile({}, AbortSignal.abort())).rejects.toThrow();
});
