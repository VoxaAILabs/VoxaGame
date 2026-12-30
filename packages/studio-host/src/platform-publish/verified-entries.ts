import { detectBlockedSecretFilePath } from "@pressmake/cloud-contract";
import { assertSafeRelativePosixPath, canonicalJson, type PlatformErrorCode } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { PlatformFiles } from "./adapter.js";

export class PlatformError extends Error {
  constructor(readonly code: PlatformErrorCode) { super(code); }
}

const forbidden = /^(?:project\.(?:private|local)(?:\.config)?\.json|project\.config\.local\.json|local\.settings\.json|package(?:-lock)?\.json|node_modules|(?:pre|post)?build\.[^.]+|.*\.(?:map|key|pem|pfx|p12|jks|keystore|sh|cmd|bat|ps1|exe))$/i;

export function checkedPaths(paths: Iterable<string>): string[] {
  const names = new Map<string, string>();
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const name of paths) {
    try { assertSafeRelativePosixPath(name); } catch { throw new PlatformError("SECURITY_ERROR"); }
    if (name.length > 1024 || name.normalize("NFC") !== name || detectBlockedSecretFilePath(name).blocked) {
      throw new PlatformError("SECURITY_ERROR");
    }
    let current = "";
    for (const part of name.split("/")) {
      current = current ? current + "/" + part : part;
      const key = current.normalize("NFKC").toLowerCase();
      if (forbidden.test(part) || files.has(current) || (names.has(key) && names.get(key) !== current)) {
        throw new PlatformError("SECURITY_ERROR");
      }
      names.set(key, current);
      if (current !== name) dirs.add(current);
    }
    if (dirs.has(name)) throw new PlatformError("SECURITY_ERROR");
    files.add(name);
  }
  return [...files].sort();
}

export function platformFileHashes(entries: PlatformFiles) {
  return checkedPaths(entries.keys()).map(path => {
    const data = entries.get(path)!;
    if (!Buffer.isBuffer(data)) throw new PlatformError("SECURITY_ERROR");
    return { path, bytes: data.length, sha256: sha256Hex(data) };
  });
}

export function platformFilesHash(entries: PlatformFiles) {
  return sha256Hex(canonicalJson(platformFileHashes(entries)));
}

// A frozen Map still has set(), and even a typed readonly Buffer has writable views.
// Never expose a reference to the verified backing bytes, including via forEach.
export function isolatedEntries(source: PlatformFiles): PlatformFiles {
  const paths = checkedPaths(source.keys());
  const get = (key: string) => {
    const value = source.get(key);
    if (value !== undefined && !Buffer.isBuffer(value)) throw new PlatformError("SECURITY_ERROR");
    return value && Buffer.from(value);
  };
  const entries = function* (): MapIterator<[string, Buffer]> {
    for (const name of paths) yield [name, get(name)!] as [string, Buffer];
  };
  const view: PlatformFiles = {
    size: paths.length, get, has: key => source.has(key),
    keys: () => paths.values(),
    *values(): MapIterator<Buffer> { for (const name of paths) yield get(name)!; },
    entries, [Symbol.iterator]: entries,
    forEach(callback, thisArg) {
      for (const [name, data] of entries()) callback.call(thisArg, data, name, view);
    },
  };
  return Object.freeze(view);
}
