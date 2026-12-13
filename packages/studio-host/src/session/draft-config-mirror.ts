import path from "node:path";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import {
  assertNoSymlinkPath, previousFileDestination, installIndependentFile,
  releaseRecoveryReceipt, resumeRecoveryArchive, retireConfigHistory, retireRecoveryDirectory,
  sameRecoveryFile, separateRecoveryLinks, recoveryStat,
} from "@pressmake/core";
import { canonicalJson, type GameConfig } from "@pressmake/protocol";
import { captureBuildSource, sha256Hex } from "@pressmake/protocol/node";
import {
  atomicWriteFile, atomicWriteJson, DraftJournalConflict, JOURNAL_FILE, SESSION_SUBDIR, tryReadJson, withDraftWorkspaceLock,
} from "./draft-journal-storage.js";

const configPath = "src/config.json";
const pendingName = "mirror-pending";

interface MirrorIntent {
  generation: string;
  hadJournal: boolean;
  phase?: "prepared" | "installed" | "restoring" | "retiring";
  reservation?: { name: string; charge: number };
  previousJournalSha256?: string;
  nextConfigSha256?: string;
}

function reservedPath(pending: string, intent: MirrorIntent) {
  const entry = intent.reservation;
  if (!entry) return undefined; // Pre-reservation transactions are still recoverable.
  if (typeof entry.name !== "string" || !/^\d+-\d+-[a-f0-9-]{36}\.json$/.test(entry.name) ||
      !Number.isSafeInteger(entry.charge) || entry.charge < 4096 || !entry.name.startsWith(entry.charge + "-")) {
    throw new Error(`Invalid mirror reservation at ${pending}`);
  }
  return path.join(path.dirname(pending), "previous-configs", entry.name);
}

async function retireIntent(pending: string, retain: boolean, intent: MirrorIntent, config: string, raw?: string) {
  const rolledBack = intent.phase === "restoring" || intent.phase === "prepared";
  if (!retain) {
    const next = path.join(pending, "next-config");
    if (intent.phase === "installed") await releaseRecoveryReceipt(next, config);
    const previous = path.join(pending, "previous-config");
    const saved = reservedPath(pending, intent);
    if (saved) {
      if (await recoveryStat(previous)) {
        await assertNoSymlinkPath(previous, { leaf: "file" });
        await mkdir(path.dirname(saved), { recursive: true, mode: 0o700 });
        await assertNoSymlinkPath(path.dirname(saved), { leaf: "directory" });
        // The reservation covers budget only. Claim its name atomically,
        // preserving the inode of an editor's still-open descriptor. Never
        // replace an unrelated file, even when it appeared at the last step.
        try { await link(previous, saved); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      retain = !await retireConfigHistory(pending, saved);
    } else {
      // Legacy transactions without a reservation keep their original and intent together.
      retain = !!await recoveryStat(previous);
    }
    // New publications already have a durable installed decision. Only a
    // rollback or a legacy intent still needs to seal its retirement.
    if (rolledBack || intent.phase === undefined) {
      intent.phase = "retiring";
      await atomicWriteJson(path.join(pending, "intent.json"), intent);
      raw = undefined;
    }
    if (intent.phase === "retiring") await releaseRecoveryReceipt(next, config);
    await releaseRecoveryReceipt(path.join(pending, "restore-config"), config);
  }
  return retireRecoveryDirectory(pending, retain ? null : {
    intent: sha256Hex(raw ?? JSON.stringify(intent, null, 2) + "\n"),
    ...(intent.hadJournal && intent.previousJournalSha256 ? { previousJournal: intent.previousJournalSha256 } : {}),
    ...(rolledBack && intent.nextConfigSha256 ? { nextConfig: intent.nextConfigSha256 } : {}),
  });
}

/** Project entry points can run before a CreatorSession is opened. Do not
 * snapshot or publish an interrupted mirror as if it were a manual edit. */
export async function recoverProjectConfig(workspaceDir: string) {
  const dir = path.join(workspaceDir, SESSION_SUBDIR);
  await assertNoSymlinkPath(dir, { allowMissing: true });
  if (!await recoveryStat(path.dirname(dir))) return;
  const entry = await recoveryStat(dir);
  // A regular file cannot contain a mirror intent. Leave it untouched for
  // CreatorSession.open to report as degraded. Pending restores still fail closed.
  if (entry?.isFile() && !(await readdir(path.dirname(dir))).some(name => /^restore-[a-zA-Z0-9]{6}$/.test(name))) return;
  await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });
  const names = entry ? await readdir(dir) : [];
  if (!names.some(name => [pendingName, "previous-configs", "mirror-separate"].includes(name) ||
      /^mirror-(complete|conflict)-/.test(name)) &&
      !(await readdir(path.dirname(dir))).some(name => /^restore-[a-zA-Z0-9]{6}$/.test(name))) return;
  await withDraftWorkspaceLock(workspaceDir, () => recoverMirroredDraft(workspaceDir, path.join(dir, JOURNAL_FILE)));
}

/** Caller owns the workspace lock. The exclusive link of next-config is the commit point. */
export async function recoverMirroredDraft(workspaceDir: string, journalPath: string): Promise<void> {
  const pending = path.join(path.dirname(journalPath), pendingName);
  if (!await recoveryStat(pending)) {
    await separateRecoveryLinks(workspaceDir);
    // Finishing an interrupted separation can return a pre-upgrade
    // mirror-pending directory which owned the displaced editor file.
    if (!await recoveryStat(pending)) return;
  }
  await assertNoSymlinkPath(pending, { leaf: "directory" });
  if (await resumeRecoveryArchive(pending)) {
    await separateRecoveryLinks(workspaceDir);
    return;
  }
  const intentPath = path.join(pending, "intent.json");
  await assertNoSymlinkPath(intentPath, { leaf: "file" });
  const raw = await readFile(intentPath, "utf8");
  const intent = JSON.parse(raw) as MirrorIntent | null;
  if (!intent || typeof intent.generation !== "string" || typeof intent.hadJournal !== "boolean") {
    throw new Error(`Invalid mirror recovery record at ${intentPath}`);
  }
  const config = path.join(workspaceDir, configPath);
  const next = path.join(pending, "next-config");
  const displaced = path.join(pending, "previous-config");
  await assertNoSymlinkPath(config, { leaf: "file", allowMissing: true });
  const saved = reservedPath(pending, intent);
  // A restart may observe both names from the exclusive transfer. Finish
  // just that receipt before the legacy scan, without reserving another slot.
  if (saved && intent.phase !== "prepared") {
    await retireConfigHistory(pending, saved);
  }
  await separateRecoveryLinks(workspaceDir);
  if (intent.phase === "retiring" || (intent.phase === "installed" && !await recoveryStat(next))) {
    await retireIntent(pending, false, intent, config, raw);
    return;
  }
  await assertNoSymlinkPath(next, { leaf: "file" });
  const installed = await sameRecoveryFile(config, next);
  if (installed || intent.phase === "installed") {
    await retireIntent(pending, !installed, intent, config, raw);
    return;
  }

  // A writer can die on either side of the displacement. Never replace an
  // editor's newly-created path while putting the original inode back.
  let conflict = false;
  if (await recoveryStat(displaced)) {
    await assertNoSymlinkPath(displaced, { leaf: "file" });
    if (intent.phase !== "restoring") {
      intent.phase = "restoring";
      await atomicWriteJson(intentPath, intent);
    }
    conflict = !await installIndependentFile(displaced, config, pending);
  }
  await assertNoSymlinkPath(journalPath, { leaf: "file", allowMissing: true });
  const journal = await tryReadJson<{ generation?: string }>(journalPath);
  if (journal?.generation === intent.generation) {
    if (intent.hadJournal) {
      const prior = path.join(pending, "previous-journal");
      await assertNoSymlinkPath(prior, { leaf: "file" });
      await atomicWriteFile(journalPath, await readFile(prior));
    } else {
      await rm(journalPath);
    }
  }
  const archive = await retireIntent(pending, conflict, intent, config);
  if (conflict) throw new Error(`External config preserved. Displaced config and previous journal saved at ${archive}`);
}

export async function publishMirroredDraft(
  workspaceDir: string, journalPath: string, journal: { generation?: string }, config: GameConfig,
  baseConfig: GameConfig, expectedWorkspaceRev: string,
  prepareDerivedFiles: () => Promise<void>,
): Promise<string> {
  if (!journal.generation) throw new Error("Missing mirror journal generation");
  const mirror = path.join(workspaceDir, configPath);
  await assertNoSymlinkPath(mirror, { leaf: "file", allowMissing: true });
  const { entries, sourceRev } = await captureBuildSource(workspaceDir, () => undefined);
  if (sourceRev !== expectedWorkspaceRev) throw new DraftJournalConflict(false);
  const bytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
  const paths = new Set([...entries.keys(), configPath]);
  const replacement = { bytes: bytes.length, sha256Hex: sha256Hex(bytes) };
  const files = [...paths].sort().map((path) => {
    const hash = path === configPath ? replacement : entries.get(path)!;
    return { path, bytes: hash.bytes, sha256Hex: hash.sha256Hex };
  });
  const digest = sha256Hex(canonicalJson({ schemaVersion: 1, files }));
  const dir = path.dirname(journalPath);
  const pending = path.join(dir, pendingName);
  await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Any previous unfinished publication must be resolved under the lock before
  // comparing journal generations, never folded into this writer's history.
  if (await recoveryStat(pending)) throw new DraftJournalConflict(false);
  const expected = entries.get(configPath);
  const saved = expected ? await previousFileDestination(dir, "config", expected.bytes) : undefined;
  await prepareDerivedFiles();
  const prepare = await mkdtemp(path.join(dir, "mirror-prepare-"));
  const intent: MirrorIntent = {
    generation: journal.generation, hadJournal: false, phase: "prepared",
    nextConfigSha256: replacement.sha256Hex,
    ...(saved && expected ? { reservation: { name: path.basename(saved), charge: Math.max(4096, expected.bytes) } } : {}),
  };
  try {
    await assertNoSymlinkPath(journalPath, { leaf: "file", allowMissing: true });
    intent.hadJournal = !!await recoveryStat(journalPath);
    if (intent.hadJournal) {
      const prior = await readFile(journalPath);
      await writeFile(path.join(prepare, "previous-journal"), prior, { flag: "wx", mode: 0o600 });
      intent.previousJournalSha256 = sha256Hex(prior);
    }
    const current = await recoveryStat(mirror);
    await writeFile(path.join(prepare, "next-config"), bytes, { flag: "wx", mode: current ? Number(current.mode & 0o777n) : 0o600 });
    await atomicWriteJson(path.join(prepare, "intent.json"), intent);
    await rename(prepare, pending);
  } catch (error) {
    // An incomplete preparation has no published owner manifest.
    if (await recoveryStat(prepare)) await retireRecoveryDirectory(prepare, null);
    throw error;
  }
  try {
    await atomicWriteJson(journalPath, { ...journal, mirror: { sourceRev: digest, baseConfig } });
    if (expected) {
      const displaced = path.join(pending, "previous-config");
      await rename(mirror, displaced);
      await assertNoSymlinkPath(displaced, { leaf: "file" });
      if (sha256Hex(await readFile(displaced)) !== expected.sha256Hex) throw new DraftJournalConflict(false);
    }
    await mkdir(path.dirname(mirror), { recursive: true });
    try { await link(path.join(pending, "next-config"), mirror); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DraftJournalConflict(false);
      throw error;
    }
  } catch (error) {
    await recoverMirroredDraft(workspaceDir, journalPath);
    throw error;
  }
  // Once linked, both journal and config are published. Startup can finish
  // cleanup if the directory could not be retired before process exit.
  intent.phase = "installed";
  try {
    await atomicWriteJson(path.join(pending, "intent.json"), intent);
    await retireIntent(pending, !await sameRecoveryFile(mirror, path.join(pending, "next-config")), intent, mirror);
  } catch { /* The exclusive link committed. Startup can finish this exact reservation. */ }
  return digest;
}
