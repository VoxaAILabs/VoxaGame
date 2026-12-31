import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromiumPlatformArgs, resolveChromiumBinary } from "@pressmake/playtest";
import { MOBILE_ANTI_ZOOM_GUARD_JS, hardenGameHtmlForMobilePlay } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { extractZipEntries } from "../zip-export.js";
import { miniAdapters } from "./index.js";

const setup = `
const canvas = document.querySelector("canvas");
const state = canvas.state = {ticks:0, hits:0, hidden:0, shown:0};
document.addEventListener("visibilitychange", () => document.hidden ? state.hidden++ : state.shown++);
fetch(new URL("./level.json",import.meta.url)).then(r=>r.json()).then(level=>state.goal=level.goal);
`;

// Build the real Phaser Canvas renderer, scene, input and graphics modules.
// Phaser's build-time feature switches are typeof expressions (as in its
// webpack DefinePlugin). The sealed inputs never need a webpack eval shim.
const phaser = `
import Game from "phaser/src/core/Game";
import "phaser/src/events/EventEmitter";
import "phaser/src/cameras/2d/CameraManager";
import "phaser/src/gameobjects/GameObjectCreator";
import "phaser/src/gameobjects/GameObjectFactory";
import "phaser/src/gameobjects/DisplayList";
import "phaser/src/gameobjects/UpdateList";
import "phaser/src/gameobjects/graphics/GraphicsFactory";
import "phaser/src/scene/ScenePlugin";
import "phaser/src/input/InputPlugin";
import "phaser/src/input/touch/TouchManager";
import "phaser/src/time/Clock";
import "phaser/src/loader/LoaderPlugin";
import "phaser/src/tweens/TweenManager";
import "phaser/src/data/DataManagerPlugin";
const Phaser = {Game};
new Phaser.Game({
  type:1, width:320, height:180, parent:"game", banner:false, audio:{noAudio:true},
  input:{mouse:false,keyboard:false,touch:true}, backgroundColor:0x102030,
  scene:{
    create() {
      this.player=this.add.graphics().fillStyle(0xffaa44).fillRect(-12,-12,24,24);
      this.player.setPosition(32,90);
      this.input.on("pointerdown", p=>{
        this.player.x=state.x=p.x;
        state.y=p.y;
        if (Math.abs(p.x-state.goal)<2) state.hits++;
      });
    },
    update() { state.ticks++; }
  }
});
`;

const three = `
import * as THREE from "three";
const renderer = new THREE.WebGLRenderer({preserveDrawingBuffer:true});
renderer.setSize(320,180,false);
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50,320/180,0.1,10);
camera.position.z=3;
scene.background = new THREE.Color(0x102030);
const player = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshNormalMaterial());
scene.add(player);
canvas.addEventListener("pointerdown", e=>{
  state.x=e.offsetX; state.y=e.offsetY;
  player.position.x=(state.x-160)/100;
  if (Math.abs(state.x-state.goal)<2) state.hits++;
});
function frame() {
  player.rotation.y=++state.ticks/20;
  renderer.render(scene,camera);
  requestAnimationFrame(frame);
}
frame();
`;

const catchGame = `
const ctx=canvas.getContext("2d");
let basket=60;
canvas.addEventListener("touchstart", e=>{basket=state.x=e.changedTouches[0].offsetX;state.y=e.changedTouches[0].offsetY;});
function frame() {
  const y=++state.ticks%160;
  if (y===150 && Math.abs(basket-state.goal)<16) state.score=(state.score||0)+1;
  ctx.fillStyle="#201535"; ctx.fillRect(0,0,320,180);
  ctx.fillStyle="#ffc448"; ctx.fillRect(state.goal||0,y,5,5);
  ctx.fillStyle="#70abff"; ctx.fillRect(basket-16,160,32,8);
  if (Math.abs(basket-state.goal)<2) state.hits=1;
  requestAnimationFrame(frame);
}
frame();
`;

const phaserSource = /[\\/]phaser[\\/]src[\\/].*\.js$/;

it("matches Phaser renderer sources on both Windows and POSIX before esbuild resolves phaser3spectorjs", () => {
  const renderer = "node_modules/phaser/src/renderer/webgl/WebGLRenderer.js";
  expect("D:\\" + renderer.replaceAll("/", "\\")).toMatch(phaserSource);
  expect("/workspace/" + renderer).toMatch(phaserSource);
  expect("/workspace/node_modules/phaser/dist/phaser.js").not.toMatch(phaserSource);
});

async function sample(engineId: "phaser-2d" | "three-3d", game: string) {
  const resolveDir = fileURLToPath(new URL("../../../engines/" + engineId, import.meta.url));
  const bundle = await build({
    stdin: { contents: setup + game, resolveDir },
    banner: { js: MOBILE_ANTI_ZOOM_GUARD_JS },
    write: false,
    bundle: true,
    format: "esm",
    target: "es2020",
    minifyWhitespace: true,
    minifySyntax: true,
    legalComments: "inline",
    plugins: [
      {
        name: "phaser-feature-switches",
        setup(builder) {
          builder.onLoad({ filter: phaserSource }, async (args) => ({
            contents: (await readFile(args.path, "utf8"))
              .replace(/\btypeof CANVAS_RENDERER\b/g, "true")
              .replace(
                /\btypeof (WEBGL_RENDERER|WEBGL_DEBUG|FEATURE_SOUND|PLUGIN_CAMERA3D|PLUGIN_FBINSTANT)\b/g,
                "false",
              ),
          }));
        },
      },
    ],
  });
  return new Map([
    [
      "index.html",
      Buffer.from(
        hardenGameHtmlForMobilePlay(
          '<!DOCTYPE html><html><head></head><body><div id="game"><canvas width="320" height="180"></canvas></div><script type="module" src="./assets/main.js"></script></body></html>',
          { includeInlineScript: false },
        ),
      ),
    ],
    ["assets/main.js", Buffer.from(bundle.outputFiles[0]!.contents)],
    ["assets/level.json", Buffer.from('{"goal":240}')],
  ]);
}

// There is no document or Window in a DedicatedWorker. Only the simulated
// platform owns native OffscreenCanvas, data-image decoding and local bytes.
function isolatedSource(zip: Buffer, host: "wx" | "tt") {
  const files = extractZipEntries(zip);
  const modules = [...files]
    .filter(([path]) => path.endsWith(".js"))
    .map(([path, data]) => JSON.stringify(path) + ": function(module,require){\n" + data.toString() + "\n}")
    .join(",\n");
  const assets = Object.fromEntries(
    [...files].filter(([path]) => path.endsWith("level.json")).map(([path, b]) => [path, b.toString()]),
  );
  return `
if (typeof document !== "undefined" || typeof window !== "undefined") throw Error("Unexpected DOM");
const assets = ${JSON.stringify(assets)};
const screens=[], callbacks={}, reads=[];
const nativeFetch=fetch;
const ${host} = {
  getSystemInfoSync:()=>({windowWidth:400,windowHeight:300,pixelRatio:2}),
  createCanvas(){
    const canvas = new OffscreenCanvas(1,1);
    screens.push(canvas);
    return canvas;
  },
  createImage(){
    return new class {
      set src(url) {
        if (!url.startsWith("data:")) throw Error("network access");
        nativeFetch(url).then(r=>r.blob()).then(blob=>createImageBitmap(blob)).then(bitmap=>{
          this.width=bitmap.width; this.height=bitmap.height; this.bitmap=bitmap; this.onload();
        }).catch(error=>{throw error});
      }
    };
  },
  getFileSystemManager:()=>({readFile({filePath,success,fail}) {
    reads.push(filePath);
    if (!(filePath in assets)) return fail(Error("missing asset"));
    success({data:new TextEncoder().encode(assets[filePath]).buffer});
  }})
};
const draw = OffscreenCanvasRenderingContext2D.prototype.drawImage;
OffscreenCanvasRenderingContext2D.prototype.drawImage = function(image,...rest) {
  return draw.call(this,image.bitmap || image,...rest);
};
for (const name of ["TouchStart","TouchMove","TouchEnd","TouchCancel","Show","Hide"]) {
  ${host}["on"+name] = callback=>callbacks[name]=callback;
}
const factories={${modules}}, cache={};
function start(path) {
  if (cache[path]) return cache[path].exports;
  const module=cache[path]={exports:{}};
  factories[path](module,ref=>start(new URL(ref,"https://local.invalid/"+path).pathname.slice(1)));
  return module.exports;
}
self.onunhandledrejection = e => postMessage({error:String(e.reason.stack||e.reason)});
start("game.js");
const screen=screens[0];
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(predicate) {
  for (let i=0;i<200;i++) { if(predicate()) return; await wait(20); }
  throw Error("Timeout "+JSON.stringify(screen.state));
}
(async()=>{
  const state=screen.state;
  await until(()=>state.goal===240 && state.ticks>4);
  const probe=new OffscreenCanvas(320,180).getContext("2d");
  probe.drawImage(screen,0,0);
  const colors=new Set(new Uint32Array(probe.getImageData(0,0,320,180).data.buffer)).size;
  const idle=state.hits;
  callbacks.TouchStart({changedTouches:[{identifier:7,clientX:300,clientY:112.5}]});
  await until(()=>state.hits>0);
  callbacks.Hide();
  const paused=state.ticks;
  await wait(90);
  const delta=state.ticks-paused;
  callbacks.Show();
  await until(()=>state.ticks>paused+2);
  postMessage({...state, idle, delta, colors, reads, canvases:screens.length});
})().catch(error=>postMessage({error:error.stack}));
`;
}

it.each([
  ["phaser-orbit", "phaser-2d", phaser],
  ["three-cube", "three-3d", three],
  ["catch", "phaser-2d", catchGame],
] as const)(
  "plays %s from both deterministic MiniGame archives without a DOM",
  async (title, engineId, game) => {
    const entries = await sample(engineId, game);
    const input = {
      entries,
      engineId,
      entry: "index.html",
      config: { title },
      artifactDigestHex: "a".repeat(64),
      signal: new AbortController().signal,
      revision: 1,
    };
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      args: [...chromiumPlatformArgs(), "--enable-unsafe-swiftshader"],
      ...(executablePath && { executablePath }),
    });
    try {
      for (const adapter of miniAdapters) {
        const host = adapter.id === "wechat-minigame" ? "wx" : "tt";
        const { files, issues } = await adapter.materialize(input);
        expect(issues.filter((i) => i.blocks.includes("export"))).toEqual([]);
        const zip = files.get("game.zip")!;
        const second = await adapter.materialize(input);
        expect(zip.equals(second.files.get("game.zip")!)).toBe(true);
        const page = await browser.newPage();
        await page.context().route("**/*", (route) => route.abort());
        const result = await page.evaluate<Record<string, number | string>>(
          "new Promise((resolve,reject)=>{const worker=new Worker(URL.createObjectURL(new Blob([" +
            JSON.stringify(isolatedSource(zip, host)) +
            "],{type:'text/javascript'})));" +
            "worker.onmessage=e=>resolve(e.data);worker.onerror=e=>reject(Error(e.message+' line '+e.lineno));" +
            "setTimeout(()=>reject(Error('Worker timeout')),15000)})",
        );
        await page.close();
        console.info(title, host, sha256Hex(zip), result);
        expect(result).toMatchObject({
          idle: 0,
          hits: 1,
          hidden: 1,
          shown: 1,
          delta: 0,
          goal: 240,
          reads: ["assets/level.json"],
        });
        // The 400 x 300 display has a 37.5 px bar above the 16:9 playfield.
        expect(result.x).toBeCloseTo(240, 0);
        expect(result.y).toBeCloseTo(60, 0);
        expect(result.colors).toBeGreaterThan(1);
        if (game === phaser) expect(result.canvases).toBeGreaterThan(1);
      }
    } finally {
      await browser.close();
    }
  },
  120_000,
);
