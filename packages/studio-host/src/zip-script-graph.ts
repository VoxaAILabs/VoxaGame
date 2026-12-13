import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { ZipImportMap, zipDocumentBase } from "./zip-import-map.js";
import type { ClassicScriptScope } from "./zip-classic-timing.js";
import { visitModuleReferences, type ZipScriptMode } from "./zip-module-dependencies.js";

type Validate = (ref: string, from: string, context: string) => string | undefined;

// HTML classic scripts use the JavaScript MIME type essence match, including
// obsolete names. Unlike HTTP Content-Type, a type attribute takes no parameters.
const javascriptTypes = new Set([
  "application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
  "text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
  "text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
  "text/x-ecmascript", "text/x-javascript",
]);

function isClassicScript(type: string | undefined, language: string | undefined) {
  if (type === undefined && language) return javascriptTypes.has("text/" + language.toLowerCase());
  // An empty attribute selects the default. An all-whitespace one does not.
  return !type || javascriptTypes.has(type.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ""));
}

function* elements(node: DefaultTreeAdapterTypes.Node): Generator<DefaultTreeAdapterTypes.Element> {
  if ("tagName" in node) yield node;
  if ("childNodes" in node) for (const child of node.childNodes) yield* elements(child);
}

export function zipHtmlDocument(html: string, file: string): { nodes: DefaultTreeAdapterTypes.Element[]; templateNodes: DefaultTreeAdapterTypes.Element[]; base: string } {
  const nodes = [...elements(parse(html))];
  const templateNodes: DefaultTreeAdapterTypes.Element[] = [];
  const visitTemplate = (el: DefaultTreeAdapterTypes.Element) => {
    if (el.tagName !== "template" || !("content" in el)) return;
    for (const child of elements((el as DefaultTreeAdapterTypes.Template).content)) {
      templateNodes.push(child);
      visitTemplate(child);
    }
  };
  for (const node of nodes) visitTemplate(node);
  const href = nodes.find(el => el.tagName === "base" && el.attrs.some(a => a.name === "href"))?.attrs.find(a => a.name === "href")?.value;
  return { nodes, templateNodes, base: href ? zipDocumentBase(href, file) : file };
}
export function elementText(el: DefaultTreeAdapterTypes.Element) {
  return el.childNodes.map(child => child.nodeName === "#text" && "value" in child ? child.value : "").join("");
}

export function verifyZipScriptGraph(entries: Map<string, Buffer>, html: ReturnType<typeof zipHtmlDocument>[], validate: Validate) {
  const seen = new Set<string>();
  type Context = {
    base: string; map: ZipImportMap; visited: Set<string>;
    maps: Context[]; classic: ClassicScriptScope;
  };
  const documents: Context[] = [];
  const queue: Array<{ file: string; ctx: Context; mode: ZipScriptMode }> = [];
  const enqueue = (file: string, ctx: Context, mode: ZipScriptMode) => {
    const key = mode + "\0" + file;
    if (ctx.visited.has(key)) return;
    ctx.visited.add(key);
    seen.add(file);
    queue.push({ file, ctx, mode });
  };
  const scan = (source: string, file: string, ctx: Context, mode: ZipScriptMode) => {
    const literals = new Set<number>();
    visitModuleReferences(source, file, (ref, start, isImport, execution) => {
      literals.add(start);
      const active = execution === "ready" ? ctx.maps.at(-1)! :
        execution === undefined ? ctx : ctx.maps[execution]!;
      const target = isImport && !/^(?:blob|data):/i.test(ref) ? active.map.resolve(ref, file) : { ref, from: file };
      const resolved = validate(target.ref, target.from, isImport ? `ES module import in ${file}` : "import.meta.url");
      if (resolved && isImport && !/\.(?:json|css|wasm)$/i.test(resolved)) {
        enqueue(resolved, active, mode === "deferred-module" ? mode : "module");
      }
    }, mode, ctx === ctx.maps.at(-1) ? undefined : ctx.classic);
    return literals;
  };

  for (const { base: doc, nodes } of html) {
    // Static module linking keeps the parser-time map. Deferred *execution*
    // resolves dynamic imports after the document has finished parsing.
    let ctx: Context = { base: doc, map: new ZipImportMap(doc), visited: new Set(), maps: [], classic: { scripts: [] } };
    ctx.maps.push(ctx);
    const inline: Array<{ body: string; ctx: Context; mode: ZipScriptMode }> = [];
    const deferred: string[] = [];
    for (const script of nodes.filter(node => node.tagName === "script")) {
      const attr = (name: string) => script.attrs.find(a => a.name === name)?.value;
      const type = attr("type")?.toLowerCase();
      const body = elementText(script);
      if (type === "importmap") {
        ctx = { ...ctx, map: ctx.map.extend(body, address => validate(address, doc, "import map target")), visited: new Set() };
        ctx.maps.push(ctx);
        continue;
      }
      if (attr("id") === "pm-asset-paths" && type?.trim() === "application/json") {
        for (const url of Object.values(JSON.parse(body) as Record<string, string>)) validate(url, doc, "texture slot");
        continue;
      }
      if (type !== "module" && !isClassicScript(type, attr("language"))) continue;
      const src = attr("src");
      const asyncScript = attr("async") !== undefined;
      const mode = type !== "module" ? "classic" : asyncScript ? "module" : "deferred-module";
      if (src === undefined) {
        inline.push({ body, ctx, mode });
        if (mode === "classic") ctx.classic.scripts.push({ file: doc, source: body, execution: ctx.maps.length - 1 });
        else if (asyncScript) ctx.classic.scripts.push({ file: doc, source: body, execution: ctx.maps.length - 1, module: true });
      } else {
        const file = validate(src, doc, "script src");
        if (file) {
          // Only external classic scripts honor defer. Async takes precedence.
          if (mode === "classic" && !asyncScript && attr("defer") !== undefined) {
            deferred.push(file);
            continue;
          }
          enqueue(file, ctx, mode);
          if (mode === "classic" || asyncScript) ctx.classic.scripts.push({
            file, source: entries.get(file)!, execution: ctx.maps.length - 1, module: mode !== "classic",
          });
        }
      }
    }
    // A defer tag can precede the script that declares its global or alias.
    // Inspect these callers in execution order, keeping their own URL.
    for (const file of deferred) {
      ctx.classic.scripts.push({ file, source: entries.get(file)!, execution: "ready" });
      enqueue(file, ctx, "classic");
    }
    for (const script of inline) scan(script.body, doc, script.ctx, script.mode);
    documents.push(ctx);
  }
  const drain = () => {
    for (let i = 0; i < queue.length; i++) {
      const { file, ctx, mode } = queue[i]!;
      const source = entries.get(file)!.toString("utf8");
      const moduleLiterals = scan(source, file, ctx, mode);
      const adopted = /["']?adoptedPath["']?\s*:\s*["']([^"']+)["']/g;
      for (const m of source.matchAll(adopted)) validate(m[1]!, ctx.base, "js adoptedPath");
      const asset = /["'`](\.\/assets\/[A-Za-z0-9._/-]+\.(?:png|jpg|jpeg|webp|svg|gif|ogg|mp3|wav|json|css|js))["'`]/gi;
      for (const m of source.matchAll(asset)) {
        if (moduleLiterals.has(m.index)) continue;
        const target = validate(m[1]!, ctx.base, "js static asset");
        if (target && /\.m?js$/i.test(target)) enqueue(target, ctx, "unknown");
      }
    }
    queue.length = 0;
  };
  drain();
  // Static assets may start modules programmatically. Preserve verification for scripts without HTML edges.
  for (const file of entries.keys()) {
    if (!/\.m?js$/i.test(file) || seen.has(file)) continue;
    for (const ctx of documents) enqueue(file, ctx, "unknown");
  }
  drain();
}
