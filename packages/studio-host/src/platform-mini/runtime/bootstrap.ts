import type { CompiledGame } from "../compiler.js";
import type { MiniTarget } from "../preflight.js";
import { canvasRuntime } from "./canvas.js";
import { inputRuntime } from "./input.js";
import { digestRuntime, downloadRuntime, ioRuntime, mediaRuntime } from "./io.js";
import { lifecycleRuntime } from "./lifecycle.js";

// Explicit lexical bindings keep browser shims private to the game. The
// require calls in generated code are static for both developer tools.
const bindings = [
  "window",
  "self",
  "globalThis",
  "document",
  "navigator",
  "screen",
  "location",
  "performance",
  "devicePixelRatio",
  "innerWidth",
  "innerHeight",
  "getComputedStyle",
  "Image",
  "Audio",
  "Request",
  "HTMLImageElement",
  "HTMLCanvasElement",
  "HTMLElement",
  "CanvasRenderingContext2D",
  "WebGLRenderingContext",
  "PointerEvent",
  "URL",
  "fetch",
  "XMLHttpRequest",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "addEventListener",
  "removeEventListener",
];
const shadows = [
  "importScripts",
  "wx",
  "tt",
  "GameGlobal",
  "require",
  "module",
  "exports",
  "process",
  "WebSocket",
  "Worker",
  "global",
  "requirePlugin",
  "requireMiniProgram",
];

const loader = String.raw`
let started = false, loading = false;
function run(entry) {
  if (started) return;
  started = true;
  try { entry.call(win, ...bindings.map(key => win[key])); }
  catch (error) { surfaceError(error); throw error; }
}
function load() {
  if (started || loading) return;
  if (!host.loadSubpackage) throw Error("Update MiniGame runtime for subpackage support");
  loading = true;
  if (host.showLoading) host.showLoading({title:"Loading game"});
  function done() {
    loading = false;
    if (host.hideLoading) host.hideLoading();
  }
  function fail(error) {
    done();
    surfaceError(error);
    if (host.showModal) host.showModal({
      title:"Game download failed", content:"Retry loading the play package?",
      success:answer => { if (answer.confirm) load(); }
    });
    else throw error;
  }
  const task = host.loadSubpackage({name:"play", fail, success() {
    done();
    // A normal MiniGame package executes game.js before success.
    if (!started) fail(Error("Missing play entry"));
  }});
  if (task && task.onProgressUpdate && host.showLoading) task.onProgressUpdate(event => {
    if (loading && Number.isFinite(event.progress)) host.showLoading({title:"Loading " + event.progress + "%"});
  });
}
module.exports = {load, run};
`;

export function bootstrap(game: CompiledGame, target: MiniTarget, title: string, split: boolean, cdn: boolean) {
  const host = target === "wechat-minigame" ? "wx" : "tt";
  const bridge = [
    '"use strict";',
    "const host = " + host + ";",
    "const surface = " + JSON.stringify({ ...game.surface, title }) + ";",
    "const bindings = " + JSON.stringify(bindings) + ";",
    canvasRuntime,
    ioRuntime,
    cdn ? digestRuntime + downloadRuntime : 'function download() { throw Error("Local assets only"); }',
    mediaRuntime,
    inputRuntime,
    lifecycleRuntime,
    loader,
  ].join("\n");
  const prefix = split ? "../../" : "../";
  const entry =
    'require("' +
    prefix +
    'runtime/bridge.js").run(function(' +
    [...bindings, ...shadows].join(",") +
    '){\n"use strict";\n' +
    game.script +
    "\n});\n";
  return new Map<string, Buffer>([
    [
      "game.js",
      Buffer.from(
        split
          ? 'require("./runtime/bridge.js").load();\n'
          : 'require("./runtime/bridge.js");\nrequire("./app/main.js");\n',
      ),
    ],
    ["runtime/bridge.js", Buffer.from(bridge)],
    [split ? "packs/play/game.js" : "app/main.js", Buffer.from(entry)],
  ]);
}
