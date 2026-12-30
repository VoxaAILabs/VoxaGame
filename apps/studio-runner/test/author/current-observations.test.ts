import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  AuthorVfs, CloudRouter, digest, prepareText, runAuthorLease, type AuthorTool, type Checkpoint, type TextDeployment,
} from "../../src/author/index.js";
import {
  currentObservations, currentSource, fitObservations, migrateHistory, readLimit, readRange,
} from "../../src/author/current-observations.js";
import { deployment, harness, patch, pin, play, scaffold, signal, stream, write } from "./support.js";

const read = { name: "read_file", path: write.path } as const;
const symbol = (i: number) => "export const launchSpeed" + i + " = " + (30 + i) + ";";
const edit = (find: string, replace: string) => ({
  name: "edit_file", path: write.path, parentRevision: 1, find, replace,
} as const);

function prompt(provider: TextDeployment["provider"], body: string) {
  const wire = JSON.parse(body);
  switch (provider) {
    case "deepseek": return wire.messages[1].content;
    case "claude": return wire.messages[0].content[0].text;
    case "codex": return wire.input[0].content[0].text;
    case "gemini": return wire.contents[0].parts[0].text;
  }
}

for (const engine of ["phaser-2d", "three-3d"] as const) {
  it.each(["deepseek", "codex", "gemini", "claude"] as const)(
    "projects four sequential " + engine + " edits on the %s wire", async provider => {
      const h = harness({ kind: "blank", engine, commandId: "create", prompt: "Change the launch speed.", constraints: [] });
      const { source, policy, project } = h.lease;
      source.engine = project.engine = policy.source.locks[0]!.engine = engine;
      policy.source.maxBytes = policy.source.maxTextBytes = 100_000;
      const url = new URL("../../../../packages/engines/" + engine + "/templates/blank/src/main.ts", import.meta.url);
      const entry = readFileSync(url, "utf8") + "\n";
      const bytes = Buffer.from(entry + symbol(0));
      const file = source.files.find(f => f.path === write.path)!;
      file.digest = sha256Hex(bytes);
      file.bytes = bytes.length;
      h.blobs.set(file.digest, bytes);
      h.lease.sourceManifestDigest = digest(source);
      const calls: AuthorTool[] = [];
      for (let i = 0; i < 4; i++) calls.push(read, edit(symbol(i), symbol(i + 1)));
      const observations: Checkpoint["history"][] = [];
      const adapter = deployment(async (_, init) => {
        const recent = JSON.parse(prompt(provider, String(init!.body))).recent;
        observations.push(recent);
        const tool = calls.shift();
        if (tool) return stream(provider, tool);
        if (observations.length === 9) {
          const find = recent.at(-1)?.current?.slices[0]?.content.match(/export const launchSpeed4 = \d+;/)?.[0];
          return stream(provider, edit(find ?? "MISSING_EXPORT", symbol(5)));
        }
        return stream(provider, play);
      }, provider);
      policy.permittedProviders = [provider];
      policy.text.choice = { ...pin, provider, model: adapter.capabilities.model };
      const runtime = { ...h.runtime(), router: new CloudRouter([adapter]) };
      expect((await runAuthorLease(h.launcher, runtime, h.snapshot())).stage).toBe("waiting_playtest");
      expect(observations).toHaveLength(10);
      const recent = canonicalJson(observations[8]);
      const stale = [0, 1, 2, 3].filter(i => recent.includes(symbol(i))).length;
      // Rebuild the unprojected history from each fresh result before the next
      // edit invalidates it. The original wire carried neither range nor current.
      const unprojected = observations.slice(1, 9).map(entries => {
        const { tool, path, result, turn } = entries.at(-1)!;
        return { tool, path, result, turn };
      });
      const baseline = Buffer.byteLength(canonicalJson(unprojected));
      expect(Buffer.byteLength(recent) * 3).toBeLessThanOrEqual(baseline);
      expect(stale).toBe(0);
      expect(recent).toContain(symbol(4));
      for (let i = 1; i <= 4; i++) {
        const projected = observations[2 * i]!;
        expect(projected.at(-1)?.current?.slices[0]?.content).toBe(entry + symbol(i));
        expect(canonicalJson(projected)).not.toContain(symbol(i - 1));
      }
      expect(canonicalJson(observations[9])).toContain(symbol(5));
      expect(h.commits.filter(c => c.change)).toHaveLength(5);
      expect(h.commits.every(c => c.checkpoint.projectionVersion === 1)).toBe(true);
    });
}

it("projects the serialized tuning merge, never the model argument or a previous config", async () => {
  const h = harness();
  h.commands.push({ ...read, path: patch.path }, patch, play);
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  const { recent } = JSON.parse(prompt("deepseek", h.requests[2]!.body));
  const file = h.commits.find(c => c.change)!.change!;
  expect(recent).toHaveLength(1);
  expect(recent[0].current.digest).toBe(file.file!.digest);
  expect(recent[0].current.slices[0].content).toBe(Buffer.from(file.blob!.bytes).toString());
  expect(JSON.parse(recent[0].current.slices[0].content).values).toEqual({ runSpeed: 310 });
});

it("removes deleted hits, keeps unrelated matches and invalidates misses on recreation", async () => {
  const h = harness();
  const other = { ...write, path: "src/other.ts", content: "export const jump = 7;" };
  h.commands.push(other, read, { name: "search_files", query: "jump" },
    { name: "delete_file", path: write.path, parentRevision: 1 }, read,
    { ...write, content: symbol(1) }, play);
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  for (const i of [4, 6]) {
    const { recent } = JSON.parse(prompt("deepseek", h.requests[i]!.body));
    expect(canonicalJson(recent)).not.toContain("export const jump = 1;");
    expect(recent.find((e: { tool: string }) => e.tool === "search_files").result)
      .toEqual([{ path: other.path, offset: 13 }]);
  }
  expect(prompt("deepseek", h.requests[5]!.body)).toContain("FILE_NOT_FOUND");
  expect(prompt("deepseek", h.requests[6]!.body)).not.toContain("FILE_NOT_FOUND");
  expect(h.requests[6]!.body).toContain(symbol(1));
});

it("does not open unrelated files or project blobs, unbound reads or a different digest", async () => {
  const h = harness();
  const bytes = Buffer.from("unread payload");
  const file = { path: "art.png", digest: sha256Hex(bytes), usage: "image" as const, bytes: bytes.length };
  h.lease.source.files.push(file);
  h.blobs.set(file.digest, bytes);
  h.lease.sourceManifestDigest = digest(h.lease.source);
  const access = vi.fn(async () => { throw Error("Unexpected read"); });
  h.control.access = () => ({ read: access });
  h.commands.push({ ...read, path: file.path }, write, play);
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  expect(access).not.toHaveBeenCalled();
  expect(h.requests[2]!.body).not.toContain("unread payload");
  expect(h.requests[2]!.body).not.toContain("Rooftop Run Speed");
  const result = { content: bytes.toString(), next: null };
  const range = readRange(result.content, file.digest, 0, result.content.length);
  const current = currentSource(result.content, file.digest);
  const recent = currentObservations([
    { tool: "read_file", path: file.path, result, range },
    { tool: "read_file", path: read.path, result, range },
    { tool: "read_file", path: read.path, result },
    { tool: "write_file", path: file.path, result: {}, current },
    { tool: "write_file", path: write.path, result: {}, current },
  ], h.lease.source);
  expect(canonicalJson(recent)).not.toContain(result.content);
});

it("migrates only complete legacy reads verified against the current text digest", () => {
  const { manifest } = scaffold();
  const result = { content: "export const jump = 1;", next: null };
  const entry = { tool: "read_file", path: read.path, result };
  const migrated = migrateHistory([entry, { ...entry, offset: 1 }, { ...entry, result: { ...result, next: 22 } },
    { ...entry, result: { content: "old", next: null } }, { tool: "search_files", result: [{ path: read.path, offset: 0 }] }],
  manifest);
  expect(migrated).toMatchObject([{ ...entry, range: { digest: sha256Hex(result.content) } }]);
});

it("keeps UTF-16 pagination and UTF-8 spans exact across surrogate boundaries", async () => {
  const { manifest, policy, blobs, read: access } = scaffold();
  const text = "x".repeat(readLimit - 1) + "\u{1F680}\n" + symbol(0);
  const bytes = Buffer.from(text);
  policy.maxBytes = policy.maxTextBytes = bytes.length * 2;
  const file = manifest.files.find(f => f.path === write.path)!;
  file.digest = sha256Hex(bytes);
  file.bytes = bytes.length;
  blobs.set(file.digest, bytes);
  const vfs = new AuthorVfs(manifest, 1, policy, { read: access });
  const first = await vfs.execute(read, null, signal);
  expect(first.output).toMatchObject({ next: readLimit - 1 });
  expect(first.range).toMatchObject({ offset: 0, end: readLimit - 1, byteEnd: readLimit - 1, digest: file.digest });
  await expect(vfs.execute({ ...read, offset: readLimit }, null, signal)).rejects.toThrow("INVALID_SOURCE");
  const next = await vfs.execute({ ...read, offset: readLimit - 1 }, null, signal);
  expect(next.range).toMatchObject({ end: text.length, byteEnd: bytes.length, line: 1, endLine: 2 });
  expect(next.output).toEqual({ content: text.slice(readLimit - 1), next: null });
  const crlf = "x\r\ny";
  expect(readRange(crlf, sha256Hex(crlf), 2, 4)).toMatchObject({ line: 1, column: 3, endLine: 2 });
});

it("recomputes long-file ranges from the final edit and retains the export under byte pressure", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 300_000;
  const start = "// \u{1f984}\r\n".repeat(4500);
  const changed = "const boost = '\u{1f680}';\n";
  const tail = "/* \\\" */\n".repeat(3600) + symbol(2) + "\n" + "// End\n".repeat(900);
  const text = start + changed + tail;
  h.commands.push({ ...write, content: start + "const boost = 0;\n" + tail },
    { ...edit("const boost = 0;\n", changed), name: "patch_file" }, play);
  await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  const recent = JSON.parse(prompt("deepseek", h.requests[2]!.body)).recent as Checkpoint["history"];
  for (const budget of [128_000, 4096, 2500]) {
    const result = fitObservations(recent, budget, []);
    expect(Buffer.byteLength(canonicalJson(result))).toBeLessThanOrEqual(budget);
    const source = result.at(-1)!.current!;
    expect(source).toMatchObject({ digest: sha256Hex(text), length: text.length, partial: true,
      edit: [start.length, start.length + changed.length] });
    expect(source.slices.some(s => s.content.includes(changed))).toBe(true);
    expect(source.slices.some(s => s.content.includes(symbol(2)))).toBe(true);
    for (const slice of source.slices) {
      expect(text.slice(slice.offset, slice.end)).toBe(slice.content);
      expect(Buffer.from(text).subarray(slice.byteOffset, slice.byteEnd).toString()).toBe(slice.content);
      expect(slice.line).toBe(text.slice(0, slice.offset).split(/\r\n|\n/).length);
      expect(slice.endLine).toBe(text.slice(0, slice.end - 1).split(/\r\n|\n/).length);
    }
  }
});

it("charges canonical bytes for escaped Unicode and keeps contiguous read continuations", () => {
  const content = "\u{1F680}\n\"\\\t\u00e9".repeat(2500);
  const range = readRange(content, sha256Hex(content), 0, content.length);
  const device = { tool: "device_checks", result: "failed touch" };
  const diagnostic = { tool: "build_diagnostics", result: { line: 7, message: "Invalid" } };
  const entries = [device, { tool: read.name, path: read.path, range, result: { content, next: null } }, diagnostic];
  for (let budget = 500; budget < 40_000; budget += 571) {
    const result = fitObservations(entries, budget, []);
    expect(Buffer.byteLength(canonicalJson(result))).toBeLessThanOrEqual(budget);
    expect(result[0]).toBe(device);
    expect(result.at(-1)).toBe(diagnostic);
    const visible = result[1]!;
    const { content: part, next } = visible.result as { content: string; next: number | null };
    expect(part.length).toBeGreaterThan(0);
    expect(part + content.slice(next ?? content.length)).toBe(content);
    expect(visible.range?.byteEnd).toBe(Buffer.byteLength(part));
  }
});

it("measures the entire prepared request and protects creator edits, decisions and device checks first", async () => {
  const h = harness();
  h.lease.policy.source.maxBytes = h.lease.policy.source.maxTextBytes = 200_000;
  h.lease.start = { ...h.lease.start, prompt: "Keep the canopy. " + "a".repeat(30_000) };
  h.lease.priorEdits = ["First use teal", "Then add gold"];
  h.lease.edit = { commandId: h.lease.job.commandId, prompt: "Preserve both players" };
  h.lease.deviceChecks = [{ purpose: "play", profile: "touch_portrait", result: "failed", reason: "NO_INPUT_DELTA" }];
  const bodies: string[] = [];
  const commands: AuthorTool[] = [{ name: "request_decision", question: "Which sky?" },
    { ...write, content: symbol(2) + "\n//" + "\u{1F680}\\\"".repeat(7800) }, play];
  const adapter = deployment(async (_, init) => {
    bodies.push(String(init!.body));
    return stream("deepseek", commands.shift()!);
  });
  adapter.capabilities.contextTokens = 60_000;
  const runtime = { ...h.runtime(), router: new CloudRouter([adapter]) };
  expect((await runAuthorLease(h.launcher, runtime, h.snapshot())).stage).toBe("waiting_decision");
  await runAuthorLease(h.launcher, runtime, h.reclaim({ kind: "decision", answer: "A purple sky" }));
  const reservations = h.commits.filter(c => c.reserve);
  expect(bodies).toHaveLength(3);
  for (const [i, body] of bodies.entries()) {
    const [system, user] = JSON.parse(body).messages;
    const prepared = prepareText({ system: system.content, prompt: user.content });
    expect(prepared.contextTokens).toBeLessThanOrEqual(adapter.capabilities.contextTokens);
    expect(reservations[i]!.reserve?.request.contextTokens).toBe(prepared.contextTokens);
    expect(reservations[i]!.reserve?.request.requestDigest).toBe(prepared.requestDigest);
    expect(user.content).toContain(h.lease.start.prompt);
    expect(user.content).toContain("NO_INPUT_DELTA");
    expect(user.content).toContain("First use teal");
    expect(user.content.indexOf("First use teal")).toBeLessThan(user.content.indexOf("Then add gold"));
    expect(user.content).toContain("Then add gold");
    expect(user.content).toContain("Preserve both players");
    if (i > 0) expect(user.content).toContain("A purple sky");
  }
  expect(bodies[2]).toContain(symbol(2));
  expect(bodies[2]).toContain("partial");
});

it("focuses a compacted read on a diagnostic without extending the observed span", () => {
  const padding = "// \u{1F30A}\n".repeat(1500);
  const observed = padding + "const broken = missing;\n" + padding;
  const prefix = "const hidden = true;\n";
  const text = prefix + observed + "const unseen = true;";
  const range = readRange(text, sha256Hex(text), prefix.length, prefix.length + observed.length);
  const entry = { tool: "read_file", path: read.path, range, result: { content: observed, next: range.end } };
  const [result] = fitObservations([entry], 2400, [{ file: read.path, line: 1502, col: 16 }]);
  expect(result?.current?.slices.some(s => s.content.includes("const broken = missing;"))).toBe(true);
  for (const slice of result!.current!.slices) {
    expect(slice.offset).toBeGreaterThanOrEqual(range.offset);
    expect(slice.end).toBeLessThanOrEqual(range.end);
    expect(text.slice(slice.offset, slice.end)).toBe(slice.content);
    expect(Buffer.from(text).subarray(slice.byteOffset, slice.byteEnd).toString()).toBe(slice.content);
  }
});
