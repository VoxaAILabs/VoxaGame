import { expect, it } from "vitest";
import { buildDeterministicZip, verifyItchHtml5Zip } from "./zip-export.js";
import { playOfflineZip } from "./test-support/offline-zip-browser.js";

function archive(files: Record<string, string>) {
  return buildDeterministicZip(Object.entries(files).map(([path, source]) => ({ path, data: Buffer.from(source) })));
}

const galleryMap = '<script type=importmap>{"imports":{"gallery/":"./images/"}}</script>';
const library = '<script src="./scripts/lib.js"></script>';
const runner = '<script defer src="./start.js"></script>';
const helper = 'function launch(){import("gallery/album.mjs").then(m=>document.title=m.title).catch(()=>document.title="MISSING")}';

function remappedGame(early: string, late: string, original: boolean) {
  const map = '<script type=importmap>{"imports":{"./scripts/a.mjs":"./b.mjs"}}</script>';
  return archive({
    "index.html": library + "<script>" + early + "</script>" + runner + map,
    "scripts/lib.js": 'window.out=[];function launch(){import("./a.mjs").then(m=>out.push(m.default)).catch(()=>out.push("MISSING"))}',
    "start.js": late,
    "b.mjs": 'export default "B"',
    ...(original ? { "scripts/a.mjs": 'export default "A"' } : {}),
  });
}

it.each([
  "function boot(fn=launch){var launch;fn()}boot()",
  "const {launch:go}=window;function boot(fn=go){var go;fn()}boot()",
  "function boot({launch:go}=window){var window;go()}boot()",
  "function boot(win){win.launch()}boot(document.defaultView)",
  "function boot(){const win=document.defaultView;win.launch()}boot()",
  "function boot(){const {launch:go}=this;go()}boot()",
  "const {launch:go}=document.defaultView;go()",
  "const {defaultView:win}=document;const {launch:go}=win;go()",
  "typeof launch()",
])("retains a possible early global call across scopes: %s", early => {
  expect(verifyItchHtml5Zip(remappedGame(early, "launch()", true)).referencedLocalAssets).toContain("scripts/a.mjs");
  expect(() => verifyItchHtml5Zip(remappedGame(early, "launch()", false))).toThrow("scripts/a.mjs");
});

it.each([
  ["const browser=typeof window!=='undefined'", "launch()"],
  ["const supported=typeof window.launch==='function'", "launch()"],
  ["", "const browser=typeof window!=='undefined';launch()"],
  ["const {launch:go}=window;const browser=typeof window!=='undefined'", "go()"],
  ["function boot(win){win.launch()}boot({launch(){}})", "launch()"],
  ["function boot(fn=()=>{}){var launch;fn()}boot()", "launch()"],
])("proves the only call is deferred despite a read or a local receiver: %s %s", (early, late) => {
  const game = (complete: boolean) => archive({
    "index.html": library + "<script>" + early + "</script>" + runner + galleryMap,
    "scripts/lib.js": helper, "start.js": late,
    ...(complete ? { "images/album.mjs": "export const title='ok'" } : {}),
  });
  expect(verifyItchHtml5Zip(game(true)).referencedLocalAssets).toContain("images/album.mjs");
  expect(() => verifyItchHtml5Zip(game(false))).toThrow("images/album.mjs");
});

it("keeps the original URL after an early destructured call and a later defer call", async () => {
  for (const original of [true, false]) {
    const zip = remappedGame("const {launch:go}=window;go()", "launch()", original);
    const requests = await playOfflineZip(zip, async page => {
      await page.waitForFunction(() => (globalThis as { out?: string[] }).out?.length === 2);
      expect(await page.evaluate(() => (globalThis as { out?: string[] }).out)).toEqual(original ? ["A", "A"] : ["MISSING", "MISSING"]);
    });
    expect(requests.find(r => r.file === "scripts/a.mjs")?.status).toBe(original ? 200 : 404);
    if (original) expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("scripts/a.mjs");
    else expect(() => verifyItchHtml5Zip(zip)).toThrow("scripts/a.mjs");
  }
});

it.each([
  'const {launch:go}=self;go()',
  'const {["launch"]:go}=globalThis;go()',
  'const realm=window;const {launch:go}=realm;go()',
  'let go;({launch:go}=window);go()',
  'const key="launch";const {[key]:go}=window;go()',
  'const {...api}=self;api.launch()',
  'const go=launch;go()',
  'const go=window.launch;go()',
  '(({launch:go})=>go())(window)',
])("does not discard the parser-time URL for %s", early => {
  expect(() => verifyItchHtml5Zip(remappedGame(early, "launch()", false))).toThrow("scripts/a.mjs");
});

it.each([
  ["", "launch()"],
  ["const {launch:go}=window", "go()"],
  ["const {launch:go}=window", "go();launch()"],
  ["const go=launch", "go()"],
  ["", "const {launch:go}=globalThis;go()"],
  ["", "self.launch()"],
  ["function local(launch){launch()}", "launch()"],
  ["function local(window){const {launch:go}=window;go()}", "launch()"],
  ["function local(self){self.launch()}", "launch()"],
  ["function local(){function launch(){}launch()}", "launch()"],
  ["{const launch=()=>{};launch()}", "launch()"],
  ["const {launch:go}={launch(){}};go()", "launch()"],
])("accepts only-late invocation despite local bindings (%s, %s)", (early, late) => {
  const refs = verifyItchHtml5Zip(remappedGame(early, late, false)).referencedLocalAssets;
  expect(refs).toContain("b.mjs");
  expect(refs).not.toContain("scripts/a.mjs");
});

it.each([
  library + runner + galleryMap,
  runner + library + galleryMap,
  '<script>' + helper + '</script>' + runner + galleryMap,
  library + galleryMap + '<script src="./start.js"></script>',
  library + '<script>document.addEventListener("DOMContentLoaded",launch)</script>' + galleryMap,
  library + galleryMap + runner,
])("links the helper at its only cross-script invocation: %s", async html => {
  for (const missing of [false, true]) {
    const files: Record<string, string> = { "index.html": html };
    if (html.includes(library)) files["scripts/lib.js"] = helper;
    if (html.includes("start.js")) files["start.js"] = "launch()";
    if (!missing) files["images/album.mjs"] = 'export const title="READY"';
    const zip = archive(files);
    const requests = await playOfflineZip(zip, async page => {
      await page.waitForFunction(() => !!document.title);
      expect(await page.title()).toBe(missing ? "MISSING" : "READY");
    });
    expect(requests.find(r => r.file === "images/album.mjs")?.status).toBe(missing ? 404 : 200);
    if (missing) expect(() => verifyItchHtml5Zip(zip)).toThrow("images/album.mjs");
    else expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("images/album.mjs");
  }
});

it.each([
  '<script>launch()</script>' + runner + galleryMap,
  '<script>window.launch()</script>' + runner + galleryMap,
  '<script>const alias=launch;alias()</script>' + runner + galleryMap,
  '<script async defer src="./start.js"></script>' + galleryMap,
  '<script type=importmap>{"imports":{}}</script><script>launch()</script>' + galleryMap,
  '<script>function launch(){}</script>' + runner + galleryMap,
])("does not move ambiguous or earlier calls past a map: %s", html => {
  expect(() => verifyItchHtml5Zip(archive({
    "index.html": library + html, "scripts/lib.js": helper, "start.js": "launch()",
    "images/album.mjs": 'export const title="READY"',
  }))).toThrow("Unmapped ES module specifier");
});

it("resolves relative imports against the defining script after a cross-script call", () => {
  const base = { "index.html": library + runner + galleryMap, "start.js": "launch()",
    "scripts/lib.js": 'function launch(){import("./local.mjs"); import("gallery/album.mjs")}',
    "images/album.mjs": "export default 1", "local.mjs": "export default 2" };
  expect(() => verifyItchHtml5Zip(archive(base))).toThrow("scripts/local.mjs");
  expect(verifyItchHtml5Zip(archive({ ...base, "scripts/local.mjs": "export default 3" })).referencedLocalAssets)
    .toContain("scripts/local.mjs");
});

it.each(["mapped", "classic", "text/javascript1.5"] as const)("%s complete and missing ZIP agree with Chromium on a subpath", async kind => {
  for (const missing of [false, true]) {
    const code = `import("${kind === "mapped" ? "album" : "./lib/album.mjs"}").then(m=>document.title=m.value).catch(()=>document.title="MISSING")`;
    const files: Record<string, string> = kind === "mapped" ? {
      "index.html": '<script type="importmap">{"imports":{"album":"./lib/album.mjs"}}</script><script type="module" src="./scripts/entry.mjs"></script>',
      "scripts/entry.mjs": code,
    } : { "index.html": `<script${kind === "classic" ? "" : ' type="' + kind + '"'}>${code}</script>` };
    if (!missing) files["lib/album.mjs"] = 'export const value="READY"';
    const zip = archive(files);
    const requests = await playOfflineZip(zip, async page => {
      await page.waitForFunction(() => !!document.title);
      expect(await page.title()).toBe(missing ? "MISSING" : "READY");
    });
    expect(requests.find(r => r.file === "lib/album.mjs")?.status).toBe(missing ? 404 : 200);
    if (missing) expect(() => verifyItchHtml5Zip(zip)).toThrow("lib/album.mjs");
    else expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("lib/album.mjs");
  }
});

it("checks the full JavaScript MIME set, including historical spellings and language defaults", () => {
  const types = [
    "application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
    "text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
    "text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
    "text/x-ecmascript", "text/x-javascript", "  TEXT/JAVASCRIPT1.5\t",
  ];
  for (const attr of [...types.map(type => `type="${type}"`), 'type="" language="python"', 'language="JavaScript1.5"']) {
    const html = `<script ${attr}>import("./page.mjs")</script>`;
    const complete = archive({ "index.html": html, "page.mjs": "export default 1" });
    expect(verifyItchHtml5Zip(complete).referencedLocalAssets, attr).toContain("page.mjs");
    expect(() => verifyItchHtml5Zip(archive({ "index.html": html })), attr).toThrow("page.mjs");
  }
});

it("leaves non-executable data blocks inert", () => {
  const types = ["text/javascript1.6", "text/javascript; charset=utf-8", "text/x-jscript", "application/json",
    " ", "\u00a0text/javascript\u00a0"];
  const html = [...types.map(type => `type="${type}"`), 'language="python"']
    .map(attr => `<script ${attr}>import("./absent.mjs")</script>`).join("");
  expect(verifyItchHtml5Zip(archive({ "index.html": html })).referencedLocalAssets).not.toContain("absent.mjs");
});

it("resolves a shared module under each document's scoped and prefix mappings", () => {
  const html = (dest: string) => `<script type=importmap>{"imports":{"icons/":"./unused/"},"scopes":{"../shared/":{"icons/":"./${dest}/"}}}</script><script type=module src="../shared/entry.js"></script>`;
  const files = { "index.html": "", "a/index.html": html("art"), "b/index.html": html("other"),
    "shared/entry.js": 'export {icon} from "icons/badge.js"', "a/art/badge.js": "export const icon=1", "b/other/badge.js": "export const icon=2" };
  expect(verifyItchHtml5Zip(archive(files)).referencedLocalAssets).toEqual(expect.arrayContaining(["a/art/badge.js", "b/other/badge.js"]));
  const { "b/other/badge.js": omitted, ...incomplete } = files;
  expect(omitted).toBeTruthy();
  expect(() => verifyItchHtml5Zip(archive(incomplete))).toThrow("b/other/badge.js");
});

it.each([
  ["./lib/Album.js", "lib/Album.js"],
  ["../../outside.js", "escapes ZIP mount root"],
])("keeps map-target path checks for %s", (target, error) => {
  const files = { "index.html": `<script type=importmap>{"imports":{"album":"${target}"}}</script><script type=module>import "album"</script>`,
    "lib/album.js": "export default 1" };
  expect(() => verifyItchHtml5Zip(archive(files))).toThrow(error);
});

it("honors a local document base and an external specifier mapped to a local file", async () => {
  const zip = archive({
    "index.html": '<base href="./edition/"><script type="importmap">{"imports":{"https://example.invalid/album":"./music.mjs"}}</script><script type="module" src="./entry.mjs"></script>',
    "edition/entry.mjs": 'import {title} from "https://example.invalid/album";document.title=title',
    "edition/music.mjs": 'export const title="PLAYING"',
  });
  const requests = await playOfflineZip(zip, async page => {
    await page.waitForFunction(() => document.title === "PLAYING");
  });
  expect(requests.some(r => r.file === "edition/music.mjs" && r.status === 200)).toBe(true);
  expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("edition/music.mjs");
});

it("checks a declared exact local target even when the import argument is computed", () => {
  expect(() => verifyItchHtml5Zip(archive({
    "index.html": '<script type=importmap>{"imports":{"album":"./lib/album.mjs"}}</script><script>import(document.title)</script>',
  }))).toThrow("lib/album.mjs");
});

it.each(["inline", "external", "defer", "module-dynamic", "window-load", "delegate"] as const)(
  "uses the completed map for deferred execution (%s)", async kind => {
    const load = 'import("gallery/entry.mjs").then(m=>document.title=m.title).catch(()=>document.title="MISSING")';
    const tag = {
      inline: `<script>addEventListener("DOMContentLoaded", () => {${load}})</script>`,
      external: '<script src="./scripts/ready.js"></script>',
      defer: '<script type="text/javascript1.5" src="./scripts/ready.js" defer></script>',
      "module-dynamic": `<script type="module">${load}</script>`,
      "window-load": `<script>window.addEventListener("load", () => {${load}})</script>`,
      delegate: `<script>function start(){${load}} document.addEventListener("DOMContentLoaded", () => start())</script>`,
    }[kind];
    for (const missing of [false, true]) {
      const files: Record<string, string> = {
        "index.html": tag + '<script type=importmap>{"imports":{"gallery/":"./gallery/","art/":"./art/"}}</script>',
        "gallery/entry.mjs": 'export {title} from "art/picture.mjs"',
      };
      if (kind === "external") files["scripts/ready.js"] = `function ready(){${load}} document.addEventListener("DOMContentLoaded", ready)`;
      if (kind === "defer") files["scripts/ready.js"] = load;
      if (!missing) files["art/picture.mjs"] = 'export const title="READY"';
      const zip = archive(files);
      const requests = await playOfflineZip(zip, async page => {
        await page.waitForFunction(() => !!document.title);
        expect(await page.title()).toBe(missing ? "MISSING" : "READY");
      });
      expect(requests.find(r => r.file === "art/picture.mjs")?.status).toBe(missing ? 404 : 200);
      if (missing) expect(() => verifyItchHtml5Zip(zip)).toThrow("art/picture.mjs");
      else expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("art/picture.mjs");
    }
  },
);

it.each([
  '<script src="./early.js"></script>',
  '<script src="./early.js" async defer></script>',
  '<script defer>import("album")</script>',
  '<script type="module">import "album"</script>',
  '<script type="module" async>import("album")</script>',
  '<script>function start(){import("album")} document.addEventListener("DOMContentLoaded",()=>start());start()</script>',
  '<script>window.addEventListener("load",()=>import("album"));dispatchEvent(new Event("load"))</script>',
])("does not lend the final document map to an earlier or async script: %s", tag => {
  const zip = archive({
    "index.html": tag + '<script defer src="./early.js"></script><script type=importmap>{"imports":{"album":"./album.mjs"}}</script>',
    "early.js": 'import("album")', "album.mjs": "export default 1",
  });
  expect(() => verifyItchHtml5Zip(zip)).toThrow('Unmapped ES module specifier "album"');
});

it.each([
  'import("album")',
  'document.addEventListener("DOMContentLoaded",()=>import("album")); import("album")',
  'function ready(){import("album")} addEventListener("DOMContentLoaded", ready); ready()',
  'function ready(){import("album")} addEventListener("DOMContentLoaded", ready); window.ready()',
  'function addEventListener(event, fn){fn()} addEventListener("DOMContentLoaded",()=>import("album"))',
  'document.addEventListener=(_, fn)=>fn(); document.addEventListener("DOMContentLoaded",()=>import("album"))',
  'addEventListener("DOMContentLoaded",()=>import("album")); dispatchEvent(new Event("DOMContentLoaded"))',
])("retains the parser-time error for %s", code => {
  const zip = archive({ "index.html": '<script>' + code + '</script><script type=importmap>{"imports":{"album":"./album.mjs"}}</script>',
    "album.mjs": "export default 1" });
  expect(() => verifyItchHtml5Zip(zip)).toThrow('Unmapped ES module specifier "album"');
});

it("distinguishes an immediate import from a DOM-ready import in the same classic script", async () => {
  const zip = archive({
    "index.html": `<script>
      import("early").then(()=>document.title="unexpected").catch(()=>document.title="unmapped");
      window.addEventListener("DOMContentLoaded", async () => { await import("late"); document.body.dataset.done = "ok"; });
    </script><script type="importmap">{"imports":{"early":"./early.js","late":"./late.js"}}</script>`,
    "early.js": "export default 1", "late.js": "export default 2",
  });
  const requests = await playOfflineZip(zip, async page => {
    await page.waitForFunction(() => document.body?.dataset.done && document.title);
    expect(await page.title()).toBe("unmapped");
  });
  expect(requests.some(r => r.file === "early.js")).toBe(false);
  expect(requests.some(r => r.file === "late.js" && r.status === 200)).toBe(true);
  expect(() => verifyItchHtml5Zip(zip)).toThrow('Unmapped ES module specifier "early"');
});

it.each([
  ["ready()", true],
  ['document.dispatchEvent(new Event("DOMContentLoaded"))', true],
  ['document.dispatchEvent(new Event("game-ready"))', false],
  ['console.log("ready()")', false],
] as const)("accounts for a second classic script before the map: %s", (peer, immediate) => {
  const zip = archive({
    "index.html": '<script src="./boot.js"></script><script>' + peer + '</script>' +
      '<script type=importmap>{"imports":{"album":"./album.mjs"}}</script>',
    "boot.js": 'function ready(){import("album")} document.addEventListener("DOMContentLoaded", ready)',
    "album.mjs": "export default 1",
  });
  if (immediate) expect(() => verifyItchHtml5Zip(zip)).toThrow('Unmapped ES module specifier "album"');
  else expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("album.mjs");
});
