import { posix } from "node:path";
import { simple } from "acorn-walk";
import { build } from "esbuild";
import type { PlatformIssue } from "@pressmake/protocol";
import { elementText, zipHtmlDocument } from "../zip-script-graph.js";
import { visitModuleReferences } from "../zip-module-dependencies.js";
import type { PlatformAdapterInput } from "../platform-publish/adapter.js";
import { checkedPaths } from "../platform-publish/verified-entries.js";
import { problem, scanScript, type Policy } from "./preflight.js";

export interface Surface {
  entry: string;
  root: string;
  canvasId: string;
  width: number;
  height: number;
}

export interface CompiledGame {
  script: string;
  surface: Surface;
  assets: Map<string, Buffer>;
  groups: string[][];
}

function relative(from: string, ref: string) {
  if (!ref || /^(?:\/|[a-z]+:)/i.test(ref) || /[\\%?#\x00]/.test(ref)) return;
  const path = posix.join(posix.dirname(from), ref);
  return path.startsWith("../") || path === ".." ? undefined : path;
}

// Tarjan groups are indivisible. V1 places the entire reachable closure in one
// bundle (including lazy edges); no chunk may require an unloaded sibling.
function components(graph: Map<string, Set<string>>) {
  const order = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const groups: string[][] = [];
  const visit = (path: string): number => {
    const id = order.size;
    order.set(path, id);
    stack.push(path);
    active.add(path);
    let low = id;
    for (const next of graph.get(path)!) {
      if (!order.has(next)) low = Math.min(low, visit(next));
      else if (active.has(next)) low = Math.min(low, order.get(next)!);
    }
    if (low === id) {
      const group: string[] = [];
      do {
        const member = stack.pop()!;
        active.delete(member);
        group.push(member);
      } while (group.at(-1) !== path);
      groups.push(group.sort());
    }
    return low;
  };
  visit(graph.keys().next().value!);
  return groups;
}

function unsupportedStyle(css: string) {
  return /@import|url\s*\(|content\s*:|display\s*:\s*none|visibility\s*:\s*hidden|pointer-events\s*:\s*none/i.test(
    css.replace(/\/\*[\s\S]*?\*\//g, ""),
  );
}

export async function compileGame(
  input: PlatformAdapterInput,
  policy: Policy,
): Promise<CompiledGame | PlatformIssue[]> {
  const { entry, entries, signal } = input;
  signal.throwIfAborted();
  const paths = checkedPaths(entries.keys());
  const fail = (code: string, file = entry) => [problem(code, file)];
  if (!entries.has(entry) || !/\.html?$/i.test(entry)) return fail("INVALID_HTML");
  const assets = new Map<string, Buffer>();
  for (const file of paths) {
    if (file !== entry && /\.html?$/i.test(file)) return fail("MULTI_HTML", file);
    if (/\.(?:wasm|pck)$/i.test(file)) return fail("WASM_OR_PCK", file);
    if (/\.css$/i.test(file)) {
      if (unsupportedStyle(entries.get(file)!.toString())) return fail("DOM_CSS", file);
    } else if (file !== entry && !/\.(?:[cm]?js)$/i.test(file)) {
      if (/\.(?:ts|tsx|jsx|vbs|dll|so|dylib|jar|apk|com|svg|php)$/i.test(file)) return fail("UNSUPPORTED_ASSET", file);
      assets.set(file, entries.get(file)!);
    }
  }
  let doc;
  try {
    doc = zipHtmlDocument(entries.get(entry)!.toString(), entry);
  } catch {
    return fail("INVALID_HTML");
  }
  const surface: Surface = { entry, root: "game", canvasId: "", width: 0, height: 0 };
  let start = "";
  let canvas = false;
  const modules = new Map<string, string>();
  for (const node of doc.nodes) {
    const tag = node.tagName;
    const attrs = Object.fromEntries(node.attrs.map((a) => [a.name, a.value]));
    if (
      !/^(html|head|body|meta|title|link|style|main|div|canvas|script)$/.test(tag) ||
      node.attrs.some((a) => /^on/.test(a.name)) ||
      unsupportedStyle(attrs.style ?? "") ||
      (/^(div|main|body)$/.test(tag) && elementText(node).trim()) ||
      (tag === "meta" && attrs["http-equiv"]) ||
      (tag === "style" && unsupportedStyle(elementText(node)))
    )
      return fail("DOM_UI");
    if (tag === "link" && attrs.href !== "data:,") {
      const path = relative(entry, attrs.href ?? "");
      if (attrs.rel !== "stylesheet" || !path?.endsWith(".css") || !entries.has(path)) return fail("DOM_CSS");
    }
    if ((tag === "div" || tag === "main") && attrs.id) surface.root = attrs.id;
    if (tag === "canvas") {
      if (canvas) return fail("MULTIPLE_CANVASES");
      canvas = true;
      surface.canvasId = attrs.id ?? "canvas";
      for (const key of ["width", "height"] as const) {
        if (attrs[key] === undefined) continue;
        const size = Number(attrs[key]);
        if (!Number.isSafeInteger(size) || size <= 0 || size > 16384) return fail("CANVAS_SIZE");
        surface[key] = size;
      }
    }
    if (tag !== "script") continue;
    if (start || attrs.type !== "module" || "async" in attrs) return fail("MODULE_ENTRY");
    if (attrs.src !== undefined) {
      start = relative(entry, attrs.src) ?? "";
      if (!entries.has(start) || !/\.m?js$/i.test(start)) return fail("UNSEALED_MODULE");
    } else {
      start = entry;
      modules.set(start, elementText(node));
    }
  }
  if (!start) return fail("MODULE_ENTRY");

  const graph = new Map<string, Set<string>>();
  const transforms = new Map<string, [number, number, string][]>();
  const queue = new Set([start]);
  let bound = false;
  let renderer = false;
  const created: { file: string; from: number; to: number }[] = [];
  for (const file of queue) {
    signal.throwIfAborted();
    const source = modules.get(file) ?? entries.get(file)!.toString();
    const { tree, issues } = scanScript(source, file, policy);
    if (!tree || issues.length) return issues;
    const edges = new Set<string>();
    graph.set(file, edges);
    visitModuleReferences(
      source,
      file,
      (ref, _offset, imported) => {
        const path = relative(file, ref);
        if (
          !path ||
          !entries.has(path) ||
          (!imported && !assets.has(path)) ||
          (imported && (!/^\.\.?\//.test(ref) || !/\.m?js$/i.test(path)))
        ) {
          issues.push(problem(imported ? "UNSEALED_MODULE" : "UNSEALED_ASSET", file));
        } else if (imported) {
          edges.add(path);
          queue.add(path);
        }
      },
      "module",
    );
    if (issues.length) return issues;
    const edits: [number, number, string][] = [];
    const meta = new Set<number>();
    simple(tree, {
      MetaProperty(node) {
        if (node.meta.name === "import") meta.add(node.start);
      },
      MemberExpression(node) {
        if (
          node.object.type === "MetaProperty" &&
          !node.computed &&
          node.property.type === "Identifier" &&
          node.property.name === "url"
        ) {
          meta.delete(node.start);
          edits.push([node.start, node.end, JSON.stringify("mini:///" + file)]);
        }
      },
      NewExpression(node) {
        const callee = node.callee;
        const name =
          callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier"
            ? callee.property.name
            : callee.type === "Identifier"
              ? callee.name
              : "";
        if (name !== "WebGLRenderer" && !(input.engineId === "phaser-2d" && name === "Game")) return;
        if (node.arguments.length > 1 || node.arguments[0]?.type === "SpreadElement") {
          issues.push(problem("CANVAS_BINDING", file));
          return;
        }
        renderer = true;
        const arg = node.arguments[0];
        const method = name === "Game" ? "phaser" : "three";
        if (!arg) edits.push([callee.end, node.end, "(document." + method + "({}))"]);
        else {
          edits.push([arg.start, arg.start, "document." + method + "("]);
          edits.push([arg.end, arg.end, ")"]);
        }
        bound = true;
      },
      CallExpression(node) {
        const arg = node.arguments[0];
        if (arg?.type !== "Literal" || typeof arg.value !== "string") return;
        if (node.callee.type === "Identifier" && node.callee.name === "fetch") {
          const asset = relative(entry, arg.value);
          if (!asset || !assets.has(asset)) issues.push(problem("UNSEALED_ASSET", file));
        }
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.property.type !== "Identifier" ||
          node.callee.object.type !== "Identifier" ||
          node.callee.object.name !== "document"
        )
          return;
        if (node.callee.property.name === "createElement" && arg.value === "canvas") {
          created.push({ file, from: node.start, to: node.end });
        }
        if (
          (node.callee.property.name === "getElementById" && arg.value === surface.canvasId) ||
          (node.callee.property.name === "querySelector" &&
            /^(canvas|#.+)$/.test(arg.value) &&
            (arg.value === "canvas" || arg.value === "#" + surface.canvasId))
        )
          bound = true;
      },
    });
    if (meta.size) return fail("IMPORT_META", file);
    if (issues.length) return issues;
    modules.set(file, source);
    transforms.set(file, edits);
  }
  // A single vanilla createElement call with no HTML canvas is unambiguous.
  // Never turn engine probes or texture allocations into the display canvas.
  if (!bound && !canvas && !renderer && created.length === 1) {
    const { file, from, to } = created[0]!;
    transforms.get(file)!.push([from, to, 'document.querySelector("canvas")']);
    bound = true;
  }
  if (!bound) return fail("CANVAS_BINDING", start);
  for (const [file, edits] of transforms) {
    const source = modules.get(file)!;
    const parts: string[] = [];
    let offset = 0;
    for (const [from, to, text] of edits.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      parts.push(source.slice(offset, from), text);
      offset = to;
    }
    modules.set(file, parts.join("") + source.slice(offset));
  }
  try {
    const result = await build({
      entryPoints: [start],
      write: false,
      bundle: true,
      format: "iife",
      platform: "neutral",
      target: "es2018",
      tsconfigRaw: {},
      logLevel: "silent",
      legalComments: "inline",
      minifyWhitespace: true,
      plugins: [
        {
          name: "sealed",
          setup(builder) {
            builder.onResolve({ filter: /.*/ }, (args) => {
              const path = args.kind === "entry-point" ? start : relative(args.importer, args.path);
              if (path && modules.has(path) && (!args.importer || graph.get(args.importer)?.has(path))) {
                return { path, namespace: "sealed" };
              }
              return { errors: [{ text: "Outside sealed graph" }] };
            });
            builder.onLoad({ filter: /.*/, namespace: "sealed" }, (args) => ({
              contents: modules.get(args.path)!,
              loader: "js",
            }));
          },
        },
      ],
    });
    signal.throwIfAborted();
    const script = result.outputFiles[0]!.text;
    const post = scanScript(script, start, policy);
    if (post.issues.length) return post.issues;
    return { script, surface, assets, groups: components(graph) };
  } catch (error) {
    signal.throwIfAborted();
    const location = (error as { errors?: { location?: { file: string } }[] }).errors?.[0]?.location?.file.replace(
      /^sealed:/,
      "",
    );
    return fail("MODULE_TRANSFORM", location && modules.has(location) ? location : start);
  }
}
