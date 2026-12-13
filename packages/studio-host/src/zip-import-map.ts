import path from "node:path";

type SpecifierMap = Map<string, string | null>;
const mount = "https://offline.invalid/game/";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const urlLike = (ref: string) => /^(?:\.{1,2}\/|\/|[a-z][a-z\d+.-]*:)/i.test(ref);

/** Resolve inside the archive before URL normalization can discard traversal above the mount. */
function localUrl(ref: string, from: string) {
  const decoded = decodeURIComponent(ref.split(/[?#]/)[0]!);
  if (/^[a-z][a-z\d+.-]*:/i.test(ref) || decoded.startsWith("/") || /[\\\0]/.test(decoded)) {
    throw new Error(`Exported ${from} has an external or root-absolute import map URL: ${ref}`);
  }
  const joined = path.posix.join(path.posix.dirname(from), decoded);
  if (joined === ".." || joined.startsWith("../")) throw new Error(`Exported ${from} escapes ZIP mount root: ${ref}`);
  return new URL(ref, mount + from).href;
}

export function zipDocumentBase(href: string, file: string) {
  const url = new URL(localUrl(href, file));
  const scoped = decodeURIComponent(url.pathname.slice(new URL(mount).pathname.length));
  // dirname(base) must resolve children of a directory base and siblings of a file base.
  return !scoped || scoped.endsWith("/") ? scoped + "__document_base__.html" : scoped;
}

export class ZipImportMap {
  private imports: SpecifierMap = new Map();
  private scopes = new Map<string, SpecifierMap>();
  constructor(private readonly document: string) {}

  extend(json: string, validateLocalTarget: (address: string) => void) {
    const next = new ZipImportMap(this.document);
    next.imports = new Map(this.imports);
    next.scopes = new Map([...this.scopes].map(([scope, entries]) => [scope, new Map(entries)]));
    const map: unknown = JSON.parse(json);
    if (!object(map)) throw new Error(`Invalid import map in ${this.document}`);
    const merge = (target: SpecifierMap, mappings: unknown) => {
      if (!object(mappings)) return;
      for (const [name, address] of Object.entries(mappings)) {
        if (!name) continue;
        const key = urlLike(name) ? new URL(name, mount + this.document).href : name;
        if (target.has(key)) continue;
        const valid = typeof address === "string" && urlLike(address) && (!key.endsWith("/") || address.endsWith("/"));
        // Resolve a selected address below; unused external aliases do not access the network.
        if (valid && !key.endsWith("/") && /^(?:\.{1,2}\/|\/(?!\/))/.test(address)) validateLocalTarget(address);
        target.set(key, valid ? address : null);
      }
    };
    merge(next.imports, map.imports);
    if (object(map.scopes)) for (const [scope, mappings] of Object.entries(map.scopes)) {
      const url = new URL(scope, mount + this.document).href;
      const target = next.scopes.get(url) ?? new Map();
      merge(target, mappings);
      next.scopes.set(url, target);
    }
    return next;
  }

  resolve(spec: string, from: string): { ref: string; from: string } {
    const key = urlLike(spec) ? new URL(spec, mount + from).href : spec;
    const referrer = mount + from;
    const scopes = [...this.scopes].filter(([scope]) =>
      referrer === scope || (scope.endsWith("/") && referrer.startsWith(scope))).sort(([a], [b]) => b.length - a.length);
    for (const map of [...scopes.map(([, mappings]) => mappings), this.imports]) {
      const match = map.has(key) ? key : [...map.keys()].filter(k => k.endsWith("/") && key.startsWith(k)).sort((a, b) => b.length - a.length)[0];
      if (match === undefined) continue;
      const address = map.get(match);
      if (!address) throw new Error(`Blocked import map specifier "${spec}" in ${from}`);
      const base = localUrl(address, this.document);
      const url = new URL(key.slice(match.length), base);
      if (key !== match && (!url.href.startsWith(base) ||
        !path.posix.normalize(decodeURIComponent(url.pathname)).startsWith(decodeURIComponent(new URL(base).pathname)))) {
        throw new Error(`Import "${spec}" escapes import map prefix in ${from}`);
      }
      return { ref: "./" + (key === match ? base : url.href).slice(mount.length), from: "index.html" };
    }
    if (!urlLike(spec)) {
      // Keep diagnostics for encoded traversal before reporting an unmapped bare name.
      localUrl(spec, from);
      throw new Error(`Unmapped ES module specifier "${spec}" in ${from}`);
    }
    return { ref: spec, from };
  }
}
