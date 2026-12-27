import { safeName } from "./project-map-input.js";

export interface ObjectBinding {
  path: string;
  line?: number;
  objectId: string;
  sceneId?: string;
  assetSlotId?: string;
  tuningKeys: string[];
  props?: string[];
}

interface Token {
  value: string;
  line: number;
  literal: boolean;
}

// Lexical hints only. Skip comments, escapes, interpolated strings and common regex literals.
// Never evaluate, resolve packages, or interpret a source match as a live object.
function tokens(text: string, godot: boolean) {
  const out: Token[] = [];
  const word = /[$_\p{L}][$\w\p{L}]*/uy;
  let line = 1;
  let pos = 0;
  while (pos < text.length && out.length < 90_000) {
    const c = text[pos++]!;
    if (c === "\n") line++;
    if (/\s/.test(c)) continue;
    if ((godot && (c === "#" || c === ";")) || (c === "/" && text[pos] === "/")) {
      while (pos < text.length && text[pos] !== "\n") pos++;
      continue;
    }
    if (c === "/" && text[pos] === "*") {
      pos++;
      while (pos < text.length && !text.startsWith("*/", pos)) if (text[pos++] === "\n") line++;
      pos += 2;
      continue;
    }
    const startLine = line;
    const regex = !godot && c === "/" && /^(?:[=(:,!;{}]|return|>|)$/.test(out.at(-1)?.value ?? "");
    if (c === '"' || c === "'" || c === "\x60" || regex) {
      const start = pos;
      let dynamic = regex;
      let group = false;
      while (pos < text.length) {
        const ch = text[pos++]!;
        if (ch === "\n") line++;
        if (ch === "\\") {
          dynamic = true;
          if (text[pos++] === "\n") line++;
        } else if (regex && ch === "[") group = true;
        else if (regex && ch === "]") group = false;
        else if (ch === c && !group) break;
        else if (ch === "$" && text[pos] === "{") dynamic = true;
      }
      out.push({ value: !dynamic && pos - start <= 200 && text[pos - 1] === c ? text.slice(start, pos - 1) : "",
        literal: true, line: startLine });
      continue;
    }
    word.lastIndex = pos - 1;
    const match = word.exec(text);
    if (match) pos = word.lastIndex;
    out.push({ value: match?.[0] ?? c, line, literal: false });
  }
  return { parts: out, partial: pos < text.length };
}

export interface SourceReference {
  path: string;
  line: number;
  evidence: "member read" | "member write" | "assignment" | "definition" | "declaration" | "literal" | "identifier";
  /** Other declared settings accessed on the same spelling in this module, not proof of data flow. */
  peerKeys?: number;
}

export function scanSource(path: string, text: string, settings: ReadonlySet<string>) {
  const godot = /\.(gd|tscn)$/.test(path);
  const { parts, partial } = tokens(text, godot);
  const imports: { specifier: string; line: number }[] = [];
  const objects: ObjectBinding[] = [];
  const exports: { name: string; line: number; kind: string }[] = [];
  const stack: Partial<ObjectBinding>[] = [];
  const fields = new Map<string, Set<string>>();
  let dynamic = false;
  const syntax = (i: number) => parts[i]?.literal ? undefined : parts[i]?.value;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const key = part.value;
    const prev = syntax(i - 1);
    const next = syntax(i + 1);
    if (!part.literal && prev === "." && settings.has(key)) {
      const receiver = syntax(i - 2);
      if (receiver && /^[\w$]+$/.test(receiver)) {
        const group = fields.get(receiver) ?? new Set<string>();
        fields.set(receiver, group.add(key));
      }
    }
    if (!part.literal && key === "export" && exports.length < 128) {
      let j = i + 1;
      if (syntax(j) === "default") j++;
      if (syntax(j) === "async") j++;
      const name = syntax(j + 1);
      const kind = syntax(j) ?? "";
      if (["function", "class", "const"].includes(kind) && safeName(name)) {
        exports.push({ name, line: part.line, kind });
      }
    }
    if (!part.literal && key === "{") stack.push({});
    if (!part.literal && key === "}") {
      const obj = stack.pop();
      if (obj?.objectId) objects.push({ path, tuningKeys: [], ...obj, objectId: obj.objectId });
    }
    const obj = stack.at(-1);
    if (obj && (prev === "{" || prev === ",") && next === ":") {
      const value = parts[i + 2];
      if (value?.literal && safeName(value.value) && [",", "}"].includes(syntax(i + 3) ?? "")) {
        if (key === "objectId" || key === "entityId") {
          obj.objectId = value.value;
          obj.line = part.line;
        } else if (key === "assetSlotId" || key === "sceneId") obj[key] = value.value;
      }
      if (key === "tuningKeys" && syntax(i + 2) === "[") {
        const keys: string[] = [];
        for (let j = i + 3; parts[j]?.literal && keys.length < 64; j += 2) {
          if (syntax(j + 1) !== "," && syntax(j + 1) !== "]") break;
          if (safeName(parts[j]!.value)) keys.push(parts[j]!.value);
          if (syntax(j + 1) !== ",") break;
        }
        obj.tuningKeys = keys;
      }
    }
    if (!part.literal && key === "import" && next === "(" &&
        (!parts[i + 2]?.literal || !parts[i + 2]?.value || syntax(i + 3) !== ")")) dynamic = true;
    if (!part.literal || !key) continue;
    const call = prev === "(" && (godot ? ["load", "preload"] : ["import", "require"]).includes(syntax(i - 2) ?? "");
    if (call && next !== ")") continue;
    if (prev === "from" || prev === "import" || call || godot && prev === "=" && syntax(i - 2) === "path") {
      if (/^(?:\.\.?\/|res:\/\/)/.test(key)) imports.push({ specifier: key, line: part.line });
    }
  }
  exports.sort((a, b) => Number(a.kind === "const") - Number(b.kind === "const"));
  function references(terms: ReadonlySet<string>, visit: (name: string, reference: SourceReference) => void) {
    for (let i = 0; i < parts.length; i++) {
      const { value, line, literal } = parts[i]!;
      if (!terms.has(value)) continue;
      const prev = syntax(i - 1);
      const bracket = literal && prev === "[" && syntax(i + 1) === "]" && !!syntax(i - 2)?.match(/^[\w$)\]]/);
      const after = i + (bracket ? 2 : 1);
      const member = (!literal && prev === ".") || bracket;
      const siblings = member && settings.has(value) ? fields.get(syntax(i - 2) ?? "")?.size : 0;
      const op = syntax(after);
      const next = syntax(after + 1);
      const prefix = member ? i - 3 : i - 1;
      const write = (syntax(prefix) === "+" || syntax(prefix) === "-") && syntax(prefix - 1) === syntax(prefix) ||
        op === "=" && next !== "=" && next !== ">" ||
        /^[+*/%-]$/.test(op ?? "") && next === "=" ||
        (op === "+" || op === "-") && next === op;
      const definition = !literal && /^(function|class|func)$/.test(prev ?? "");
      const declaration = !literal && (syntax(i + 1) === ":" || /^(const|let|var|function|class|func|interface|type)$/.test(prev ?? ""));
      visit(value, { path, line, ...(siblings && siblings > 1 ? { peerKeys: siblings - 1 } : {}),
        evidence: member ? (write ? "member write" : "member read") :
        definition ? "definition" : !literal && write ? "assignment" :
        declaration ? "declaration" : literal ? "literal" : "identifier" });
    }
  }
  return { path, objects, imports, exports: exports.slice(0, 3), dynamic, partial, references };
}

export function importTargets(from: string, specifier: string, available: ReadonlySet<string>) {
  const godot = specifier.startsWith("res://");
  const segments = godot ? [] : from.split("/").slice(0, -1);
  for (const part of specifier.replace(/^res:\/\//, "").split("/")) {
    if (part === ".") continue;
    if (part === "..") {
      if (!segments.pop()) return [];
    } else segments.push(part);
  }
  const raw = segments.join("/");
  const candidates = [raw];
  if (/\.[mc]?js$/.test(raw)) {
    candidates.push(raw.slice(0, -2) + "ts");
    if (raw.endsWith(".js")) candidates.push(raw.slice(0, -2) + "tsx", raw + "x");
  } else if (!godot && !raw.endsWith(".json")) {
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"]) {
      candidates.push(raw + ext, raw + "/index" + ext);
    }
  }
  return candidates.filter(path => available.has(path));
}
