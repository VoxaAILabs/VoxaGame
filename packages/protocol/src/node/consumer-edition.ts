import { parse } from "acorn";
import { sha256Hex } from "../node-hash.js";

// A routed edition can be the only surviving copy of an older, already
// upgraded program. Recover the exact reference for renderConsumerEdition.
// A matching digest alone never approves what was inserted.
export function recoverEditionReference(edition: string, length: number, hash: string): string | null {
  const extra = edition.length - length;
  if (extra <= 0) return null;
  let attempts = 0;
  try {
    for (const node of parse(edition, { ecmaVersion: "latest", sourceType: "module" }).body) {
      if (node.type !== "ExpressionStatement" || node.expression.type !== "AssignmentExpression") continue;
      const member = node.expression.left;
      if (member.type !== "MemberExpression" || member.property.type !== "Identifier" ||
          !member.property.name.startsWith("__") || node.expression.right.type !== "Literal") continue;
      const start = edition.lastIndexOf("\n", node.start - 1) + 1;
      if (edition[start + extra - 1] !== "\n") continue;
      if (++attempts > 16) return null;
      const reference = edition.slice(0, start) + edition.slice(start + extra);
      if (sha256Hex(reference) === hash) return reference;
    }
  } catch { return null; }
  return null;
}

/** Convert an LF-normalized offset back to the original, possibly mixed, line endings. */
export function originalOffset(text: string, offset: number) {
  for (let i = text.indexOf("\r\n"); i >= 0 && i < offset; i = text.indexOf("\r\n", i + 2)) offset++;
  return offset;
}

/**
 * Rebase a separately routed edition onto an installed loader only when removing
 * a single block of top-level, literal metadata restores the entire pinned program.
 * Unknown executable edits stay author-owned. Both inputs remain source files.
 */
export function renderConsumerEdition(original: string, current: string, authored: string, startup: string): string | null {
  const edition = authored.replace(/\r\n/g, "\n");
  if (edition === original) return current;
  const extra = edition.length - original.length;
  if (extra <= 0) return null;
  let pos = 0;
  while (pos < original.length && original[pos] === edition[pos]) pos++;
  // A statement can share its first few characters with the next original line.
  const start = pos ? edition.lastIndexOf("\n", pos - 1) + 1 : 0;
  const end = start + extra;
  const added = edition.slice(start, end);
  if (!added.endsWith("\n") || edition.slice(end) !== original.slice(start)) return null;
  const before = original.slice(0, start), after = original.slice(start);
  const insertion = current.startsWith(before) ? start : current.endsWith(after) ? current.length - after.length : -1;
  if (insertion < 0) return null;
  try {
    // Parse independently so an unterminated comment cannot disable original code.
    const options = { ecmaVersion: "latest", sourceType: "module" } as const;
    const statements = parse(added, options).body;
    if (!statements.length || !statements.every(node => {
      if (node.type !== "ExpressionStatement") return false;
      const assign = node.expression;
      if (assign.type !== "AssignmentExpression" || assign.operator !== "=" || assign.right.type !== "Literal" ||
        !["string", "number", "boolean"].includes(typeof assign.right.value)) return false;
      const member = assign.left;
      if (member.type !== "MemberExpression" || member.computed || member.object.type !== "Identifier" ||
        !["globalThis", "window"].includes(member.object.name) || member.property.type !== "Identifier") return false;
      const name = member.property.name;
      return /^__[a-zA-Z_$][\w$]*$/.test(name) && !(name in Object.prototype) &&
        !original.includes(name) && !current.includes(name) && !startup.includes(name);
    })) return null;
    // The same statements must actually be top-level, not inside a string,
    // a function body, or an expression continued across a line break.
    const body = parse(edition, options).body.filter(node => node.end > start && node.start < end);
    if (body.length !== statements.length || body.some((node, i) =>
      node.start !== start + statements[i]!.start || node.end !== start + statements[i]!.end)) return null;
  } catch { return null; }
  // Preserve the exact authored block, including its original line endings.
  const rawBlock = authored.slice(originalOffset(authored, start), originalOffset(authored, end));
  return current.slice(0, insertion) + rawBlock + current.slice(insertion);
}
