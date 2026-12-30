// This code runs only in the exported CommonJS runtime, never in Studio.
export const canvasRuntime = String.raw`
const info = host.getWindowInfo ? host.getWindowInfo() : host.getSystemInfoSync();
const width = info.windowWidth, height = info.windowHeight, dpr = info.pixelRatio || 1;
const safeArea = info.safeArea || {left:0, top:0, right:width, bottom:height, width, height};
const menu = host.getMenuButtonBoundingClientRect ? host.getMenuButtonBoundingClientRect() : null;
const listeners = new WeakMap();
function eventTarget(target) {
  const types = new Map();
  listeners.set(target, types);
  target.addEventListener = (type, callback, options) => {
    if (!callback) return;
    if (!types.has(type)) types.set(type, new Map());
    types.get(type).set(callback, !!(options && options.once));
  };
  target.removeEventListener = (type, callback) => {
    if (types.has(type)) types.get(type).delete(callback);
  };
  target.dispatchEvent = event => {
    event.currentTarget = target;
    if (!event.target) event.target = target;
    const callbacks = types.get(event.type);
    if (callbacks) for (const [fn, once] of [...callbacks]) {
      if (once) callbacks.delete(fn);
      if (typeof fn === "function") fn.call(target, event);
      else fn.handleEvent(event);
    }
    const handler = target["on" + event.type];
    if (typeof handler === "function") handler.call(target, event);
    return !event.defaultPrevented;
  };
  return target;
}
function bounds(w, h, left=0, top=0) {
  return {left, top, x:left, y:top, width:w, height:h, right:left+w, bottom:top+h};
}
function element(tag) {
  const children = [], attrs = Object.create(null);
  return eventTarget({
    tagName:tag.toUpperCase(), nodeName:tag.toUpperCase(), nodeType:1, children, style:{},
    clientWidth:width, clientHeight:height, offsetWidth:width, offsetHeight:height,
    getBoundingClientRect: () => bounds(width, height),
    setAttribute(key, value) { attrs[key] = String(value); },
    getAttribute(key) { return attrs[key] || null; },
    removeAttribute(key) { delete attrs[key]; },
    appendChild(child) {
      if (!children.includes(child)) children.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child) {
      const i = children.indexOf(child);
      if (i !== -1) children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    contains(child) { return this === child || children.some(c => c === child || c.contains && c.contains(child)); }
  });
}
const win = eventTarget({
  innerWidth:width, innerHeight:height, outerWidth:width, outerHeight:height, devicePixelRatio:dpr,
  safeArea, menu, screen:{width,height,orientation:{type:width>height?"landscape-primary":"portrait-primary"}},
  navigator:{userAgent:"MiniGame Mobile", appVersion:"MiniGame", platform:info.platform || "mobile", maxTouchPoints:10},
  location:{href:"mini:///"+surface.entry, protocol:"mini:", origin:"mini://"}, pageXOffset:0, pageYOffset:0,
  ontouchstart:null, focus() { this.dispatchEvent({type:"focus"}); },
  getComputedStyle(node) { return node.style; },
  performance:typeof performance === "undefined" ? {now:()=>Date.now()} : performance,
  PointerEvent:class PointerEvent {}, CanvasRenderingContext2D:class CanvasRenderingContext2D {},
  WebGLRenderingContext:class WebGLRenderingContext {},
  HTMLCanvasElement:class HTMLCanvasElement { static [Symbol.hasInstance](value) { return !!value && value.tagName==="CANVAS"; } },
  HTMLElement:class HTMLElement { static [Symbol.hasInstance](value) { return !!value && value.nodeType===1; } }
});
win.window = win.self = win.globalThis = win.parent = win.top = win;
const root = element("div");
root.id = surface.root;
const doc = win.document = eventTarget({
  body:element("body"), documentElement:element("html"), head:element("head"),
  title:surface.title, defaultView:win, readyState:"complete", hidden:false, visibilityState:"visible",
  getElementById(id) {
    return id && id === surface.canvasId ? screenCanvas : id === root.id ? root : null;
  },
  querySelector(q) {
    return q === "canvas" ? screenCanvas : q[0] === "#" ? this.getElementById(q.slice(1)) :
      q === "body" ? this.body : null;
  },
  createElement(tag) {
    switch (tag.toLowerCase()) {
      case "canvas": return prepareCanvas(host.createCanvas(), false);
      case "img": return new win.Image();
      case "audio": return new win.Audio();
      case "video": case "div": case "span": case "style": return element(tag);
      default: throw Error("Unsupported mini game element: " + tag);
    }
  },
  createElementNS(ns, tag) { return this.createElement(tag); },
  phaser(options) {
    const config = Object.assign({}, options, {canvas:screenCanvas});
    if (!config.type) config.type = 1;
    return config;
  },
  three(options) { return Object.assign({}, options, {canvas:screenCanvas}); }
});
function prepareCanvas(canvas, display) {
  const base = element("canvas");
  for (const name of Object.keys(base)) if (!(name in canvas)) canvas[name] = base[name];
  eventTarget(canvas);
  canvas.ownerDocument = doc;
  canvas.getBoundingClientRect = () => {
    if (!display) return bounds(canvas.width, canvas.height);
    const scale = Math.min(width / canvas.width, height / canvas.height);
    const w = canvas.width * scale, h = canvas.height * scale;
    return bounds(w, h, (width-w)/2, (height-h)/2);
  };
  if (display) {
    canvas.width = surface.width || Math.round(width * dpr);
    canvas.height = surface.height || Math.round(height * dpr);
    canvas.id = surface.canvasId;
  }
  return canvas;
}
const screenCanvas = win.canvas = prepareCanvas(host.createCanvas(), true);
doc.documentElement.appendChild(doc.body);
doc.body.appendChild(root);
root.appendChild(screenCanvas);
`;
