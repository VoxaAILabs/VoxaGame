import { expect, it } from "vitest";
import { buildDeterministicZip, verifyItchHtml5Zip } from "./zip-export.js";

// Each pair keeps a decoy beside the caller. Only the module requested by the
// browser (relative to lib.js, using the first invocation's map) is removed.
const beforeMap: Record<string, string> = {
  ordinary: 'const go=start;go()',
  viaObject: 'const {start:go}=window;go()',
  defaultParameter: 'function boot(fn=start){var start;fn()}boot()',
  defaultParameterAlias: 'const {start:go}=window;function boot(fn=go){var go;fn()}boot()',
  defaultParameterControl: 'function boot(fn=start){var other;fn()}boot()',
  destructuredDefault: 'function boot({start:go}=window){var window;go()}boot()',
  localReceiver: 'function boot(win){win.start()}boot(document.defaultView)',
  thisReceiver: 'function boot(){const {start:go}=this;go()}boot()',
  topDefaultView: 'const {start:go}=document.defaultView;go()',
  windowAlias: 'const win=window;const {start:go}=win;go()',
  localAlias: 'function boot(){const win=document.defaultView;win.start()}boot()',
  memberViaAlias: 'const w=globalThis;const go=w.start;go()',
  docParam: 'function boot(win){win.start()}const {defaultView:win}=window.document;if(typeof window!=="undefined")boot(win)',
  docParamControl: 'function boot(win){win.start()}const {defaultView:win}=document;if(typeof window!=="undefined")boot(win)',
  docLayer: 'const doc=window.document;const {defaultView:win}=doc;const {start:go}=win;go()',
  frameDefault: 'function boot(win=window.frames){win.start()}boot()',
  frameGuard: 'if(typeof window!=="undefined"){function boot(win=window.frames){win.start()}boot()}',
  frameControl: 'if(typeof window!=="undefined"){function boot(win=window){win.start()}boot()}',
  topGuard: 'function boot(win){win.start()}if(typeof window!=="undefined")boot(window.top)',
  topDirect: 'function boot(win){win.start()}boot(window.top)',
  docAlias: 'const {defaultView:win}=window.document;const {start:go}=win;go()',
  docGuard: 'const browser=typeof window!=="undefined";const {defaultView:win}=window.document;const {start:go}=win;go()',
  docControl: 'const browser=typeof window!=="undefined";const {defaultView:win}=document;const {start:go}=win;go()',
  nestedDefault: 'const {start:go}=document.defaultView;function boot({run=go}={}){var go;run()}boot()',
  typeReturned: 'const supported=typeof start()!=="undefined"',
  literalReceiver: 'const view=window.document.defaultView;function boot(win){win.start()}boot(view)',
  block: 'if(typeof window!=="undefined"){const {defaultView:win}=document;win.start()}',
  blockDirect: 'if(typeof window!=="undefined"){const win=document.defaultView;win.start()}',
  param: 'function mount({defaultView:win}){win.start()}if(typeof window!=="undefined")mount(document)',
  paramNoCheck: 'function mount({defaultView:win}){win.start()}mount(document)',
  paramView: 'function mount(win){win.start()}if(typeof window!=="undefined")mount(document.defaultView)',
  paramDefault: 'function mount({defaultView:win}=document){win.start()}if(typeof window!=="undefined")mount()',
  paramDefaultLocal: 'function mount({defaultView:win}=document){var document;win.start()}if(typeof window!=="undefined")mount()',
  callNull: 'function mount(){this.start()}mount.call(null)',
  callWin: 'function mount(){this.start()}mount.call(window)',
  applyAlias: 'function mount(run){run()}const args=[start];mount.apply(null,args)',
  applyInline: 'function mount(run){run()}mount.apply(null,[start])',
};
const afterMap: Record<string, [string, string]> = {
  bareOnly: ['', 'start()'],
  guard: ['const browser=typeof window!=="undefined"', 'start()'],
  guardAfter: ['', 'const browser=typeof window!=="undefined";start()'],
  guardedAlias: ['const {start:go}=window;const browser=typeof window!=="undefined"', 'go()'],
  guardControl: ['const browser=typeof navigator!=="undefined"', 'start()'],
  localParam: ['function boot(start){start()}boot(()=>{})', 'start()'],
  localOnly: ['function boot(win){win.start()}boot({start(){}})', 'start()'],
  deferredAlias: ['const {start:go}=self', 'go()'],
  simpleLate: ['const go=start', 'go()'],
  aliasTwice: ['const {start:go}=window', 'go();start()'],
  scopedPrefix: ['const {start:go}=window', 'go()'],
  nearDefinition: ['const {start:go}=window', 'go()'],
  fluent: ['class Sprite { init(){return this} } new Sprite().init()', 'start()'],
  fluentControl: ['class Sprite { init(){return true} } new Sprite().init()', 'start()'],
  ownReceiver: ['const sprite={init(){return this}};sprite.init()', 'start()'],
  ownLocal: ['function init(){const sprite={start(){return this}};sprite.start()}init()', 'start()'],
  ownBare: ['function init(){const sprite={start(){return true}};sprite.start()}init()', 'start()'],
  destructDoc: ['const {documentElement:{clientWidth}}=document', 'start()'],
  plainDoc: ['const {documentElement}=document', 'start()'],
  onlyTypeRoot: ['const b=typeof window.start==="function"', 'start()'],
  onlyTypeChain: ['const b=typeof window?.start==="function"', 'start()'],
  deferredFluent: ['', 'class Sprite { init(){return this} } new Sprite().init();start()'],
  chain: ['class Sprite { init(){return this} draw(){} } new Sprite().init().draw()', 'start()'],
  unused: ['class Sprite { init(){return this} }', 'start()'],
  unusedControl: ['class Sprite { init(){return true} }', 'start()'],
  optionalAbsent: ['function mount(win){win?.start?.()}mount(undefined)', 'start()'],
  optionalNull: ['function mount(win){win?.start?.()}mount(null)', 'start()'],
};

function checkPair(name: string, setup: string, run: string, early: boolean) {
  const relative = early || name === "nearDefinition";
  const original = "assets/defs/loose.mjs";
  const mapped = "assets/lib/album.mjs";
  const map = early ? { imports: { ["./" + original]: "./" + mapped } }
    : name === "scopedPrefix" ? { imports: { "box/": "./assets/other/" }, scopes: { "./assets/defs/": { "box/": "./assets/lib/" } } }
      : { imports: { "box/": "./assets/lib/" } };
  const files: Record<string, string> = {
    "index.html": '<script src="./assets/defs/lib.js"></script><script>' + setup +
      '</script><script defer src="./assets/entry.js"></script><script type=importmap>' + JSON.stringify(map) + '</script>',
    "assets/defs/lib.js": 'function start(){import("' + (relative ? "./loose.mjs" : "box/album.mjs") + '")}',
    "assets/entry.js": run,
    "assets/loose.mjs": 'export default "decoy"',
    "assets/other/album.mjs": 'export default "decoy"',
    [mapped]: 'export default "mapped"',
  };
  if (relative) files[original] = 'export default "original"';
  const verify = () => verifyItchHtml5Zip(buildDeterministicZip(
    Object.entries(files).map(([path, source]) => ({ path, data: Buffer.from(source) })),
  ));
  const required = relative ? original : mapped;
  expect(verify().referencedLocalAssets).toContain(required);
  delete files[required];
  expect(verify).toThrow(required);
}

it.each([...Object.keys(beforeMap), ...Object.keys(afterMap)])("verifies both packages for %s", name => {
  const early = Object.hasOwn(beforeMap, name);
  const [setup, run] = early ? [beforeMap[name]!, "start()"] : afterMap[name]!;
  checkPair(name, setup, run, early);
});

it.each([
  ["function mount(){this.start()} mount.call(window)", true],
  ["function mount(){'use strict';this?.start()} mount()", false],
  ["function mount(){this.start()} const run=mount.bind(window);run()", true],
  ["function mount(){this.start()} const run=mount.bind({start(){}});run()", false],
  ["const run=start.bind(window)", false],
  ["function mount(v=start()){} mount(1)", false],
  ["function mount(v=start()){} mount()", true],
  ["function mount(){this.start()} mount.apply({start(){}}, [])", false],
  ["class Widget { constructor(w){w.start()} } new Widget(self)", true],
  ["function mount(){const run=()=>this.start();run()} mount.call({start(){}})", false],
  ["function mount(){const run=()=>this.start();run()} mount.call(self)", true],
  ["function unused(){window.start()} const f=unused", false],
  ["const api={run:start}; api.run()", true],
  ["const [go]=[start];go()", true],
  ["function launch([go]){go()}launch([()=>{}])", false],
  ["const api={run(){return this},start(){}}; api.run().start()", false],
  ["const go = window?.start; go?.()", true],
  ["const browser = typeof window?.start?.() !== 'undefined'", true],
  ["opaque().other()", false],
  ["opaque().start()", true],
] as const)("limits uncertain calls to the associated function: %s", (setup, early) => {
  checkPair("receiver", setup, "start()", early);
});

it("keeps separate import map epochs for a synchronous wrapper and a ready callback", () => {
  const files = {
    "index.html": '<script src="./defs.js"></script>' +
      '<script type=importmap>{"imports":{"one/":"./early/"}}</script>' +
      '<script>function call(f){f()}call(first);document.addEventListener("DOMContentLoaded",second)</script>' +
      '<script type=importmap>{"imports":{"two/":"./late/"}}</script>',
    "defs.js": 'function first(){import("one/file.mjs")} function second(){import("two/file.mjs")}',
    "early/file.mjs": "export default 1",
    "late/file.mjs": "export default 2",
  };
  const zip = buildDeterministicZip(Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text) })));
  expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toEqual(expect.arrayContaining(["early/file.mjs", "late/file.mjs"]));
});
