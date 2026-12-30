// Embedded from packages/three-runtime/src/asset-digest.ts. MiniGame VMs can
// lack crypto.subtle, including in the download success callback.
export const digestRuntime = String.raw`
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function sha256HexBytes(input) {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    const len = data.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const paddedLen = Math.ceil((len + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(data);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitLenHi, false);
    view.setUint32(paddedLen - 4, bitLenLo, false);
    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++)
            w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
            const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + t1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}
`;

export const ioRuntime = String.raw`
const files = require("./files.js");

function normalize(raw, base=win.location.href) {
  const value = String(raw);
  if (/^https:\/\//.test(value)) return value;
  if (/^mini:\/\/\//.test(value)) return value;
  if (/^[\/\\]|:|[%?#]/.test(value)) throw Error("Invalid asset path");
  const parts = String(base).slice(8).split("/");
  parts.pop();
  for (const part of value.split("/")) {
    if (part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw Error("Outside package");
      parts.pop();
    } else parts.push(part);
  }
  return "mini:///" + parts.join("/");
}
win.URL = class URL {
  constructor(raw, base) {
    this.href = normalize(raw, base);
    this.pathname = this.href.replace(/^[a-z]+:\/\/[^/]*/, "");
  }
  toString() { return this.href; }
};
function lookup(raw) {
  const url = normalize(raw);
  const item = url.startsWith("mini:///") ? files[url.slice(8)] : Object.values(files).find(f => f.url === url);
  if (!item) throw Error("Asset is not in runtime/files.js");
  return item;
}
function read(path) {
  return new Promise((resolve,reject) => host.getFileSystemManager().readFile({
    filePath:path, success:res => resolve(res.data), fail:reject
  }));
}
`;

export const downloadRuntime = String.raw`
const downloads = new Map();
function download(item) {
  if (!downloads.has(item.url)) {
    const request = new Promise((resolve,reject) => {
      let task;
      const timer = setTimeout(() => {
        reject(Error("CDN timeout"));
        if (task && task.abort) task.abort();
      }, 15000);
      task = host.downloadFile({
        url:item.url, timeout:15000, redirect:"error",
        success(result) {
          clearTimeout(timer);
          if (result.statusCode !== 200 || result.finalUrl && result.finalUrl !== item.url ||
              result.url && result.url !== item.url || result.redirected) return reject(Error("CDN response rejected"));
          resolve(result.tempFilePath);
        },
        fail(error) { clearTimeout(timer); reject(error); }
      });
    }).then(async path => {
      const data = await read(path);
      if (data.byteLength !== item.bytes || sha256HexBytes(data) !== item.sha256) throw Error("CDN integrity mismatch");
      return {path,data};
    }).catch(error => { downloads.delete(item.url); throw error; });
    downloads.set(item.url, request);
  }
  return downloads.get(item.url);
}
`;

export const mediaRuntime = String.raw`
async function mediaPath(value) {
  if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(value)) return value;
  const item = lookup(value);
  return item.path || (await download(item)).path;
}
function decode(data) {
  if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(data);
  const bytes = new Uint8Array(data);
  let encoded = "";
  for (const byte of bytes) encoded += "%" + byte.toString(16).padStart(2,"0");
  return decodeURIComponent(encoded);
}
win.Request = class Request {
  constructor(url, init={}) { this.url = String(url.url || url); this.method = init.method || url.method || "GET"; }
};
win.fetch = async (url, options={}) => {
  if ((options.method || url.method || "GET").toUpperCase() !== "GET") throw Error("Read only");
  const item = lookup(url.url || url);
  const data = item.path ? await read(item.path) : (await download(item)).data;
  if (data.byteLength !== item.bytes) throw Error("Incorrect asset length");
  return {
    ok:true, status:200, url:String(url.url || url),
    headers:{get:key => key.toLowerCase() === "content-length" ? String(item.bytes) : null},
    arrayBuffer:async () => data.slice(0), text:async () => decode(data), json:async () => JSON.parse(decode(data))
  };
};
win.XMLHttpRequest = class XMLHttpRequest {
  constructor() { eventTarget(this); this.readyState = 0; }
  open(method,url,async=true) {
    if (method !== "GET" || !async) throw Error("Only asynchronous GET is supported");
    this.url = url;
    this.readyState = 1;
    this.dispatchEvent({type:"readystatechange"});
  }
  abort() { this.aborted = true; this.dispatchEvent({type:"abort"}); }
  async send() {
    let error;
    try {
      const response = await win.fetch(this.url);
      if (this.responseType === "arraybuffer") this.response = await response.arrayBuffer();
      else if (this.responseType === "json") this.response = await response.json();
      else if (!this.responseType || this.responseType === "text") this.response = this.responseText = await response.text();
      else throw Error("Unsupported response type");
      this.status = 200;
    } catch (e) { error = e; this.status = 0; }
    if (this.aborted) return;
    this.readyState = 4;
    this.dispatchEvent({type:"readystatechange"});
    this.dispatchEvent({type:error?"error":"load", error});
    this.dispatchEvent({type:"loadend"});
  }
};
win.Image = function Image() {
  const image = host.createImage();
  let obj = image, descriptor, source;
  while (obj && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(obj,"src");
    obj = Object.getPrototypeOf(obj);
  }
  if (!descriptor || !descriptor.set) throw Error("Image source binding unavailable");
  if (!image.addEventListener) {
    image.addEventListener = (name,fn) => { image["on"+name] = fn; };
    image.removeEventListener = (name,fn) => { if (image["on"+name] === fn) image["on"+name] = null; };
  }
  Object.defineProperty(image,"src",{
    configurable:true, get:() => source,
    set(value) {
      source = value;
      mediaPath(value).then(path => {
        if (source === value) descriptor.set.call(image,path);
      }).catch(error => {
        if (image.onerror) image.onerror(error);
        else surfaceError(error);
      });
    }
  });
  return image;
};
win.HTMLImageElement = win.Image;
const sounds = new Set();
let unlocked = false;
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  for (const sound of sounds) sound.sync();
}
win.Audio = class Audio {
  constructor(url) {
    eventTarget(this);
    this.sourceVersion = 0;
    this.volume = 1;
    this.paused = true;
    this.muted = false;
    this.loop = false;
    if (url) this.src = url;
  }
  canPlayType(type) { return host.createInnerAudioContext && /^audio\/(mpeg|mp4|wav)/.test(type) ? "maybe" : ""; }
  set src(value) {
    this.release();
    this.source = value;
    if (value) this.prepare();
  }
  get src() { return this.source; }
  release() {
    // Invalidate queued callbacks before destroy, including replays of the same URL.
    this.sourceVersion++;
    sounds.delete(this);
    const native = this.native;
    this.native = this.ready = null;
    this.paused = true;
    this.playing = false;
    if (native) {
      if (native.destroy) native.destroy();
      else native.pause();
    }
  }
  prepare() {
    if (this.ready) return this.ready;
    const version = this.sourceVersion;
    this.ready = mediaPath(this.source).then(path => {
      if (version !== this.sourceVersion) return;
      if (!host.createInnerAudioContext) throw Error("Audio unsupported");
      const native = this.native = host.createInnerAudioContext();
      if (native.onEnded) native.onEnded(() => {
        if (version !== this.sourceVersion) return;
        this.release();
        this.dispatchEvent({type:"ended"});
      });
      if (native.onError) native.onError(error => this.nativeError(version, error));
      native.src = path;
      this.sync();
      if (version === this.sourceVersion) this.dispatchEvent({type:"canplaythrough"});
    }).catch(error => {
      if (version !== this.sourceVersion) return;
      this.release();
      if (this.onerror) this.onerror(error);
      else surfaceError(error);
      throw error;
    });
    // Setting src preloads even if nobody calls play() to observe the rejection.
    this.ready.catch(() => {});
    return this.ready;
  }
  nativeError(version, error) {
    if (version !== this.sourceVersion) return;
    this.release();
    this.dispatchEvent({type:"error", error});
    surfaceError(error);
  }
  set loop(value) { this.repeat = value; this.sync(); }
  get loop() { return this.repeat; }
  set volume(value) { this.level = value; this.sync(); }
  get volume() { return this.level; }
  set muted(value) { this.silent = value; this.sync(); }
  get muted() { return this.silent; }
  sync() {
    const { native, sourceVersion } = this;
    if (!native) return;
    try {
      native.loop = this.loop;
      native.volume = this.muted ? 0 : this.volume;
      const play = !hidden && unlocked && !this.paused;
      if (play === this.playing || sourceVersion !== this.sourceVersion) return;
      this.playing = play;
      if (play) native.play();
      else native.pause();
    } catch (error) {
      this.nativeError(sourceVersion, error);
    }
  }
  play() {
    if (!this.source) return Promise.resolve();
    // Only user intent controls lifecycle membership. Hide suspends until show.
    this.paused = false;
    sounds.add(this);
    const ready = this.prepare();
    this.sync();
    return ready;
  }
  pause() {
    this.paused = true;
    sounds.delete(this);
    this.sync();
  }
};
`;
