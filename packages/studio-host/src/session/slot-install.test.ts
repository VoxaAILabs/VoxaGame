import fs, { readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import native, { type BigIntStats, constants, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import child from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { encodePngRgba, workspaceRecoveryInventory } from "@pressmake/core";
import { computeTrackedSourceDigest, readOwnedSlotFiles, sha256Hex } from "@pressmake/protocol/node";
import { openSlotFixture } from "./asset-slot-test-project.js";

const projects: Awaited<ReturnType<typeof openSlotFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const p of projects.splice(0)) {
    p.media.close();
    await rm(p.root, { recursive: true, force: true });
  }
});

// Distinct NTFS file IDs can round to the same JavaScript number.
type FileId = Pick<BigIntStats, "dev" | "ino">;
function fileId({ dev, ino }: BigIntStats): FileId {
  return { dev, ino };
}

async function setup() {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  projects.push(p);
  const image = (seed: number) => encodePngRgba({ width: 192, height: 128,
    rgba: Uint8Array.from({ length: 192 * 128 * 4 }, (_, i) => i % 4 === 3 ? 255 : (i * 43 + seed) % 251) });
  const bytes = image(7);
  const a = await p.adopt("hero-fox", bytes);
  const b = await p.adopt("hero-fox", image(17));
  const file = path.join(p.project, a.adoptedPath);
  const meta = path.join(p.project, ".pressmake");
  const managed = (await p.store.snapshotSource(p.project)).sourceRev;
  await writeFile(file + ".new", bytes);
  await rename(file + ".new", file);
  const before = (await p.store.snapshotSource(p.project)).sourceRev;
  const author = fileId(await stat(file, { bigint: true }));
  expect(before).not.toBe(managed);
  await p.store.preflightRollback(p.project, before, managed);
  const admission = await p.store.admitWorkspaceHistory(p.project, before, managed);
  let applying = false;
  const restore = () => p.store.restoreSource(managed, p.project, {
    admission, expectedDisplacedSourceRev: before, beforeApply: async () => {
      await p.store.verifyWorkspaceMatchesSourceRev(p.project, before);
      applying = true;
    },
  });
  const original = async () => {
    const dirs = (await readdir(meta)).filter(n => n.startsWith("restore-"));
    const copies = [];
    for (const name of dirs) {
      const saved = path.join(meta, name, "backup", a.adoptedPath);
      const st = await stat(saved, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return undefined;
      });
      if (!st) continue;
      expect(st.nlink).toBe(1n);
      expect(sha256Hex(await readFile(saved))).toBe(a.contentHash);
      copies.push(fileId(st));
    }
    expect(copies).toEqual([author]);
    expect(await readdir(path.join(meta, "previous-workspaces"))).toEqual([]);
    expect((await readOwnedSlotFiles(p.project)).map(x => x.path)).toEqual([b.adoptedPath]);
    await p.store.verifySealedSource(before);
    await p.store.verifySealedSource(managed);
  };
  return { p, file, bytes, a, b, author, before, managed, meta, restore, original, started: () => applying };
}

// The helper receives Win32 namespace paths. Keep every component's spelling,
// including literal backslashes in POSIX names.
function observedPath(file: string, paths = path) {
  if (paths.sep !== "\\") return file;
  const native = file.replaceAll("/", "\\");
  if (!native.startsWith("\\\\?\\")) return native;
  const rest = native.slice(4);
  if (rest.startsWith("UNC\\")) return "\\\\" + rest.slice(4);
  return /^[A-Za-z]:\\/.test(rest) ? rest : native;
}

function isRestoreCopy(file: string, meta: string, adopted: string, paths = path) {
  const root = observedPath(meta, paths) + paths.sep;
  const name = observedPath(file, paths);
  if (!name.startsWith(root)) return false;
  const transaction = name.slice(root.length).split(paths.sep, 1)[0];
  return !!transaction && /^restore-[a-zA-Z0-9]{6}$/.test(transaction) &&
    name === paths.join(root, transaction, "work", adopted);
}

function isRetirement(from: string, to: string, meta: string, adopted: string, paths = path) {
  const source = observedPath(from, paths);
  const dest = observedPath(to, paths);
  return isRestoreCopy(source, meta, adopted, paths) && dest === paths.join(paths.dirname(source), paths.basename(dest)) &&
    /^\.retire-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(paths.basename(dest));
}

it.each(["/tmp/a\\b", "C:\\Temp\\Demo", "\\\\server\\share\\Demo"])(
  "matches only the exact restore copy and sibling retirement under %s", root => {
    const paths = root.startsWith("/") ? path.posix : path.win32;
    const meta = paths.join(root, ".pressmake");
    const adopted = "assets/Hero.png";
    const work = paths.join(meta, "restore-Ab1234", "work");
    const file = paths.join(work, adopted);
    const claim = paths.join(paths.dirname(file), ".retire-12345678-1234-4abc-8def-123456789abc");
    for (const name of [file, paths.toNamespacedPath(file)]) {
      expect(observedPath(name, paths)).toBe(file);
      expect(isRestoreCopy(name, meta, adopted, paths)).toBe(true);
      expect(isRetirement(name, paths.toNamespacedPath(claim), meta, adopted, paths)).toBe(true);
    }
    for (const other of [file + ".old", file.replace("Hero", "hero"), file.replace("assets", "myassets"),
      file.replace(".pressmake", ".pressmake2"), paths.join(work, "extra", adopted),
      paths.join(meta, "nested", "restore-Ab1234", "work", adopted)]) {
      expect(isRestoreCopy(other, meta, adopted, paths)).toBe(false);
    }
    expect(isRetirement(file, claim + ".old", meta, adopted, paths)).toBe(false);
    expect(isRetirement(file, paths.join(work, paths.basename(claim)), meta, adopted, paths)).toBe(false);
  },
);

it.each(["short-error", "denied", "short-success", "wrong-bytes", "replaced-copy", "changed-source"])(
  "keeps the old workspace intact on a failed managed publication: %s", async fault => {
    const x = await setup();
    const raw = fs.open;
    let hit = 0;
    let exposed = false;
    let replaced: string | undefined;
    vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      const h = await raw(target, flags, mode);
      const name = String(target);
      if (x.started() && !hit && typeof flags === "number" && (flags & constants.O_EXCL) &&
          (observedPath(name) === x.file || isRestoreCopy(name, x.meta, x.a.adoptedPath))) {
        const realWrite = h.writeFile.bind(h);
        vi.spyOn(h, "writeFile").mockImplementation(async data => {
          if (!Buffer.isBuffer(data)) throw new Error("Expected a binary write");
          hit++;
          exposed = native.existsSync(x.file);
          if (fault === "denied") throw new Error("controlled write refusal");
          if (fault.startsWith("short-")) {
            await realWrite(data.subarray(0, 7));
            if (fault === "short-error") throw new Error("controlled seven-byte write");
            return;
          }
          if (fault === "wrong-bytes") return realWrite(Buffer.alloc(data.length, 9));
          await realWrite(data);
          if (fault === "replaced-copy") {
            replaced = name;
          } else {
            const roots = (await readdir(x.meta)).filter(n => n.startsWith("restore-"));
            replaced = roots.map(n => path.join(x.meta, n, "work", x.a.adoptedPath))
              .find(f => f !== name && native.existsSync(f));
          }
          if (!replaced) throw new Error("Missing private copy");
          await writeFile(replaced + ".save", data);
          await rename(replaced + ".save", replaced);
        });
      }
      return h;
    });
    syncBuiltinESMExports();
    const err = await x.restore().then(() => null, (e: Error) => e);
    expect(hit).toBe(1);
    const live = await stat(x.file, { bigint: true });
    const digest = await computeTrackedSourceDigest(x.p.project);
    console.log("INTERRUPT", JSON.stringify({ fault, hit, exposed, live: Number(live.size), before: x.before, digest, error: err?.message }));
    expect(err?.message).toMatch(/Restore interrupted/);
    expect(digest).toBe(x.before);
    expect(live.size).toBe(BigInt(x.bytes.length));
    expect(live.nlink).toBe(1n);
    expect(fileId(live)).not.toEqual(x.author);
    expect(exposed).toBe(false);
    if (fault === "replaced-copy" || fault === "changed-source") {
      expect(replaced).toBeDefined();
      expect(sha256Hex(await readFile(replaced!))).toBe(x.a.contentHash);
    }
    await x.original();
    await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.before);
  },
);

// Observe the real exclusive move, never replace the product's identity check.
function observeMoves(before: (source: string, dest: string) => void, after?: (source: string, dest: string) => void) {
  const raw = child.spawnSync;
  vi.spyOn(child, "spawnSync").mockImplementation(((...args: Parameters<typeof raw>) => {
    const opts = args[2];
    const from = opts?.env?.VOXA_MOVE_FROM, to = opts?.env?.VOXA_MOVE_TO;
    if (from && to) before(observedPath(from), observedPath(to));
    const result = raw(...args);
    if (from && to && result.status === 0) after?.(observedPath(from), observedPath(to));
    return result;
  }) as typeof raw);
  syncBuiltinESMExports();
}

it.each([false, true])("leaves a concurrent save at the public path, same bytes %s", async same => {
  const x = await setup();
  const body = same ? x.bytes : Buffer.from("new author file");
  let winner: FileId | undefined;
  observeMoves((from, dest) => {
    if (String(dest) === x.file) {
      native.writeFileSync(dest, body, { flag: "wx" });
      winner = fileId(statSync(dest, { bigint: true }));
    }
  });
  await expect(x.restore()).rejects.toThrow(/backup retained at/);
  expect(winner).toBeDefined();
  expect(fileId(await stat(x.file, { bigint: true }))).toEqual(winner);
  expect(sha256Hex(await readFile(x.file))).toBe(sha256Hex(body));
  await x.original();
});

it("publishes one verified, independent copy and never links the displaced or staged original", async () => {
  const x = await setup();
  let minted: FileId | undefined;
  let donor: string | undefined;
  observeMoves((from, dest) => {
    if (String(dest) === x.file) {
      donor = String(from);
      expect(isRestoreCopy(donor, x.meta, x.a.adoptedPath)).toBe(true);
      const st = statSync(from, { bigint: true });
      minted = fileId(st);
      expect(st.nlink).toBe(1n);
      expect(sha256Hex(native.readFileSync(from))).toBe(x.a.contentHash);
      const inputs = native.readdirSync(x.meta).filter(n => n.startsWith("restore-"))
        .flatMap(n => ["work", "backup"].map(dir => path.join(x.meta, n, dir, x.a.adoptedPath)))
        .filter(f => f !== donor && native.existsSync(f));
      expect(inputs).toHaveLength(2);
      for (const input of inputs) expect(fileId(statSync(input, { bigint: true }))).not.toEqual(minted);
    }
  }, (from, dest) => {
    if (dest === x.file) {
      expect(native.existsSync(from)).toBe(false);
      expect(statSync(dest, { bigint: true })).toMatchObject({ ...minted, nlink: 1n });
    }
  });
  const link = vi.spyOn(native, "linkSync");
  syncBuiltinESMExports();
  expect(await x.restore()).toBeUndefined();
  expect(minted).toBeDefined();
  expect(link.mock.calls.some(([, dest]) => dest === x.file)).toBe(false);
  expect(await stat(x.file, { bigint: true })).toMatchObject({ ...minted, nlink: 1n });
  expect(native.existsSync(donor!)).toBe(false);
  await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.managed);
  const hist = path.join(x.meta, "previous-workspaces");
  const names = await readdir(hist);
  expect(names).toHaveLength(1);
  expect(names[0]!.split("-")[0]).toBe("4096");
  expect(await stat(path.join(hist, names[0]!, x.a.adoptedPath), { bigint: true })).toMatchObject({ ...x.author, nlink: 1n });
  expect((await readdir(x.meta)).filter(n => n.startsWith("restore-"))).toEqual([]);
});

it.each(["after-move", "replaced-stage"])("undoes a published name without replacing staging: %s", async fault => {
  const x = await setup();
  let staged: string | undefined;
  let installed: FileId | undefined;
  const message = "author saved to staging";
  observeMoves(() => {}, (from, dest) => {
    if (String(dest) !== x.file) return;
    installed = fileId(statSync(dest, { bigint: true }));
    if (fault === "after-move") throw new Error("reported after move");
    staged = native.readdirSync(x.meta).filter(n => n.startsWith("restore-"))
      .map(n => path.join(x.meta, n, "work", x.a.adoptedPath))
      .find(f => f !== from && native.existsSync(f));
    if (!staged) throw new Error("Missing original staging");
    native.writeFileSync(staged + ".edit", message);
    native.renameSync(staged + ".edit", staged);
  });
  await expect(x.restore()).rejects.toThrow(/Restore interrupted/);
  expect(installed).toBeDefined();
  if (fault === "replaced-stage") expect(await readFile(staged!, "utf8")).toBe(message);
  const live = await stat(x.file, { bigint: true });
  expect(fileId(live)).not.toEqual(installed);
  expect(live.nlink).toBe(1n);
  await x.original();
  await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.before);
});

async function retainedFile(x: Awaited<ReturnType<typeof setup>>, id: FileId) {
  const inventory = await workspaceRecoveryInventory(x.p.project);
  const hits: string[] = [];
  for (const record of inventory.records.filter(r => r.kind === "transaction")) {
    expect(record.incomplete).toBe(false);
    expect(record.admittedBytes).toBeUndefined();
    const dir = path.join(x.p.project, record.path);
    for (const rel of await readdir(dir, { recursive: true })) {
      const file = path.join(dir, rel);
      const st = await stat(file, { bigint: true });
      if (st.isFile() && st.dev === id.dev && st.ino === id.ino) {
        expect(st.nlink, file).toBe(1n);
        hits.push(file);
      }
    }
  }
  expect(hits, `Retained paths for dev=${id.dev} ino=${id.ino} were ${JSON.stringify(hits)}`).toHaveLength(1);
  return hits[0]!;
}

it.each(["old-private-name", "swap-at-claim", "newcomer-after-claim", "unlisted-note"])(
  "retains an unowned file through cleanup: %s", async fault => {
    const x = await setup();
    const owner = fileId(await stat(x.file, { bigint: true }));
    let saved: FileId | undefined;
    let minted: FileId | undefined;
    const claims: string[] = [];
    let reportedNewFile: string | undefined;
    const text = "independent author note";
    const save = (file: string) => {
      native.writeFileSync(file + ".save", text, { flag: "wx" });
      native.renameSync(file + ".save", file);
      saved = fileId(statSync(file, { bigint: true }));
    };
    const isClaim = (from: string, to: string) => isRetirement(from, to, x.meta, x.a.adoptedPath);
    observeMoves((from, to) => {
      if (fault === "swap-at-claim" && isClaim(from, to)) {
        claims.push(to);
        save(from);
      }
    }, (from, to) => {
      if (to === x.file) {
        const st = statSync(to, { bigint: true });
        minted = fileId(st);
        expect(st.nlink).toBe(1n);
        expect(native.existsSync(from)).toBe(false);
        if (fault === "old-private-name") save(from);
      }
      if (isClaim(from, to)) {
        if (fault === "newcomer-after-claim") save(from);
        if (fault === "unlisted-note") save(path.join(path.dirname(from), "note.txt"));
      }
    });
    if (fault === "old-private-name" || fault === "swap-at-claim") {
      await expect(x.restore()).rejects.toThrow(/Restore interrupted/);
      await x.original();
      await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.before);
      expect(fileId(await stat(x.file, { bigint: true }))).not.toEqual(minted);
    } else {
      const report = await x.restore();
      expect(report).toMatch(/^\.pressmake\/restore-\w+$/);
      const newFile = fault === "unlisted-note" ? path.posix.join(path.posix.dirname(x.a.adoptedPath), "note.txt") : x.a.adoptedPath;
      reportedNewFile = path.join(x.p.project, report!, "work", newFile);
      await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.managed);
      expect(await stat(x.file, { bigint: true })).toMatchObject({ ...minted, nlink: 1n });
      await x.p.store.verifySealedSource(x.before);
      await x.p.store.verifySealedSource(x.managed);
      const names = await readdir(path.join(x.meta, "previous-workspaces"));
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^4096-/);
      const history = await workspaceRecoveryInventory(x.p.project);
      const archived = history.records.filter(record => record.kind === "workspace");
      expect(archived).toEqual([expect.objectContaining({
        path: ".pressmake/previous-workspaces/" + names[0], relatedPath: report, admittedBytes: 4096, incomplete: false,
      })]);
      expect(history.capacity.find(bucket => bucket.kind === "workspace")).toMatchObject({ count: 1, admittedBytes: 4096 });
      const original = path.join(x.p.project, archived[0]!.path, x.a.adoptedPath);
      expect(await stat(original, { bigint: true })).toMatchObject({ ...owner, nlink: 1n });
      expect(await readFile(original)).toEqual(x.bytes);
    }
    expect(saved).toBeDefined();
    expect(minted).toBeDefined();
    const preserved = await retainedFile(x, saved!);
    if (fault === "swap-at-claim") expect(claims).toEqual([preserved]);
    if (reportedNewFile) expect(preserved).toBe(reportedNewFile);
    expect(await readFile(preserved, "utf8")).toBe(text);
    if (fault === "old-private-name") await retainedFile(x, minted!);
  },
);

it("registers a reverse transfer before cleanup and preserves both the owner and the new private arrival", async () => {
  const x = await setup();
  await x.restore();
  const history = path.join(x.meta, "previous-workspaces");
  const prior = await readdir(history);
  const original = fileId(await stat(x.file, { bigint: true }));
  const verify = x.p.store.verifyWorkspaceMatchesSourceRev.bind(x.p.store);
  vi.spyOn(x.p.store, "verifyWorkspaceMatchesSourceRev").mockImplementation(async (dir, rev) => {
    await verify(dir, rev);
    if (dir === x.p.project && rev === x.before) throw new Error("controlled final check");
  });
  let saved: FileId | undefined;
  let installed: FileId | undefined;
  observeMoves(() => {}, (from, to) => {
    if (to !== x.file) return;
    installed = fileId(statSync(to, { bigint: true }));
    expect(native.existsSync(from)).toBe(false);
    native.writeFileSync(from, "independent receipt", { flag: "wx" });
    saved = fileId(statSync(from, { bigint: true }));
  });
  const err = await x.p.store.restoreSource(x.before, x.p.project, {
    expectedDisplacedSourceRev: x.managed, beforeApply: () => verify(x.p.project, x.managed),
  }).then(() => null, e => e as AggregateError);
  expect(err?.message).toMatch(/backup retained at/);
  expect(err?.errors.map(e => e.message)).toEqual(["controlled final check", expect.stringMatching(/Texture conflict retained at/)]);
  expect(saved).toBeDefined();
  expect(installed).toBeDefined();
  expect(installed).not.toEqual(original);
  expect(await stat(x.file, { bigint: true })).toMatchObject({ ...installed, nlink: 1n });
  await verify(x.p.project, x.managed);
  expect(await readFile(await retainedFile(x, saved!), "utf8")).toBe("independent receipt");
  expect(sha256Hex(await readFile(await retainedFile(x, original)))).toBe(x.a.contentHash);
  expect(await readdir(history)).toEqual(prior);
});

it("rejects an unavailable exclusive transfer before displacing any author file", async () => {
  const x = await setup();
  let probe: string | undefined;
  observeMoves(from => {
    if (path.basename(from).startsWith("transfer-")) {
      probe = from;
      throw new Error("controlled unsupported move");
    }
  });
  await expect(x.restore()).rejects.toThrow(/Exclusive texture transfer unavailable.*restore-/);
  expect(probe).toBeDefined();
  expect(x.started()).toBe(false);
  expect(await stat(x.file, { bigint: true })).toMatchObject({ ...x.author, nlink: 1n });
  await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.before);
  expect(await readdir(path.join(x.meta, "previous-workspaces"))).toEqual([]);
  const inventory = await workspaceRecoveryInventory(x.p.project);
  expect(inventory.records.some(r => r.kind === "transaction" && probe!.startsWith(path.join(x.p.project, r.path)))).toBe(true);
});

// Model one metadata transition at a time, keeping the real copy, exclusive move,
// ledger of applied paths and rollback. No stubbing of the identity predicate.
it.each(["writer-close", "rename", "reported-after-rename", "same-byte-replacement"])(
  "binds the transferred object across a file time transition: %s", async scenario => {
    const x = await setup();
    if (scenario === "writer-close") {
      const open = fs.open;
      vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
        const h = await open(file, flags, mode);
        if (x.started() && typeof flags === "number" && (flags & constants.O_EXCL) &&
            isRestoreCopy(String(file), x.meta, x.a.adoptedPath)) {
          const close = h.close.bind(h);
          vi.spyOn(h, "close").mockImplementation(async () => {
            const written = await h.stat({ bigint: true });
            await close();
            const settled = new Date(Number(written.mtimeMs) + 2_000);
            await fs.utimes(String(file), settled, settled);
            const current = await stat(String(file), { bigint: true });
            expect(current.birthtimeNs).toBe(written.birthtimeNs);
            expect(current.mtimeNs).not.toBe(written.mtimeNs);
          });
        }
        return h;
      });
    }
    let staged: FileId | undefined;
    let moved: FileId | undefined;
    let author: FileId | undefined;
    let injectedError: unknown;
    const replacement = path.join(x.p.root, "author-replacement");
    const parked = path.join(x.p.root, "parked-publication");
    // A fresh public name can acquire the previous name's creation time.
    // All subsequent reads of this object (handle AND path) see the same time.
    const shift = <T,>(s: T): T => {
      if (s && moved !== undefined && scenario !== "writer-close") {
        const st = s as unknown as BigIntStats;
        if (st.dev === moved.dev && st.ino === moved.ino) Object.assign(st, { birthtimeNs: st.birthtimeNs - 1n });
      }
      return s;
    };
    const { fstatSync, lstatSync } = native;
    const lstat = fs.lstat;
    vi.spyOn(native, "fstatSync").mockImplementation(((...a: Parameters<typeof fstatSync>) => shift(fstatSync(...a))) as typeof fstatSync);
    vi.spyOn(native, "lstatSync").mockImplementation(((...a: Parameters<typeof lstatSync>) => shift(lstatSync(...a))) as typeof lstatSync);
    vi.spyOn(fs, "lstat").mockImplementation((async (...a: Parameters<typeof lstat>) => shift(await lstat(...a))) as typeof lstat);
    observeMoves((from, to) => {
      if (to === x.file) staged = fileId(statSync(from, { bigint: true }));
    }, (_, to) => {
      if (to !== x.file) return;
      moved = fileId(statSync(to, { bigint: true }));
      if (scenario === "reported-after-rename") throw new Error("reported after rename");
      if (scenario === "same-byte-replacement") {
        try {
          native.writeFileSync(replacement, x.bytes, { flag: "wx" });
          author = fileId(statSync(replacement, { bigint: true }));
          // Windows cannot rename over the open pin. Park that exact object
          // first, then publish the independent author save into the vacancy.
          if (process.platform === "win32") {
            native.renameSync(to, parked);
            expect(fileId(statSync(parked, { bigint: true }))).toEqual(moved);
          }
          native.renameSync(replacement, to);
          expect(statSync(to, { bigint: true })).toMatchObject({ ...author, nlink: 1n });
        } catch (error) {
          injectedError = error;
          throw error;
        }
      }
    });
    const failure = await x.restore().then(() => undefined, (e: Error) => e);
    if (injectedError) throw injectedError;
    expect(staged).toBeDefined();
    expect(moved).toEqual(staged);
    expect(moved).not.toEqual(x.author);
    const live = fileId(await stat(x.file, { bigint: true }));
    if (scenario === "reported-after-rename" || scenario === "same-byte-replacement") {
      expect(failure?.message).toMatch(/Restore interrupted/);
      if (scenario === "reported-after-rename") expect(failure?.cause).toMatchObject({ message: "reported after rename" });
      expect(live).not.toEqual(moved);
      if (scenario === "same-byte-replacement") {
        expect(author).toBeDefined();
        expect(live).toEqual(author);
        expect(await readFile(x.file)).toEqual(x.bytes);
      }
      await x.original();
      await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.before);
    } else {
      expect(failure).toBeUndefined();
      expect(live).toEqual(moved);
      await x.p.store.verifyWorkspaceMatchesSourceRev(x.p.project, x.managed);
    }
  },
);
