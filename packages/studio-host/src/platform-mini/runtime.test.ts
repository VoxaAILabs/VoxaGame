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
canvas.Audio = Audio;
clip.muted = true;
clip.play();
window.boots = (window.boots||0)+1;
canvas.inspect = async function() {
  const failures = [], audioFailures = [], errors = [];
  const remote = new Audio("remote.wav");
  remote.onerror = error => errors.push(error.message);
  for(let i=0;i<3;i++) {
    await Promise.all([
      fetch("remote.wav").catch(error=>failures.push(error.message)),
      remote.play().catch(error=>audioFailures.push(error.message))
    ]);
  }
  const [a,b] = await Promise.all([
    fetch("remote.wav"),fetch("remote.wav"),remote.play().catch(error=>audioFailures.push(error.message))
  ]);
  remote.src = "";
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
  return {failures,audioFailures,errors,local,refused,remote:await b.text(),boots:window.boots,
    safe:window.safeArea.left,menu:window.menu.right,dpr:devicePixelRatio};
};
`;

// Keep callbacks available even after destroy to simulate queued native events.
const audioProbe = `
const contexts=[], plays=[];
let volumeWrites=0, destroyed=0, visits=0, toasts=0;
function createInnerAudioContext() {
  const ends=[], errors=[];
  const ctx={
    onEnded(fn){ends.push(fn);},
    onError(fn){errors.push(fn);},
    end(){for(const fn of ends) fn();},
    fail(){for(const fn of errors) fn(Error("native audio failure"));},
    set volume(value){this.level=value; volumeWrites++;},
    play(){audio.push(this.level); plays.push([this.src,this.level,this.loop]);},
    pause(){audio.push("pause");},
    destroy(){
      if(this.destroyed) throw Error("Double destroy");
      this.destroyed=true;
      destroyed++;
    },
    listeners(){return [ends.length,errors.length];}
  };
  contexts.push(ctx);
  return ctx;
}
async function checkAudio(Audio) {
  const sync=Audio.prototype.sync;
  Audio.prototype.sync=function(){visits++; return sync.call(this);};
  const cdn=contexts.map(ctx=>[ctx.src,!!ctx.destroyed]);
  contexts[0].end();
  plays.length=toasts=0;
  const clip=new Audio("sound.wav");
  const events=[];
  for(const name of ["ended","error","canplaythrough"]) {
    clip.addEventListener(name,()=>events.push(name));
  }
  const snapshot=ctx=>({
    plays:plays.splice(0), events:events.splice(0), paused:clip.paused, retired:!!ctx.destroyed
  });
  await clip.play();
  const a=contexts.at(-1);
  clip.src="next.wav";
  await clip.play();
  const b=contexts.at(-1);
  a.end();
  a.fail();
  const switched=snapshot(a);
  b.end();
  await Promise.resolve();
  const ended={...snapshot(b),live:contexts.length-destroyed};

  clip.volume=0.35;
  clip.loop=true;
  clip.muted=true;
  await clip.play();
  const replay=contexts.at(-1);
  b.end();
  b.fail();
  clip.muted=false;
  callbacks.Hide();
  callbacks.Show();
  callbacks.Hide();
  clip.pause();
  callbacks.Show();
  const resumed={...snapshot(replay),fresh:replay!==b};
  await clip.play();
  replay.fail();
  replay.fail();
  replay.end();
  const failed=snapshot(replay);

  // A host call can also fail synchronously, outside the original play promise.
  await clip.play();
  const retry=contexts.at(-1);
  callbacks.Hide();
  retry.play=()=>{throw Error("resume failed");};
  callbacks.Show();
  const resumeFailure=snapshot(retry);

  // Discard a late rejection and a late success, even when the URL is reused.
  clip.src="missing.wav";
  const missing=clip.play();
  clip.src="remote.wav";
  const stale=clip.play();
  clip.src="";
  clip.src="remote.wav";
  await Promise.all([missing,stale,clip.play()]);
  const current=contexts.at(-1);
  clip.src="";
  current.end();
  current.fail();
  const cleared=snapshot(current);

  const start=contexts.length;
  let peak=0;
  for(let i=0;i<64;i++){
    await new Audio("sound.wav").play();
    peak=Math.max(peak,contexts.length-destroyed);
    contexts.at(-1).end();
  }
  volumeWrites=visits=0;
  callbacks.Hide();
  callbacks.Show();
  return {cdn,switched,ended,resumed,failed,resumeFailure,cleared,toasts,
    burst:{created:contexts.length-start,played:plays.length,peak,live:contexts.length-destroyed,visits,volumeWrites},
    singleListeners:contexts.every(ctx=>ctx.listeners().every(n=>n===1))};
}
`;

it.each(miniAdapters.flatMap((adapter) => [false, true].map((split) => ({ adapter, id: adapter.id, split }))))(
  "checks $id audio lifetime, CDN, DPR, and multi-touch in a browser worker (subpackage=$split)",
  async ({ adapter, split }) => {
    const origin = "https://cdn.example";
    const sound = "RIFF1234WAVEaudio";
    const entries = new Map([
      ["index.html", Buffer.from('<canvas id="screen"></canvas><script type="module" src="start.js"></script>')],
      ["start.js", Buffer.from(source)],
      ["sound.wav", Buffer.from(sound)],
      ["next.wav", Buffer.from("RIFF5678WAVEaudio")],
      ["remote.wav", Buffer.from(sound)],
    ]);
    if (split) entries.set("pad.bin", Buffer.alloc(4 * MiB));
    const { files, issues } = await adapter.withCdn({ origin, paths: ["remote.wav"] }).materialize({
      entries,
      engineId: "phaser-2d",
      entry: "index.html",
      config: { domains: [origin], rightsConfirmed: true },
      revision: 1,
      artifactDigestHex: "a".repeat(64),
      signal: new AbortController().signal,
    });
    expect(issues.filter((i) => i.blocks.includes("export"))).toEqual([]);
    const project = extractZipEntries(files.get("game.zip")!);
    expect(project.has("packs/play/game.js")).toBe(split);
    const factories = [...project]
      .filter(([key]) => key.endsWith(".js"))
      .map(([key, bytes]) => JSON.stringify(key) + ":function(module,require){\n" + bytes.toString() + "\n}")
      .join(",\n");
    const host = adapter.id === "wechat-minigame" ? "wx" : "tt";
    const worker = `
if (typeof document !== "undefined" || typeof window !== "undefined") throw Error("Unexpected DOM");
const callbacks={}, canvases=[], audio=[], reads=[];
${audioProbe}
let loads=0, downloads=0, retry, pending;
const ${host}={
  getWindowInfo:()=>({windowWidth:300,windowHeight:600,pixelRatio:3,safeArea:{left:8}}),
  getSystemInfoSync:()=>({windowWidth:300,windowHeight:600,pixelRatio:3,safeArea:{left:8}}),
  getMenuButtonBoundingClientRect:()=>({right:284}),
  createCanvas(){const c=new OffscreenCanvas(1,1);canvases.push(c);return c;},
  createInnerAudioContext,
  loadSubpackage(options){loads++;pending=options;},
  showModal(options){retry=options.success;},
  showToast(){toasts++;},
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
  if (${split}) {
    pending.fail(Error("Expected subpackage failure"));
    retry({confirm:true});
    load("packs/play/game.js");
    pending.success();
    load("packs/play/game.js");
  }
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
  const initial=audio.splice(0);
  const lifecycle=await checkAudio(screen.Audio);
  postMessage({...result,loads,downloads,reads,audio:initial,before,events:screen.events,lifecycle});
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
          "],{type:'text/javascript'}))); worker.onmessage=e=>e.data.error?reject(Error(e.data.error)):resolve(e.data);" +
          "worker.onerror=e=>reject(Error(e.message+' line '+e.lineno)); setTimeout(()=>reject(Error('Worker timeout')),8000)})",
      );
      const assets = split ? "packs/play/assets/" : "assets/";
      const failures = ["CDN integrity mismatch", "CDN integrity mismatch", "CDN response rejected"];
      expect(result).toEqual({
        loads: split ? 2 : 0,
        boots: 1,
        downloads: 4,
        reads: ["memory", "memory", "memory", assets + "sound.wav"],
        failures,
        audioFailures: failures,
        errors: failures,
        refused: 3,
        remote: sound,
        local: 82,
        dpr: 3,
        safe: 8,
        menu: 284,
        before: 0,
        audio: [0, "pause", 0],
        lifecycle: {
          cdn: [[assets + "sound.wav", false], ["memory", true]],
          switched: {
            plays: [[assets + "sound.wav", 1, false], [assets + "next.wav", 1, false]],
            events: ["canplaythrough", "canplaythrough"],
            paused: false,
            retired: true,
          },
          ended: { plays: [], events: ["ended"], paused: true, retired: true, live: 0 },
          resumed: {
            plays: [[assets + "next.wav", 0, true], [assets + "next.wav", 0.35, true]],
            paused: true,
            events: ["canplaythrough"],
            retired: false,
            fresh: true,
          },
          failed: {
            plays: [[assets + "next.wav", 0.35, true]],
            events: ["error"],
            paused: true,
            retired: true,
          },
          resumeFailure: {
            plays: [[assets + "next.wav", 0.35, true]],
            events: ["canplaythrough", "error"],
            paused: true,
            retired: true,
          },
          cleared: {
            plays: [["memory", 0.35, true]],
            events: ["canplaythrough"],
            paused: true,
            retired: true,
          },
          toasts: 2,
          burst: { created: 64, played: 64, peak: 1, live: 0, visits: 0, volumeWrites: 0 },
          singleListeners: true,
        },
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
