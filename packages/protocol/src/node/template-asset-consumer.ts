import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "../codec.js";
import { AssetsManifestSchema } from "../creative.js";
import { sha256Hex } from "../node-hash.js";
import { originalOffset, recoverEditionReference, renderConsumerEdition } from "./consumer-edition.js";

const relative = z.string().transform(value => assertSafeRelativePosixPath(value));
const hash = z.string().refine(isValidSha256Hex);
const consumerSchema = z.object({
  file: relative, previousHash: hash, currentHash: hash,
  verifiedJsConsumer: z.object({
    route: z.object({
      entry: relative, entryHash: hash, startupFiles: z.array(relative).nonempty(), startupHash: hash,
      binaryFiles: z.record(hash).optional(),
      // Older entries are no longer shipped. Pin the literal offset and verify
      // the entire entry after restoring just that one literal.
      literalOffset: z.number().int().nonnegative().optional(),
    }).optional(),
    migration: z.object({ from: z.string().min(1), to: z.string().min(1) }).optional(),
    previousLength: z.number().int().positive(), currentLength: z.number().int().positive(),
  }).optional(),
});
const ruleSchema = consumerSchema.extend({
  template: relative, slotId: z.string(), historical: z.array(consumerSchema).optional(),
  distribution: z.object({ graph: hash, previousGraphs: z.array(hash).optional(), directory: relative }).optional(),
});

/** Rules ship with the engine, outside scaffolded games. Project files cannot grant retirement authority. */
export async function readTemplateAssetConsumers(templates: string) {
  try {
    const registry = path.join(await realpath(templates), "asset-slot-consumers.json");
    if (await realpath(registry) !== registry || (await lstat(registry)).size > 256 * 1024) return [];
    return z.array(ruleSchema).parse(JSON.parse(await readFile(registry, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function upgradeTemplateAssetConsumers(workspace: string, templates: string, assertSafe: (file: string) => Promise<void>) {
  for (const rule of await readTemplateAssetConsumers(templates)) await upgrade(workspace, templates, assertSafe, rule);
}

/** Only complete line comments following the entire pinned program may survive a code upgrade. */
function matchProgram(source: string, digest: string, length: number) {
  const program = source.slice(0, length);
  if (program.length !== length || sha256Hex(program) !== digest) return null;
  const tail = source.slice(length);
  if (tail && (!program.endsWith("\n") || !tail.split(/[\n\r\u2028\u2029]/u).every(line => {
    const trimmed = line.trim();
    return !trimmed || trimmed.startsWith("//");
  }))) return null;
  return tail;
}

type Rule = z.infer<typeof ruleSchema>;
type ReadText = (file: string) => Promise<string | null>;
type ReadSource = (file: string) => Promise<string | Uint8Array | null>;
type Consumer = z.infer<typeof consumerSchema>;
type ConsumerPlan = { file: string; stock: string; rendered?: string };

function asText(read: ReadSource): ReadText {
  return async name => {
    const value = await read(name);
    return value == null || typeof value === "string" ? value : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  };
}

function boundedReader(root: string, assertSafe: (file: string) => Promise<void>): ReadSource {
  return async relative => {
    const file = path.join(root, relative);
    try {
      await assertSafe(file);
      const st = await lstat(file);
      return st.isFile() && st.size <= 16 * 1024 * 1024 ? await readFile(file) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
}

async function installedReader(templates: string, rule: Rule) {
  return boundedReader(path.join(await realpath(templates), rule.template), async file => {
    if (await realpath(file) !== file) throw new Error("Unexpected symlink in installed template: " + file);
  });
}

/** The installed entry pins the load site. Allow only its single path literal to differ. */
async function activeConsumer(rule: Consumer, installed: ReadText, read: ReadText) {
  const contract = rule.verifiedJsConsumer?.route;
  if (!contract) return null;
  const actual = await read(contract.entry);
  if (!actual) return null;
  const entry = actual.replace(/\r\n/g, "\n");
  const offset = contract.literalOffset;
  if (offset !== undefined) {
    const literal = /^(["'])\.\/([A-Za-z0-9_@./-]+\.m?js)\1/.exec(entry.slice(offset));
    if (!literal || path.posix.dirname(literal[2]!) !== path.posix.dirname(rule.file)) return null;
    const restored = entry.slice(0, offset) + JSON.stringify("./" + rule.file) + entry.slice(offset + literal[0].length);
    if (sha256Hex(restored) !== contract.entryHash) return null;
    return { file: assertSafeRelativePosixPath(literal[2]!), entry };
  }
  const reference = await installed(contract.entry);
  const pinned = reference?.replace(/\r\n/g, "\n");
  if (!pinned || sha256Hex(pinned) !== contract.entryHash) return null;
  const [prefix, suffix, ...more] = pinned.split(JSON.stringify("./" + rule.file));
  if (!prefix || !suffix || more.length || !entry.startsWith(prefix) || !entry.endsWith(suffix)) return null;
  const literal = entry.slice(prefix.length, -suffix.length);
  const file = /^(["'])\.\/([A-Za-z0-9_@./-]+\.m?js)\1$/.exec(literal)?.[2];
  // A moved ES module would resolve its own imports and textures in a different directory.
  if (!file || path.posix.dirname(file) !== path.posix.dirname(rule.file)) return null;
  return { file: assertSafeRelativePosixPath(file), entry };
}

// A historical program is reconstructed only between two complete pinned
// digests. Never write an old module into a newer dependency graph or vice versa.
function migrate(program: string, version: Consumer): string | null {
  const change = version.verifiedJsConsumer?.migration;
  if (!change || sha256Hex(program) !== version.previousHash) return null;
  const parts = program.split(change.from);
  if (parts.length !== 2) return null;
  const result = parts.join(change.to);
  return sha256Hex(result) === version.currentHash ? result : null;
}

async function verifiedPlan(templates: string, rule: Rule, source: ReadSource, editionsOnly = false): Promise<ConsumerPlan | null> {
  const installed = asText(await installedReader(templates, rule));
  const read = asText(source);
  for (const version of [rule, ...(rule.historical ?? [])]) {
    const active = await activeConsumer(version, installed, read);
    if (!active) continue;
    const { entry, file } = active;
    const stock = version.file;
    if (editionsOnly && file === stock) return null;
    const contract = version.verifiedJsConsumer!;
    const route = contract.route!;
    // Bind the exact active entry, the module it loads and all other executable
    // inputs as one version. A routed edition may not shadow a dependency.
    if (route.startupFiles.includes(file)) return null;
    const startup = await Promise.all(route.startupFiles.map(name => read(name)));
    const hashes = startup.map((text, i) => [route.startupFiles[i], text && sha256Hex(text.replace(/\r\n/g, "\n"))]);
    if (sha256Hex(JSON.stringify(hashes)) !== route.startupHash) return null;
    for (const [name, expected] of Object.entries(route.binaryFiles ?? {})) {
      const bytes = await source(assertSafeRelativePosixPath(name));
      if (!(bytes instanceof Uint8Array) || sha256Hex(bytes) !== expected) return null;
    }
    const raw = await read(file);
    if (!raw) return null;
    const program = raw.replace(/\r\n/g, "\n");
    if (matchProgram(program, version.currentHash, contract.currentLength) !== null) return { file, stock };
    const tail = matchProgram(program, version.previousHash, contract.previousLength);
    let current: string | null | undefined;
    if (!contract.migration) {
      current = (await installed(stock))?.replace(/\r\n/g, "\n");
    } else if (tail !== null) {
      current = migrate(program.slice(0, contract.previousLength), version);
    } else if (file !== stock) {
      current = recoverEditionReference(program, contract.currentLength, version.currentHash);
      if (!current) {
        const retained = (await read(stock))?.replace(/\r\n/g, "\n");
        current = retained && (sha256Hex(retained) === version.currentHash ? retained : migrate(retained, version));
      }
    }
    if (!current || sha256Hex(current) !== version.currentHash) return null;
    if (tail !== null) {
      return { file, stock, rendered: current + raw.slice(originalOffset(raw, contract.previousLength)) };
    }
    if (file === stock) return null;
    const boot = [entry, ...startup].join("\n");
    if (renderConsumerEdition(current, current, raw, boot) !== null) return { file, stock };
    const retained = (await read(stock))?.replace(/\r\n/g, "\n");
    if (!retained || sha256Hex(retained) !== version.previousHash) return null;
    const rendered = renderConsumerEdition(retained, current, raw, boot);
    return rendered === null ? null : { file, stock, rendered };
  }
  return null;
}

export async function verifyTemplateRasterSlotConsumer(templates: string, slotId: string, read: ReadSource, prepared: boolean) {
  for (const rule of await readTemplateAssetConsumers(templates)) {
    if (!rule.verifiedJsConsumer || rule.slotId !== slotId) continue;
    const raw = await asText(read)("src/assets.manifest.json");
    const slot = raw && AssetsManifestSchema.parse(JSON.parse(raw)).slots.find(s => s.slotId === slotId);
    const plan = await verifiedPlan(templates, rule, read).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    // A stock legacy program is upgraded in the private candidate. A routed
    // author's program stays immutable and receives the same upgrade at build.
    if (slot && plan) {
      const needsUpgrade = plan.rendered !== undefined && plan.file === plan.stock;
      if (slot.runtimeUsage === "manifest-texture" && !needsUpgrade) continue;
      if (!prepared && slot.runtimeUsage === undefined) continue;
    }
    throw new Error(`Cannot verify the active texture consumer for slot "${slotId}"; adoption requires a compatible loader`);
  }
}

/** A derived build may adapt the template part of a routed edition. Its source and the inactive original survive unchanged. */
export async function renderedTemplateConsumerEditions(templates: string, slotIds: Set<string>, read: ReadSource) {
  const editions = new Map<string, string>();
  for (const rule of await readTemplateAssetConsumers(templates)) {
    if (!rule.verifiedJsConsumer || !slotIds.has(rule.slotId)) continue;
    const plan = await verifiedPlan(templates, rule, read, true);
    if (plan?.rendered) {
      if (editions.has(plan.file) && editions.get(plan.file) !== plan.rendered) {
        throw new Error("Conflicting texture consumers for " + plan.file);
      }
      editions.set(plan.file, plan.rendered);
    }
  }
  return editions;
}

/** Run only on the isolated candidate. A modified consumer is always author-owned. */
async function upgrade(
  workspace: string, templates: string, assertSafe: (file: string) => Promise<void>,
  rule: z.infer<typeof ruleSchema>,
): Promise<void> {
  const manifestFile = path.join(workspace, "src/assets.manifest.json");
  const consumerFile = path.join(workspace, rule.file);
  try {
    await assertSafe(manifestFile);
    if ((await lstat(manifestFile)).size > 2 * 1024 * 1024) return;
    const raw = JSON.parse(await readFile(manifestFile, "utf8"));
    const parsed = AssetsManifestSchema.safeParse(raw);
    if (!parsed.success) return;
    const index = parsed.data.slots.findIndex(s => s.slotId === rule.slotId);
    if (index < 0 || raw.slots[index].runtimeUsage !== undefined) return;
    if (rule.verifiedJsConsumer) {
      const plan = await verifiedPlan(templates, rule, boundedReader(workspace, assertSafe));
      if (!plan) return;
      if (plan.rendered && plan.file === plan.stock) await replace(path.join(workspace, plan.stock), plan.rendered);
    } else {
      await assertSafe(consumerFile);
      if ((await lstat(consumerFile)).size > 16 * 1024 * 1024) return;
      const original = (await readFile(consumerFile, "utf8")).replace(/\r\n/g, "\n");
      if (sha256Hex(original) !== rule.currentHash) {
        if (sha256Hex(original) !== rule.previousHash) return;
        const source = path.join(templates, rule.template, rule.file);
        await assertSafe(source);
        const replacement = await readFile(source, "utf8");
        if (sha256Hex(replacement.replace(/\r\n/g, "\n")) !== rule.currentHash) return;
        await replace(consumerFile, replacement);
      }
    }
    raw.slots[index].runtimeUsage = "manifest-texture";
    await replace(manifestFile, JSON.stringify(raw, null, 2) + "\n");
  } catch (error) {
    if (error instanceof SyntaxError) return;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function replace(file: string, contents: string): Promise<void> {
  const tmp = path.join(path.dirname(file), ".asset-upgrade-" + randomUUID());
  try {
    await writeFile(tmp, contents, { flag: "wx" });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
