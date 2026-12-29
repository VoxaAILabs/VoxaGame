import { canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { Checkpoint } from "./control.js";

type Entry = Checkpoint["history"][number];
type Position = { file: string; line: number; col: number };
type Edit = [number, number];

// Half-open byte and UTF-16 offsets. Lines and diagnostic columns start at one.
// Each slice is copied from one verified text, never reconstructed from history.
interface Span {
  offset: number;
  end: number;
  byteOffset: number;
  byteEnd: number;
  line: number;
  column: number;
  endLine: number;
}
export interface ReadRange extends Span {
  digest: string;
  length: number;
}
export interface CurrentSource {
  digest: string;
  length: number;
  edit?: Edit;
  slices: (Span & { content: string })[];
  partial?: true;
}

export const readLimit = 32_768;
export const historyBytes = 128_000;
const bytes = (value: unknown) => Buffer.byteLength(canonicalJson(value));
const newline = /\r\n?|\n|\u2028|\u2029/g;

export function isTextFile(file: Checkpoint["manifest"]["files"][number]) {
  return file.usage === "code" || file.usage === "config" || file.usage === "data";
}

export function isRead(name: string) {
  return ["list_dir", "read_file", "read_scene_context", "search_files"].includes(name);
}

function position(text: string) {
  let line = 1, start = 0;
  for (const match of text.matchAll(newline)) {
    start = match.index + match[0].length;
    line++;
  }
  return { line, column: text.length - start + 1 };
}

function lineBreaksBeforeLast(text: string) {
  return position(text.slice(0, text.endsWith("\r\n") ? -2 : -1)).line - 1;
}

function span(text: string, offset: number, end: number): Span {
  const prefix = text.slice(0, offset);
  const byteOffset = Buffer.byteLength(prefix);
  // An explicit read can start on the LF of a CRLF pair. The line only
  // advances once the complete separator has been consumed.
  const split = text[offset] === "\n" && prefix.endsWith("\r");
  const { line, column } = position(split ? prefix.slice(0, -1) : prefix);
  return { offset, end, byteOffset, byteEnd: byteOffset + Buffer.byteLength(text.slice(offset, end)),
    line, column: split ? column + 1 : column, endLine: line + lineBreaksBeforeLast(text.slice(offset, end)) };
}

export function readRange(text: string, digest: string, offset: number, end: number): ReadRange {
  return { digest, length: text.length, ...span(text, offset, end) };
}

function boundary(text: string, offset: number) {
  const split = /[\uDC00-\uDFFF]/.test(text[offset] ?? "") || (text[offset] === "\n" && text[offset - 1] === "\r");
  return split ? offset - 1 : offset;
}

// Compare the final serialized result for edits that can reformat a config.
export function editedRegion(before: string, after: string): Edit {
  let start = 0, end = after.length, prior = before.length;
  while (start < end && before[start] === after[start]) start++;
  while (end > start && prior > start && before[prior - 1] === after[end - 1]) { end--; prior--; }
  return [boundary(after, start), boundary(after, end) === end ? end : end + 1];
}

// Subdivide each window independently. A gap is always a range the model
// must read again, even when both sides came from the same digest.
function excerpt(source: CurrentSource, positions: Position[], limit: number): CurrentSource {
  // At most eight diagnostic windows, two edit boundaries, twelve exports
  // and two file edges. Leave room for outward surrogate rounding.
  const radius = Math.floor((limit - 24) / 32);
  const slices: CurrentSource["slices"] = [];
  let exportsLeft = Math.min(12, Math.floor(limit / 512));
  for (const original of source.slices) {
    const { content, offset, end, line } = original;
    const ranges: Edit[] = [];
    const window = (at: number, before: number, after: number) => {
      if (at < offset || at > end) return;
      const start = boundary(content, Math.max(0, at - offset - before));
      const stop = boundary(content, Math.min(content.length, at - offset + after));
      if (stop > start) ranges.push([start, stop]);
    };
    if (source.edit) {
      window(source.edit[0], radius, radius * 2);
      window(source.edit[1], radius * 2, radius);
    }
    const local = positions.filter(p => p.line >= line && p.line <= original.endLine);
    if (local.length) {
      let number = line, start = 1 - original.column;
      const locate = (stop: number) => {
        for (const p of local) {
          if (p.line === number && (start + p.col - 1 <= stop || end === source.length))
            window(offset + Math.min(stop, start + p.col - 1), radius, radius);
        }
      };
      for (const match of content.matchAll(newline)) {
        locate(match.index);
        number++;
        start = match.index + match[0].length;
      }
      locate(content.length);
    }
    for (const match of content.matchAll(/^[ \t]*export\b/gm)) {
      if (!exportsLeft) break;
      window(offset + match.index, 0, Math.max(64, Math.floor(radius / 2)));
      exportsLeft--;
    }
    window(0, 0, radius * 2);
    window(source.length, radius * 2, 0);
    const merged: Edit[] = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
      else merged.push(range);
    }
    // Advance through the file once, even when the last export and error
    // are near the end of a multi-megabyte file.
    let cursor = 0, byteOffset = original.byteOffset, row = line, column = original.column;
    for (const [start, stop] of merged) {
      const part = span(content.slice(cursor, stop), start - cursor, stop - cursor);
      byteOffset += part.byteOffset;
      row += part.line - 1;
      column = part.line === 1 ? column + part.column - 1 : part.column;
      slices.push({ offset: offset + start, end: offset + stop,
        byteOffset, byteEnd: byteOffset + part.byteEnd - part.byteOffset, column,
        line: row, endLine: row + part.endLine - part.line, content: content.slice(start, stop) });
      cursor = start;
    }
  }
  return { ...source, partial: true, slices };
}

export function currentSource(text: string, digest: string, edit?: Edit, positions: Position[] = []): CurrentSource {
  const source = { digest, length: text.length, ...(edit ? { edit } : {}),
    slices: [{ ...span(text, 0, text.length), content: text }] };
  return text.length <= readLimit ? source : excerpt(source, positions, readLimit);
}

// Preserve receipts, errors and skipped calls. Invalidate even a lookup miss
// on create, and never turn a removed search hit into a false negative.
export function invalidatePath(history: Entry[], path: string, membershipChanged: boolean): Entry[] {
  return history.flatMap(entry => {
    if (entry.tool === "search_files" && Array.isArray(entry.result)) {
      const result = entry.result.filter(hit => hit.path !== path);
      if (result.length !== entry.result.length) return result.length ? [{ ...entry, result }] : [];
    }
    if (membershipChanged && entry.tool === "list_dir" && Array.isArray(entry.result) &&
        (!entry.path || path.startsWith(entry.path + "/"))) return [];
    if (entry.path !== path) return [entry];
    if (entry.tool === "read_file" && !(entry.result as { skipped?: boolean }).skipped) return [];
    const { current, ...receipt } = entry;
    return [receipt];
  });
}

// Only migrate after resolving any outstanding charge. A complete legacy
// read can be verified locally. Partial reads and search hits cannot.
export function migrateHistory(history: Entry[], manifest: Checkpoint["manifest"]) {
  const files = new Map(manifest.files.filter(isTextFile).map(file => [file.path, file.digest]));
  return history.flatMap(entry => {
    if (entry.tool !== "read_file" && entry.tool !== "search_files") return [entry];
    const result = entry.result as { skipped?: boolean; content?: string; next?: number | null };
    if (result.skipped) return [entry];
    const hash = entry.path && files.get(entry.path);
    if (entry.tool !== "read_file" || !hash || entry.offset || result.next !== null ||
        typeof result.content !== "string" || sha256Hex(result.content) !== hash) return [];
    return [{ ...entry, range: readRange(result.content, hash, 0, result.content.length) }];
  });
}

export function currentObservations(history: Entry[], manifest: Checkpoint["manifest"]) {
  const files = new Map(manifest.files.filter(isTextFile).map(file => [file.path, file.digest]));
  const seen = new Set<string>();
  const recent: Entry[] = [];
  for (const entry of history.toReversed()) {
    const { range, current, path } = entry;
    const digest = path && files.get(path);
    if (entry.tool === "read_file" && typeof (entry.result as { content?: unknown }).content === "string") {
      if (!range || range.digest !== digest) continue;
      const key = canonicalJson([path, range.offset, range.end]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (current && (current.digest !== digest || seen.has(canonicalJson([path, 0, current.length])))) {
      const { current: _, ...receipt } = entry;
      recent.push(receipt);
    } else recent.push(entry);
  }
  return recent.reverse();
}

// The caller measures the entire prepared request, including the system,
// declarations and non-observation context. Charge JSON escapes and separators
// exactly. An irreducibly large brief or diagnostic still fails route selection.
export function fitObservations(recent: Entry[], budget: number, diagnostics: Position[]) {
  const pinned = (entry: Entry) => entry.tool === "device_checks" || entry.tool === "build_diagnostics";
  const priority = recent.filter(pinned);
  let remaining = budget - bytes(priority);
  let count = priority.length;
  const kept: Entry[] = [];
  for (const entry of recent.toReversed()) {
    if (pinned(entry)) { kept.push(entry); continue; }
    const allowance = remaining - (count ? 1 : 0);
    let item = entry;
    let size = bytes(entry);
    if (size > allowance && (entry.current || isRead(entry.tool))) {
      const positions = diagnostics.filter(d => d.file === entry.path);
      const { range, current, ...call } = entry;
      item = current
        ? { ...call, result: { output: call.result, omittedForContext: true, readFrom: current.edit?.[0] ?? 0 } }
        : { ...call, result: { omittedForContext: true, hint: "Read the relevant range if needed." } };
      let source = current;
      if (range && positions.some(d => d.line >= range.line && d.line <= range.endLine)) {
        const { digest, length, ...span } = range;
        source = { digest, length, slices: [{ ...span, content: (entry.result as { content: string }).content }] };
      }
      if (source) {
        for (let width = 8192; width >= 512 && allowance >= 256; width /= 4) {
          const focus = excerpt(source, positions, width);
          const candidate = { ...(current ? call : item), current: focus };
          if (focus.slices.length && bytes(candidate) <= allowance) { item = candidate; break; }
        }
      }
      if (range && !item.current) {
        // Preserve the requested start and make the continuation executable.
        const text = (entry.result as { content: string }).content;
        for (let width = Math.min(allowance, text.length); width >= 32; width = Math.floor(width / 2)) {
          const content = text.slice(0, boundary(text, width));
          const end = range.offset + content.length;
          const candidate = { ...entry, range: { ...range, end, byteEnd: range.byteOffset + Buffer.byteLength(content),
            endLine: range.line + lineBreaksBeforeLast(content) }, result: { content, next: end } };
          if (bytes(candidate) <= allowance) { item = candidate; break; }
        }
      }
    }
    if (item !== entry) size = bytes(item);
    if (size > allowance) continue;
    kept.push(item);
    remaining = allowance - size;
    count++;
  }
  return kept.reverse();
}
