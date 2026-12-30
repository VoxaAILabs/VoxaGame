import { chromiumPlatformArgs, resolveChromiumBinary } from "@pressmake/playtest";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { extractZipEntries } from "../zip-export.js";
import { miniAdapters } from "./index.js";
import { MiB } from "./packages.js";

const source = `
const canvas = document.getElementById("screen");
const events = canvas.events = [];
canvas.addEventListener("pointerdown", p=>events.push(["down",p.pointerId,p.offsetX,p.offsetY]));
canvas.addEventListener("pointercancel", p=>events.push(["cancel",p.pointerId]));
canvas.addEventListener("touchstart", ()=>events.push(["duplicate"]));
const clip = new Audio("sound.wav");
clip.muted = true;
clip.play();
window.boots = (window.boots||0)+1;
canvas.inspect = async function() {
  const failures = [];
  for(let i=0;i<3;i++) {
    try { await fetch("remote.wav"); }
    catch(error) { failures.push(error.message); }
  }
  const [a,b] = await Promise.all([fetch("remote.wav"),fetch("remote.wav")]);
  const bytes = await a.arrayBuffer();
  new Uint8Array(bytes).fill(0);
  const xhr = new XMLHttpRequest();
  const local = await new Promise((resolve,reject)=>{
    xhr.open("GET","sound.wav");
    xhr.responseType="arraybuffer";
    xhr.onload=()=>resolve(new Uint8Array(xhr.response)[0]);
    xhr.onerror=reject;
    xhr.send();
  });
  let refused=0;
  for (const url of ["../secret","unknown.txt","https://cdn.example/other.wav"]) {
    try { await fetch(url); } catch { refused++; }
  }
  return {failures,local,refused,remote:await b.text(),boots:window.boots,
    safe:window.safeArea.left,menu:window.menu.right,dpr:devicePixelRatio};
};
`;

it.each(miniAdapters)(
  "retries failed $id subpackage and checks CDN, audio, DPR, and multi-touch in a browser worker",
  async (adapter) => {
    const origin = "https://cdn.example";
    const sound = "RIFF1234WAVEaudio";
    const { files, issues } = await adapter.withCdn({ origin, paths: ["remote.wav"] }).materialize({
      entries: new Map([
        ["index.html", Buffer.from('<canvas id="screen"></canvas><script type="module" src="start.js"></script>')],
        ["start.js", Buffer.from(source)],
        ["sound.wav", Buffer.from(sound)],
        ["remote.wav", Buffer.from(sound)],
        ["pad.bin", Buffer.alloc(4 * MiB)],
      ]),
      engineId: "phaser-2d",
      entry: "index.html",
      config: { domains: [origin], rightsConfirmed: true },
      revision: 1,
      artifactDigestHex: "a".repeat(64),
      signal: new AbortController().signal,
    });
    expect(issues.filter((i) => i.blocks.includes("export"))).toEqual([]);
    const project = extractZipEntries(files.get("game.zip")!);
    const factories = [...project]
      .filter(([key]) => key.endsWith(".js"))
      .map(([key, bytes]) => JSON.stringify(key) + ":function(module,require){\n" + bytes.toString() + "\n}")
      .join(",\n");
    const host = adapter === miniAdapters[0] ? "wx" : "tt";
    const worker = `
const callbacks={}, canvases=[], audio=[], reads=[];
let loads=0, downloads=0, retry, pending;
const ${host}={
  getWindowInfo:()=>({windowWidth:300,windowHeight:600,pixelRatio:3,safeArea:{left:8}}),
  getSystemInfoSync:()=>({windowWidth:300,windowHeight:600,pixelRatio:3,safeArea:{left:8}}),
  getMenuButtonBoundingClientRect:()=>({right:284}),
  createCanvas(){const c=new OffscreenCanvas(1,1);canvases.push(c);return c;},
  createInnerAudioContext(){return {play(){audio.push(this.volume);},pause(){audio.push("pause");}};},
  loadSubpackage(options){loads++;pending=options;},
  showModal(options){retry=options.success;},
  downloadFile(options){
    downloads++;
    options.success({statusCode:200,tempFilePath:"memory",redirected:downloads===3});
  },
  getFileSystemManager:()=>({readFile({filePath,success}){
    reads.push(filePath);
    const text = filePath!=="memory" ? "RIFF1234WAVEaudio" :
      downloads===1 ? "RIFF1234WAVEaudio!" : downloads===2 ? "RIFF1234WAVEaudio".replace("a","z") : "RIFF1234WAVEaudio";
    success({data:new TextEncoder().encode(text).buffer});
  }})
};
for(const name of ["TouchStart","TouchMove","TouchEnd","TouchCancel","Show","Hide"]) {
  ${host}["on"+name]=fn=>callbacks[name]=fn;
}
const modules={${factories}},cache={};
function load(file) {
  const module=cache[file]={exports:{}};
  modules[file](module,ref=>{
    const path=new URL(ref,"https://test.invalid/"+file).pathname.slice(1);
    return cache[path]?cache[path].exports:load(path);
  });
  return module.exports;
}
(async()=>{
  load("game.js");
  const bridge=cache["runtime/bridge.js"].exports;
  bridge.load();
  pending.fail(Error("Expected subpackage failure"));
  retry({confirm:true});
  load("packs/play/game.js");
  pending.success();
  load("packs/play/game.js");
  bridge.load();
  const screen=canvases[0];
  const result=await screen.inspect();
  const before=audio.length;
  const event={changedTouches:[{identifier:0,x:100,y:100},{identifier:8,x:200,y:250}]};
  callbacks.TouchStart(event);
  callbacks.TouchStart(event);
  callbacks.TouchCancel({changedTouches:[event.changedTouches[1]]});
  callbacks.Hide();
  callbacks.Show();
  callbacks.TouchStart({changedTouches:[event.changedTouches[0]]});
  callbacks.TouchCancel({});
  postMessage({...result,loads,downloads,reads,audio,before,events:screen.events});
})().catch(error=>postMessage({error:String(error.stack)}));
`;
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      args: chromiumPlatformArgs(),
      ...(executablePath && { executablePath }),
    });
    try {
      const page = await browser.newPage();
      await page.context().route("**/*", (route) => route.abort());
      const result = await page.evaluate(
        "new Promise((resolve,reject)=>{const worker=new Worker(URL.createObjectURL(new Blob([" +
          JSON.stringify(worker) +
          "],{type:'text/javascript'}))); worker.onmessage=e=>resolve(e.data);" +
          "worker.onerror=e=>reject(Error(e.message+' line '+e.lineno)); setTimeout(()=>reject(Error('Worker timeout')),8000)})",
      );
      expect(result).toEqual({
        loads: 2,
        boots: 1,
        downloads: 4,
        reads: ["memory", "memory", "memory", "packs/play/assets/sound.wav"],
        failures: ["CDN integrity mismatch", "CDN integrity mismatch", "CDN response rejected"],
        refused: 3,
        remote: sound,
        local: 82,
        dpr: 3,
        safe: 8,
        menu: 284,
        before: 0,
        audio: [0, "pause", 0],
        events: [
          ["down", 0, 300, 300],
          ["down", 8, 600, 750],
          ["cancel", 8],
          ["cancel", 0],
          ["down", 0, 300, 300],
          ["cancel", 0],
        ],
      });
    } finally {
      await browser.close();
    }
  },
  30_000,
);
